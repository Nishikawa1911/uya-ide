/**
 * SQLite базасын сыртқы PostgreSQL-ге (мысалы, Neon) сақтап отыру.
 *
 * Render-дің тегін тарифінде диск тұрақты емес: сервер ұйықтап оянғанда немесе жаңартылғанда
 * `data/uya.sqlite` өшеді. DATABASE_URL берілсе:
 *   1) іске қосылғанда соңғы көшірме Postgres-тен жүктеліп, SQLite файлына жазылады;
 *   2) жұмыс кезінде өзгеріс болса, бірнеше секунд сайын базаның толық көшірмесі (VACUUM INTO, gzip) сақталады;
 *   3) тоқтар алдында (SIGTERM) соңғы көшірме міндетті түрде жазылады.
 * Бір уақытта екі сервер болса (жаңарту кезінде), тек ең соңғы іске қосылған сервер жаза алады
 * (owner бағаны) — ескі сервер жаңа сервердің деректерін қайта жазып жібермейді.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import pg from 'pg';
import type { Db } from './db.ts';

const KEY = 'main';

function sslFor(url: string): pg.ClientConfig['ssl'] {
  // Neon және басқа бұлттық Postgres TLS талап етеді; localhost-та TLS жоқ
  return /localhost|127\.0\.0\.1/.test(url) || /sslmode=disable/.test(url) ? false : { rejectUnauthorized: true };
}

function cleanUrl(url: string): string {
  // pg кітапханасы sslmode/channel_binding параметрлерін өзі түсіндіреді, ssl-ді біз басқарамыз
  try {
    const u = new URL(url);
    u.searchParams.delete('sslmode');
    u.searchParams.delete('channel_binding');
    return u.toString();
  } catch {
    return url;
  }
}

export class SnapshotSync {
  private pool: pg.Pool;
  private owner = randomUUID();
  private timer: NodeJS.Timeout | null = null;
  private lastChanges = -1;
  private saving: Promise<void> | null = null;
  private lost = false;
  private log: (m: string) => void;

  private constructor(url: string, log: (m: string) => void) {
    this.log = log;
    this.pool = new pg.Pool({ connectionString: cleanUrl(url), ssl: sslFor(url), max: 2, idleTimeoutMillis: 30_000 });
    this.pool.on('error', (e) => this.log(`Postgres байланыс қатесі: ${e.message}`));
  }

  /** Іске қосу: кестені дайындау, иелікті алу және бар көшірмені SQLite файлына қалпына келтіру. */
  static async restore(url: string, dbPath: string, log: (m: string) => void = console.log): Promise<SnapshotSync> {
    const s = new SnapshotSync(url, log);
    await s.pool.query(`CREATE TABLE IF NOT EXISTS uya_snapshots (
      key TEXT PRIMARY KEY,
      data BYTEA,
      owner TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    // Иелікті аламыз: осыдан кейін ескі сервер (егер әлі жұмыс істеп тұрса) жаза алмайды
    const { rows } = await s.pool.query(
      `INSERT INTO uya_snapshots (key, data, owner) VALUES ($1, NULL, $2)
       ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner
       RETURNING data, size_bytes, updated_at`,
      [KEY, s.owner],
    );
    const data: Buffer | null = rows[0]?.data ?? null;
    mkdirSync(path.dirname(dbPath), { recursive: true });
    if (data && data.length) {
      for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
      writeFileSync(dbPath, gunzipSync(data));
      log(`Дерекқор Postgres көшірмесінен қалпына келтірілді (${rows[0].size_bytes} байт, ${new Date(rows[0].updated_at).toISOString()}).`);
    } else {
      log('Postgres-те әлі көшірме жоқ: жаңа дерекқормен басталады.');
    }
    return s;
  }

  /** Өзгерістерді бақылау: intervalMs сайын, база өзгерген болса ғана сақтайды. */
  start(db: Db, intervalMs = 5000) {
    this.lastChanges = this.changes(db);
    this.timer = setInterval(() => { void this.save(db).catch((e) => this.log(`Көшірме сақталмады: ${e.message}`)); }, intervalMs);
    this.timer.unref();
  }

  private changes(db: Db): number {
    return Number(db.get('SELECT total_changes() AS n')?.n ?? 0);
  }

  /** Өзгеріс болса (немесе force), базаның дәйекті көшірмесін Postgres-ке жазады. */
  async save(db: Db, force = false): Promise<void> {
    if (this.lost) return;
    if (this.saving) { await this.saving; if (!force) return; }
    const now = this.changes(db);
    if (!force && now === this.lastChanges) return;
    this.saving = (async () => {
      const tmp = path.join(tmpdir(), `uya-snapshot-${process.pid}-${Date.now()}.sqlite`);
      try {
        db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
        const gz = gzipSync(readFileSync(tmp));
        const r = await this.pool.query(
          'UPDATE uya_snapshots SET data = $1, size_bytes = $2, updated_at = now() WHERE key = $3 AND owner = $4',
          [gz, gz.length, KEY, this.owner],
        );
        if (r.rowCount === 0) {
          this.lost = true;
          this.log('Көшірме сақтау тоқтатылды: дерекқорды жаңа іске қосылған сервер басқарып жатыр.');
          return;
        }
        this.lastChanges = now;
      } finally {
        if (existsSync(tmp)) rmSync(tmp, { force: true });
      }
    })();
    try { await this.saving; } finally { this.saving = null; }
  }

  /** Тоқтау: соңғы өзгерістерді сақтап, байланысты жабады. */
  async stop(db: Db): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try { await this.save(db); } catch (e: any) { this.log(`Соңғы көшірме сақталмады: ${e.message}`); }
    await this.pool.end().catch(() => {});
  }
}
