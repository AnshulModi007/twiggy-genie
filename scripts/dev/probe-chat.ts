// Dev helper: one Genie turn with every event printed. npx tsx scripts/dev/probe-chat.ts '<profile json>' 'message'
import { openDb } from '../../src/db.js';
import { buildServices } from '../../src/services.js';
const db = await openDb({ pgliteDir: 'memory://' });
const { auth, genie } = await buildServices({ db });
const { user, token } = await auth.createEvalUser(JSON.parse(process.argv[2]));
await genie!.turn({ user, token, conversationId: 'probe', text: process.argv[3], emit: (e) => e.type !== 'text' && console.log(JSON.stringify(e).slice(0, 400)) });
await db.close();
