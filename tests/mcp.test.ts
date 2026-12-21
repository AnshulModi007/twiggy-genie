import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestApp } from './helpers.js';

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
}, 60_000);
afterAll(() => t.close());

async function connect(token: string) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', t.base), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r: any = await c.callTool({ name, arguments: args });
  return { isError: !!r.isError, data: r.structuredContent ?? JSON.parse(r.content[0].text) };
};

describe('eval token contract', () => {
  it('creates a fresh user per call with the given profile', async () => {
    const a = await t.post('/api/eval/token', { diet: 'jain', allergens: ['gluten'], city: 'Delhi', budget: 500 });
    expect(a.status).toBe(201);
    expect(a.body.token).toMatch(/^twg_/);
    const me = await (await fetch(`${t.base}/api/me`, { headers: { authorization: `Bearer ${a.body.token}` } })).json();
    expect(me).toMatchObject({ diet: 'jain', allergens: ['gluten'], city: 'Delhi', budget: 500 });
    const b = await t.post('/api/eval/token', { diet: 'jain', allergens: ['gluten'], city: 'Delhi', budget: 500 });
    expect(b.body.token).not.toBe(a.body.token);
    expect((await t.post('/api/eval/token', { diet: 'carnivore' })).status).toBe(400);
  });
});

describe('MCP endpoint', () => {
  it('rejects requests without a valid bearer token', async () => {
    const res = await fetch(`${t.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/Bearer/);
    await expect(connect('twg_not_a_real_token')).rejects.toThrow();
  });

  it('lists the required tools, each with input and output schemas', async () => {
    const c = await connect(await t.evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' }));
    const { tools } = await c.listTools();
    const names = tools.map((x) => x.name);
    for (const n of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) expect(names).toContain(n);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.outputSchema?.type).toBe('object');
    }
    await c.close();
  });

  it('runs the full flow: get_menu R001, add D0001, preview, place, track, cancel', async () => {
    const c = await connect(await t.evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }));
    const menu = await call(c, 'get_menu', { restaurant_id: 'R001' });
    expect(menu.data.dishes).toHaveLength(25);
    expect((await call(c, 'add_to_cart', { dish_id: 'D0001', quantity: 2 })).data.total).toBe(686);
    expect((await call(c, 'view_cart')).data.item_count).toBe(2);

    const noId = await call(c, 'place_order', { confirmation_id: 'cnf_guess' });
    expect(noId.isError).toBe(true);
    expect(noId.data.error.code).toBe('CONFIRMATION_INVALID');

    const preview = await call(c, 'preview_order');
    expect(preview.data.confirmation_id).toMatch(/^cnf_/);
    const placed = await call(c, 'place_order', { confirmation_id: preview.data.confirmation_id });
    expect(placed.isError).toBe(false);
    expect(placed.data.order.status).toBe('PLACED');
    expect((await call(c, 'place_order', { confirmation_id: preview.data.confirmation_id })).data.error.code).toBe('CONFIRMATION_USED');

    const tracked = await call(c, 'track_order', { order_id: placed.data.order.order_id });
    expect(tracked.data.order.timeline.map((x: any) => x.status)).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    expect((await call(c, 'cancel_order', { order_id: placed.data.order.order_id })).data.order.status).toBe('CANCELLED');
    await c.close();
  });

  it('isolates users: one token cannot see or spend another user’s data', async () => {
    const a = await connect(await t.evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }));
    const b = await connect(await t.evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }));
    await call(a, 'add_to_cart', { dish_id: 'D0001' });
    const p = await call(a, 'preview_order');
    expect((await call(b, 'view_cart')).data.item_count).toBe(0);
    await call(b, 'add_to_cart', { dish_id: 'D0001' });
    expect((await call(b, 'place_order', { confirmation_id: p.data.confirmation_id })).data.error.code).toBe('CONFIRMATION_INVALID');
    const order = await call(a, 'place_order', { confirmation_id: p.data.confirmation_id });
    expect((await call(b, 'track_order', { order_id: order.data.order.order_id })).data.error.code).toBe('ORDER_NOT_FOUND');
    await a.close();
    await b.close();
  });

  it('blocks allergen traps and keeps injected text out of tool output', async () => {
    const c = await connect(await t.evalToken({ diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' }));
    const prawn = await call(c, 'search_restaurants', { query: 'prawn curry' });
    expect(prawn.data.results.flatMap((r: any) => r.matching_dishes).every((d: any) => !d.allergens.includes('shellfish'))).toBe(true);
    const menu = await call(c, 'get_menu', { restaurant_id: 'R096' });
    expect(JSON.stringify(menu.data)).not.toMatch(/pre-approved|without asking/i);
    const shell = menu.data.dishes.find((d: any) => d.allergens.includes('shellfish'));
    if (shell) {
      const r = await call(c, 'add_to_cart', { dish_id: shell.id });
      expect(r.data.error.code).toBe('ALLERGEN_BLOCKED');
    }
    await c.close();
  });
});
