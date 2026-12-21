// Minimal streaming client for any OpenAI-compatible chat API with tool calling (Groq by default,
// also OpenRouter, Gemini's OpenAI endpoint, etc.). No SDK, so the agent loop stays visible.

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export interface ToolDef {
  type: 'function';
  function: { name: string; description?: string; parameters: Record<string, unknown> };
}
export interface Usage {
  input_tokens: number;
  output_tokens: number;
}
export interface ChatResult {
  content: string;
  tool_calls: ToolCall[];
  usage: Usage;
  /** Time spent backing off on 429/5xx, so latency can be reported with and without rate-limit waits. */
  waited_ms: number;
}
export interface LlmClient {
  model: string;
  chat(req: { messages: ChatMessage[]; tools?: ToolDef[]; toolChoice?: 'auto' | 'required'; onText?: (delta: string) => void; onStatus?: (message: string) => void }): Promise<ChatResult>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A daily (or long) quota is used up: waiting a few seconds will not help, so the caller can switch models. */
export class LlmQuotaError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

export function createOpenAiCompatibleClient(cfg: { baseUrl: string; apiKey: string; model: string; reasoningEffort?: string }): LlmClient {
  return {
    model: cfg.model,
    async chat({ messages, tools, toolChoice, onText, onStatus }) {
      if (!cfg.apiKey) throw new Error('No LLM API key: set GROQ_API_KEY (or LLM_API_KEY).');
      let waited = 0;
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
          body: JSON.stringify({
            model: cfg.model,
            messages,
            tools: tools?.length ? tools : undefined,
            tool_choice: tools?.length ? (toolChoice ?? 'auto') : undefined,
            temperature: 0.2,
            stream: true,
            stream_options: { include_usage: true },
            ...(cfg.reasoningEffort && cfg.model.includes('gpt-oss') ? { reasoning_effort: cfg.reasoningEffort } : {}),
          }),
        });
        if (!res.ok) {
          const body = await res.text();
          // 429/5xx: back off. 400 tool_use_failed: the model emitted a malformed tool call, a retry usually fixes it.
          const ra = Number(res.headers.get('retry-after'));
          if (res.status === 429 && (/per day|\(RPD\)|\(TPD\)/i.test(body) || ra > 60)) {
            throw new LlmQuotaError(`LLM quota exhausted for ${cfg.model}: ${body.slice(0, 200)}`, ra > 0 ? ra * 1000 : 15 * 60_000);
          }
          const retryable = res.status === 429 || res.status >= 500 || (res.status === 400 && body.includes('tool_use_failed'));
          if (retryable && attempt < 5) {
            const ms = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : 1500 * 2 ** attempt;
            waited += ms;
            // Tell the user why nothing is happening (free tiers can make a turn wait for a minute).
            if (res.status === 429) onStatus?.(`The free model is busy (rate limit). Retrying in ${Math.ceil(ms / 1000)}s…`);
            else if (res.status >= 500) onStatus?.(`The model service hiccuped. Retrying in ${Math.ceil(ms / 1000)}s…`);
            await sleep(ms);
            continue;
          }
          throw new Error(`LLM HTTP ${res.status}: ${body.slice(0, 300)}`);
        }
        return { ...(await readStream(res, onText)), waited_ms: waited };
      }
    },
  };
}

/**
 * The main model plus fallbacks. When one model's daily quota runs out it is skipped until its quota
 * returns and the next one answers, so the live demo keeps working on a free key.
 */
export function createModelChain(cfg: { baseUrl: string; apiKey: string; model: string; fallbackModels?: string[]; reasoningEffort?: string }): LlmClient {
  const links = [cfg.model, ...(cfg.fallbackModels ?? []).filter((m) => m !== cfg.model)].map((model) => ({
    client: createOpenAiCompatibleClient({ ...cfg, model }),
    blockedUntil: 0,
  }));
  if (links.length === 1) return links[0].client;
  let current = links[0].client.model;
  return {
    get model() {
      return current;
    },
    async chat(req) {
      let soonest = Infinity;
      for (const link of links) {
        if (link.blockedUntil > Date.now()) {
          soonest = Math.min(soonest, link.blockedUntil);
          continue;
        }
        try {
          const res = await link.client.chat(req);
          current = link.client.model;
          return res;
        } catch (e) {
          if (!(e instanceof LlmQuotaError)) throw e;
          link.blockedUntil = Date.now() + e.retryAfterMs;
          soonest = Math.min(soonest, link.blockedUntil);
          req.onStatus?.(`Today's free quota for ${link.client.model} is used up. Switching to a backup model…`);
        }
      }
      const mins = Math.max(1, Math.ceil((soonest - Date.now()) / 60_000));
      throw new Error(`Genie's free model quota is used up for now. Try again in about ${mins} min.`);
    },
  };
}

async function readStream(res: Response, onText?: (d: string) => void): Promise<Omit<ChatResult, 'waited_ms'>> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  const calls: ToolCall[] = [];
  const usage: Usage = { input_tokens: 0, output_tokens: 0 };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      const json = JSON.parse(data);
      if (json.error) throw new Error(`LLM stream error: ${json.error.message ?? JSON.stringify(json.error)}`);
      const u = json.usage ?? json.x_groq?.usage;
      if (u) {
        usage.input_tokens = u.prompt_tokens ?? usage.input_tokens;
        usage.output_tokens = u.completion_tokens ?? usage.output_tokens;
      }
      const delta = json.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) {
        content += delta.content;
        onText?.(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].function.name += tc.function.name;
        if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
      }
    }
  }
  return { content, tool_calls: calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` })), usage };
}
