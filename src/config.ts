// All runtime settings in one place. Everything has a safe default so `npm start` works with no .env.
const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 3000),
  /** Postgres connection string (Neon in production). Unset: embedded PGlite (real Postgres in WASM). */
  databaseUrl: process.env.DATABASE_URL || undefined,
  /** PGlite data directory when DATABASE_URL is unset. Use "memory://" for throwaway runs. */
  pgliteDir: process.env.PGLITE_DIR || './.pglite',

  llm: {
    baseUrl: process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
    apiKey: process.env.LLM_API_KEY || process.env.GROQ_API_KEY || '',
    model: process.env.LLM_MODEL || 'openai/gpt-oss-120b',
    /** Tried in order when the main model's daily quota runs out (on Groq each model has its own quota). Empty string turns it off. */
    fallbackModels: (process.env.LLM_FALLBACK_MODELS ?? 'openai/gpt-oss-20b,qwen/qwen3.8-27b').split(',').map((m) => m.trim()).filter(Boolean),
    reasoningEffort: process.env.LLM_REASONING_EFFORT || 'low',
    /** USD per million tokens, used only for the cost column in evals and the chat footer. */
    priceInPerM: num(process.env.LLM_PRICE_IN_PER_M, 0.15),
    priceOutPerM: num(process.env.LLM_PRICE_OUT_PER_M, 0.6),
  },

  commerce: {
    /** Simulated minutes per real minute for the order lifecycle (10 = a 30 min delivery plays out in 3 min). */
    simSpeed: num(process.env.SIM_SPEED, 10),
    confirmationTtlMs: num(process.env.CONFIRMATION_TTL_SECONDS, 600) * 1000,
    highValueThreshold: 2000,
    maxQtyPerLine: 20,
    /** is_open in the dataset is the source of truth. Set true to also close restaurants outside open_hours (IST). */
    enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === 'true',
  },

  evalTokenEnabled: process.env.EVAL_TOKEN_ENABLED !== 'false',
  /** How Genie reaches the MCP tools: "inprocess" (linked in-memory transport) or "http" (our own /mcp endpoint). */
  genieMcpMode: (process.env.GENIE_MCP_MODE === 'http' ? 'http' : 'inprocess') as 'http' | 'inprocess',
  publicBaseUrl: process.env.PUBLIC_BASE_URL || '',
};

export type Config = typeof config;
