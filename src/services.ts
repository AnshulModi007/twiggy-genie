import { Genie, httpConnector, inProcessConnector } from './agent/genie.js';
import { createModelChain } from './agent/llm.js';
import { DbSessionStore } from './agent/sessions.js';
import { createApp } from './app.js';
import { config } from './config.js';
import { openDb, migrateAndSeed, type Db } from './db.js';
import { Auth } from './domain/auth.js';
import { Commerce } from './domain/commerce.js';

export async function buildServices(opts: { db?: Db; pgliteDir?: string; databaseUrl?: string; genieMcpMode?: 'http' | 'inprocess'; baseUrl?: string } = {}) {
  const db = opts.db ?? (await openDb({ url: opts.databaseUrl ?? config.databaseUrl, pgliteDir: opts.pgliteDir ?? config.pgliteDir }));
  await migrateAndSeed(db);
  const auth = new Auth(db);
  const commerce = new Commerce(db, config.commerce);
  const names = (await db.query('SELECT name FROM restaurants')).rows.map((r) => r.name as string);
  const mode = opts.genieMcpMode ?? config.genieMcpMode;
  const genie = config.llm.apiKey
    ? new Genie({
        commerce,
        llm: createModelChain(config.llm),
        connect: mode === 'http' ? httpConnector(opts.baseUrl || config.publicBaseUrl || `http://127.0.0.1:${config.port}`) : inProcessConnector(commerce),
        restaurantNames: names,
        price: { inPerM: config.llm.priceInPerM, outPerM: config.llm.priceOutPerM },
        store: new DbSessionStore(db),
      })
    : undefined;
  const app = createApp({ auth, commerce, genie, evalTokenEnabled: config.evalTokenEnabled });
  return { db, auth, commerce, genie, app };
}
