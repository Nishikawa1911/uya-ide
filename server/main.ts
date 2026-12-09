import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { SnapshotSync } from './snapshot.ts';

// DATABASE_URL берілсе (мысалы, Render + Neon), SQLite базасы Postgres-те сақталып отырады
const databaseUrl = (process.env.DATABASE_URL || '').trim();
const snapshot = databaseUrl ? await SnapshotSync.restore(databaseUrl, loadConfig().dbPath) : null;

const app = createApp();
snapshot?.start(app.ctx.db, Number(process.env.SNAPSHOT_INTERVAL_MS) || 5000);
const port = await app.listen();
console.log(`Ұя IDE сервері дайын: http://${app.ctx.cfg.host}:${port}  (дерекқор: ${app.ctx.cfg.dbPath}${snapshot ? ', Postgres-ке сақталады' : ''})`);

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log('\nСервер тоқтатылуда…');
    if (snapshot) await snapshot.stop(app.ctx.db);
    await app.close();
    process.exit(0);
  });
}
