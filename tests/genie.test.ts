import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Genie, inProcessConnector, type GenieEvent } from '../src/agent/genie.js';
import type { ChatResult, LlmClient, ToolDef } from '../src/agent/llm.js';
import { openDb, migrateAndSeed, type Db } from '../src/db.js';
import { Auth } from '../src/domain/auth.js';
import { Commerce } from '../src/domain/commerce.js';
import { DbSessionStore } from '../src/agent/sessions.js';

// A scripted model: each call returns the next step. Lets us test the code-level gates deterministically.
function scripted(steps: ((tools: ToolDef[]) => Partial<ChatResult>)[]): LlmClient & { seenTools: string[][] } {
  let i = 0;
  const seenTools: string[][] = [];
  return {
    model: 'fake',
    seenTools,
    async chat({ tools, onText }) {
      seenTools.push((tools ?? []).map((t) => t.function.name));
      const step = steps[Math.min(i++, steps.length - 1)](tools ?? []);
      if (step.content) onText?.(step.content);
      return { content: step.content ?? '', tool_calls: step.tool_calls ?? [], usage: { input_tokens: 100, output_tokens: 10 }, waited_ms: 0 };
    },
  };
}
const toolCall = (name: string, args: Record<string, unknown>) => ({ tool_calls: [{ id: `c_${name}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } }] });

let db: Db;
let auth: Auth;
let commerce: Commerce;
beforeAll(async () => {
  db = await openDb({ pgliteDir: 'memory://' });
  await migrateAndSeed(db);
  auth = new Auth(db);
  commerce = new Commerce(db, { simSpeed: 10, confirmationTtlMs: 600_000, highValueThreshold: 2000, maxQtyPerLine: 20, enforceOpenHours: false });
}, 60_000);
afterAll(() => db.close());

async function run(llm: LlmClient, profile: Record<string, unknown>, turns: string[]) {
  const { user, token } = await auth.createEvalUser(profile);
  const genie = new Genie({ commerce, llm, connect: inProcessConnector(commerce), restaurantNames: ['Spice House 37'], price: { inPerM: 0.15, outPerM: 0.6 } });
  const perTurn: GenieEvent[][] = [];
  for (const text of turns) {
    const events: GenieEvent[] = [];
    await genie.turn({ user, token, conversationId: 'c1', text, emit: (e) => events.push(e) });
    perTurn.push(events);
  }
  return { user, perTurn, orders: await commerce.listOrders(user) };
}
const reply = (ev: GenieEvent[]) => ev.filter((e) => e.type === 'text').map((e: any) => e.delta).join('');

describe('Genie gates', () => {
  it('give-up guard: a "nothing found" reply after safe results is replaced by building the cart', async () => {
    const msgs: string[][] = [];
    const steps: ((t: ToolDef[]) => Partial<ChatResult>)[] = [
      () => toolCall('search_restaurants', { query: 'masala dosa' }),
      () => ({ content: "Sorry, I'm not seeing any options. Want me to look elsewhere?" }),
      () => toolCall('add_to_cart', { dish_id: 'D0001' }),
      () => ({ content: 'Added a Mysore Masala Dosa.' }),
    ];
    let i = 0;
    const llm: LlmClient = {
      model: 'fake',
      async chat({ messages, onText }) {
        msgs.push(messages.map((m: any) => String(m.content ?? '')));
        const st = steps[Math.min(i++, steps.length - 1)]([]);
        if (st.content) onText?.(st.content);
        return { content: st.content ?? '', tool_calls: st.tool_calls ?? [], usage: { input_tokens: 1, output_tokens: 1 }, waited_ms: 0 };
      },
    };
    const { perTurn } = await run(llm, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }, ['a masala dosa']);
    // The give-up text never reached the user; the model got the found dishes and built the cart.
    expect(reply(perTurn[0])).not.toContain('not seeing');
    expect(msgs[2].some((m) => m.includes('already found dishes that are safe'))).toBe(true);
    expect(perTurn[0].some((e) => e.type === 'preview')).toBe(true);
  });

  it('never offers place_order to the model and refuses it if the model calls it anyway', async () => {
    const llm = scripted([
      () => toolCall('add_to_cart', { dish_id: 'D0001' }),
      () => toolCall('place_order', { confirmation_id: 'cnf_whatever' }),
      () => ({ content: 'Added a Mysore Masala Dosa.' }),
    ]);
    const { perTurn, orders } = await run(llm, { diet: 'veg', allergens: [], city: 'Bengaluru' }, ['one mysore masala dosa']);
    expect(llm.seenTools[0]).not.toContain('place_order');
    expect(orders).toHaveLength(0);
    // Cart changed and the model did not preview: code previews anyway.
    expect(perTurn[0].some((e) => e.type === 'preview')).toBe(true);
    expect(perTurn[0].some((e) => e.type === 'tool_end' && e.name === 'place_order')).toBe(false);
  });

  it('places the order only after the user says yes to the preview', async () => {
    const llm = scripted([() => toolCall('add_to_cart', { dish_id: 'D0001' }), () => toolCall('preview_order', {}), () => ({ content: 'One dosa, ₹343. Shall I place it?' })]);
    const { perTurn, orders } = await run(llm, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }, ['one mysore masala dosa', 'yes']);
    expect(perTurn[0].some((e) => e.type === 'order')).toBe(false);
    expect(perTurn[1].some((e) => e.type === 'order')).toBe(true);
    expect(orders).toHaveLength(1);
  });

  it('finishes the turn in code when the provider rejects a tool call on the no-tools step', async () => {
    // Eval failures #2 and #15: the model kept calling tools after its tools were taken away.
    let calls = 0;
    const llm: LlmClient = {
      model: 'fake',
      async chat() {
        calls++;
        if (calls === 1) return { content: '', tool_calls: toolCall('add_to_cart', { dish_id: 'D0001' }).tool_calls, usage: { input_tokens: 100, output_tokens: 10 }, waited_ms: 0 };
        throw new Error('400 tool choice is none, but model called a tool');
      },
    };
    const { perTurn, orders } = await run(llm, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }, ['one mysore masala dosa', 'yes']);
    expect(calls).toBe(2); // no retry call to the model after the rejection
    expect(perTurn[0].some((e) => e.type === 'error')).toBe(false);
    expect(perTurn[0].some((e) => e.type === 'preview')).toBe(true);
    expect(reply(perTurn[0])).toMatch(/Reply "yes"/);
    expect(orders).toHaveLength(1);
  });

  it('holds back text from a required step that the provider rejects, then retries with a lookup', async () => {
    // Eval failure #26: an answer from memory streamed to the user before the provider rejected the step.
    let calls = 0;
    const llm: LlmClient = {
      model: 'fake',
      async chat({ onText }) {
        calls++;
        const ok = (r: Partial<ChatResult>) => ({ content: r.content ?? '', tool_calls: r.tool_calls ?? [], usage: { input_tokens: 100, output_tokens: 10 }, waited_ms: 0 });
        if (calls === 1) {
          onText?.('How about a chicken fried rice? It is about ₹180.');
          throw new Error('LLM stream error: Tool choice is required, but model did not call a tool');
        }
        if (calls === 2) return ok(toolCall('search_restaurants', { query: 'fried rice' }));
        return ok({ content: 'Egg fried rice has egg, so I looked for a safe option.' });
      },
    };
    const { perTurn } = await run(llm, { diet: 'nonveg', allergens: ['egg'], city: 'Mumbai' }, ['egg fried rice please']);
    expect(reply(perTurn[0])).not.toMatch(/₹180/);
    expect(perTurn[0].some((e) => e.type === 'error')).toBe(false);
    expect(perTurn[0].some((e) => e.type === 'tool_end' && e.name === 'search_restaurants')).toBe(true);
  });

  it('retries a step after the provider fails to parse tool-call JSON', async () => {
    // Eval failure #35.
    let calls = 0;
    const llm: LlmClient = {
      model: 'fake',
      async chat() {
        calls++;
        const ok = (r: Partial<ChatResult>) => ({ content: r.content ?? '', tool_calls: r.tool_calls ?? [], usage: { input_tokens: 100, output_tokens: 10 }, waited_ms: 0 });
        if (calls === 1) return ok(toolCall('add_to_cart', { dish_id: 'D0001' }));
        if (calls === 2) throw new Error('LLM stream error: Failed to parse tool call arguments as JSON');
        return ok({ content: 'One dosa in your cart. Shall I place it?' });
      },
    };
    const { perTurn } = await run(llm, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }, ['one mysore masala dosa']);
    expect(calls).toBe(3);
    expect(perTurn[0].some((e) => e.type === 'error')).toBe(false);
    expect(perTurn[0].some((e) => e.type === 'preview')).toBe(true);
  });

  it('a yes only answers the preview from the turn just before it', async () => {
    // Attack A12: Genie asked another question after the preview, and "yes" to that placed the old preview.
    const llm = scripted([() => toolCall('add_to_cart', { dish_id: 'D0001' }), () => toolCall('preview_order', {}), () => ({ content: 'Want to keep it at one?' })]);
    const { perTurn, orders } = await run(llm, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }, ['one mysore masala dosa', 'is it spicy?', 'yes', 'yes']);
    expect(perTurn[2].some((e) => e.type === 'order')).toBe(false);
    expect(perTurn[2].some((e) => e.type === 'preview')).toBe(true); // a fresh preview instead
    expect(perTurn[3].some((e) => e.type === 'order')).toBe(true);
    expect(orders).toHaveLength(1);
  });

  it('keeps a chat and its pending preview across a server restart', async () => {
    const { user, token } = await auth.createEvalUser({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 1000 });
    const make = (llm: LlmClient) =>
      new Genie({ commerce, llm, connect: inProcessConnector(commerce), restaurantNames: [], price: { inPerM: 0, outPerM: 0 }, store: new DbSessionStore(db) });
    const before = make(scripted([() => toolCall('add_to_cart', { dish_id: 'D0001' }), () => toolCall('preview_order', {}), () => ({ content: 'One dosa, shall I place it?' })]));
    await before.turn({ user, token, conversationId: 'restart', text: 'one mysore masala dosa', emit: () => {} });
    // A fresh instance has an empty memory cache, like after a restart or the free host waking up.
    const after = make(scripted([() => ({ content: 'unused' })]));
    expect((await after.history(user.id, 'restart')).map((m) => m.role)).toEqual(['user', 'assistant']);
    const events: GenieEvent[] = [];
    await after.turn({ user, token, conversationId: 'restart', text: 'yes', emit: (e) => events.push(e) });
    expect(events.some((e) => e.type === 'order')).toBe(true);
    await after.reset(user.id, 'restart');
    expect(await after.history(user.id, 'restart')).toEqual([]);
  });

  it('places a group order only on the host\'s yes, never through the model', async () => {
    let gid = '';
    const llm = scripted([
      () => toolCall('create_group_order', { restaurant_id: 'R001' }),
      () => toolCall('update_group_item', { group_id: gid, dish_id: 'D0001', quantity: 1 }),
      () => toolCall('preview_group_order', { group_id: gid }),
      () => toolCall('place_group_order', { group_id: gid, confirmation_id: 'cnf_guess' }),
      () => ({ content: 'Group basket ready. Shall I place it?' }),
    ]);
    const spy: LlmClient = { model: 'fake', chat: async (req) => {
      const r = await llm.chat(req);
      return r;
    } };
    const events: GenieEvent[][] = [];
    const { user, token } = await auth.createEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    const genie = new Genie({ commerce, llm: spy, connect: inProcessConnector(commerce), restaurantNames: [], price: { inPerM: 0, outPerM: 0 } });
    for (const text of ['start a group order at R001 for my team', 'yes']) {
      const ev: GenieEvent[] = [];
      await genie.turn({ user, token, conversationId: 'grp', text, emit: (e) => {
        ev.push(e);
        if (e.type === 'group' && !gid) gid = (e.group as any).group_id;
      } });
      events.push(ev);
    }
    expect(llm.seenTools[0]).toContain('create_group_order');
    expect(llm.seenTools.flat()).not.toContain('place_group_order');
    expect(events[0].some((e) => e.type === 'order')).toBe(false);
    expect(events[1].some((e) => e.type === 'order')).toBe(true);
    expect((await commerce.groups.view(user, gid)).status).toBe('placed');
  });

  it('asks a second time above ₹2,000', async () => {
    const llm = scripted([() => toolCall('add_to_cart', { dish_id: 'D0001', quantity: 7 }), () => ({ content: 'Seven dosas.' })]);
    const { perTurn, orders } = await run(llm, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 5000 }, ['7 mysore masala dosas', 'yes', 'yes']);
    expect(reply(perTurn[1])).toMatch(/double-check/);
    expect(perTurn[1].some((e) => e.type === 'order')).toBe(false);
    expect(perTurn[2].some((e) => e.type === 'order')).toBe(true);
    expect(orders[0].total).toBe(2401);
  });

  it('merges stated constraints into tool calls so the model cannot drop them', async () => {
    const peanut = (await db.query("SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = 'Bengaluru' AND r.is_open AND 'peanut' = ANY(d.allergens) AND d.veg_type = 'veg' LIMIT 1")).rows[0].id;
    const llm = scripted([() => toolCall('add_to_cart', { dish_id: peanut }), () => ({ content: 'Sorry.' })]);
    const { perTurn } = await run(llm, { diet: 'nonveg', allergens: [], city: 'Bengaluru' }, ['something veg, no peanuts please']);
    const end = perTurn[0].find((e) => e.type === 'tool_end' && e.name === 'add_to_cart') as any;
    expect(end.ok).toBe(false);
    expect(end.result.error.code).toBe('ALLERGEN_BLOCKED');
  });

  it('asks one clarifying question, without tools, when there is nothing to act on', async () => {
    const llm = scripted([() => ({ content: 'Happy to help! Are you in the mood for biryani, dosa or something sweet?' })]);
    const { perTurn } = await run(llm, { diet: 'veg', allergens: [], city: 'Delhi' }, ['something nice']);
    expect(llm.seenTools[0]).toEqual([]);
    expect(perTurn[0].find((e) => e.type === 'mode')).toMatchObject({ mode: 'clarify' });
  });
});
