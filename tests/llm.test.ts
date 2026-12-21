import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelChain } from '../src/agent/llm.js';

const sse = (text: string) =>
  new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
const dailyQuota = () =>
  new Response('{"error":{"message":"Rate limit reached for model on requests per day (RPD): Limit 100, Used 100"}}', { status: 429, headers: { 'retry-after': '864' } });

afterEach(() => vi.unstubAllGlobals());

describe('model chain', () => {
  it('switches to the next model when the daily quota runs out, and skips the spent one afterwards', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const model = JSON.parse(String(init.body)).model as string;
      asked.push(model);
      return model === 'big' ? dailyQuota() : sse(`hi from ${model}`);
    });
    const llm = createModelChain({ baseUrl: 'http://x', apiKey: 'k', model: 'big', fallbackModels: ['small'] });
    const first = await llm.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(first.content).toBe('hi from small');
    expect(llm.model).toBe('small');
    await llm.chat({ messages: [{ role: 'user', content: 'again' }] });
    expect(asked).toEqual(['big', 'small', 'small']); // no second request to the spent model
  });

  it('tells the user why a turn is waiting', async () => {
    let n = 0;
    vi.stubGlobal('fetch', async () => (n++ === 0 ? new Response('{"error":{"message":"tokens per minute"}}', { status: 429, headers: { 'retry-after': '1' } }) : sse('ok')));
    const seen: string[] = [];
    const llm = createModelChain({ baseUrl: 'http://x', apiKey: 'k', model: 'big', fallbackModels: ['small'] });
    const r = await llm.chat({ messages: [{ role: 'user', content: 'hi' }], onStatus: (m) => seen.push(m) });
    expect(r.content).toBe('ok');
    expect(seen).toEqual(['The free model is busy (rate limit). Retrying in 1s…']);
  });

  it('announces a switch to the backup model', async () => {
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => (JSON.parse(String(init.body)).model === 'big' ? dailyQuota() : sse('ok')));
    const seen: string[] = [];
    const llm = createModelChain({ baseUrl: 'http://x', apiKey: 'k', model: 'big', fallbackModels: ['small'] });
    await llm.chat({ messages: [{ role: 'user', content: 'hi' }], onStatus: (m) => seen.push(m) });
    expect(seen[0]).toMatch(/quota for big is used up/);
  });

  it('says when to come back once every model is spent', async () => {
    vi.stubGlobal('fetch', async () => dailyQuota());
    const llm = createModelChain({ baseUrl: 'http://x', apiKey: 'k', model: 'big', fallbackModels: ['small'] });
    await expect(llm.chat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/quota is used up.*15 min/);
  });
});
