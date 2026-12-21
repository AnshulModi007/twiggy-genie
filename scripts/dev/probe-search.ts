// Dev helper: run a catalogue search as a throwaway user. npx tsx scripts/dev/probe-search.ts '<profile json>' '<search json>'
import { openDb } from '../../src/db.js';
import { buildServices } from '../../src/services.js';
const db = await openDb({ pgliteDir: 'memory://' });
const { auth, commerce } = await buildServices({ db });
const { user } = await auth.createEvalUser(JSON.parse(process.argv[2]));
const r = await commerce.search(user, JSON.parse(process.argv[3]));
console.log(r.applied_filters, r.relaxed_query, r.results.map((x) => `${x.id} ${x.name} [${x.name_match}] ${x.matching_dishes.map((d) => `${d.name} ₹${d.price}`).join(', ')}`));
await db.close();
