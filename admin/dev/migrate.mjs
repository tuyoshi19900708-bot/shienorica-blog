// ローカル検証専用：migrations/*.sql を順番に適用する（Wrangler と同じ d1_migrations 表を使う）
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export function applyMigrations(rawDb, log = () => {}) {
  rawDb.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  const applied = new Set(rawDb.prepare('SELECT name FROM d1_migrations').all().map((r) => r.name));
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf8');
    rawDb.exec('BEGIN');
    try {
      rawDb.exec(sql);
      rawDb.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(f);
      rawDb.exec('COMMIT');
      log(`migration applied: ${f}`);
    } catch (e) {
      rawDb.exec('ROLLBACK');
      throw e;
    }
  }
}
