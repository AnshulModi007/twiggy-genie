import type { AddressInfo } from 'node:net';
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { buildServices } from '../src/services.js';

/** Full app on an in-memory Postgres (PGlite), listening on a random port. */
export async function startTestApp(opts: { withGenie?: boolean } = {}) {
  const db = await openDb({ pgliteDir: 'memory://' });
  const services = await buildServices({ db });
  const server = services.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const evalToken = async (profile: Record<string, unknown>) => (await post('/api/eval/token', profile)).body.token as string;
  return {
    ...services,
    base,
    post,
    evalToken,
    close: async () => {
      server.close();
      await db.close();
    },
    config,
  };
}
