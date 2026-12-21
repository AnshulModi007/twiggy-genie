import { config } from './config.js';
import { buildServices } from './services.js';

const { app, db, genie } = await buildServices({ baseUrl: `http://127.0.0.1:${config.port}` });
const server = app.listen(config.port, () => {
  console.log(`Twiggy on http://localhost:${config.port}  (db: ${db.kind}, Genie: ${genie ? config.llm.model : 'off, no LLM key'})`);
});
const shutdown = () => server.close(() => void db.close().then(() => process.exit(0)));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
