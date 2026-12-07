import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from '../db';
import { embeddedNames, isBinary, readEmbedded } from '../runtime';

const dir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Migration files are `NNN_description.sql`, applied in name order. `file` is a path in this directory, or in a
 * standalone binary, the key of the embedded copy.
 */
export function listMigrations(): { id: string; file: string }[] {
  return (isBinary ? embeddedNames('migrations/') : fs.readdirSync(dir))
    .filter((f) => /^\d{3}_[\w-]+\.sql$/.test(f))
    .sort()
    .map((f) => ({ id: f.replace(/\.sql$/, ''), file: isBinary ? `migrations/${f}` : path.join(dir, f) }));
}

const readMigration = (file: string) => (isBinary ? readEmbedded(file).toString('utf8') : fs.readFileSync(file, 'utf8'));

/** Whether any migration has not been applied yet (true for a database that has never been migrated). */
export function hasPendingMigrations(db: Db): boolean {
  const table = db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
  if (!table) return true;
  const done = new Set(db.all<{ id: string }>('SELECT id FROM schema_migrations').map((r) => r.id));
  return listMigrations().some((m) => !done.has(m.id));
}

/** Applies pending migrations, each atomically. Returns the ids that were applied. */
export function migrate(db: Db): string[] {
  db.raw.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`);
  const done = new Set(db.all<{ id: string }>('SELECT id FROM schema_migrations').map((r) => r.id));
  const applied: string[] = [];
  for (const m of listMigrations()) {
    if (done.has(m.id)) continue;
    const sql = readMigration(m.file);
    db.tx(() => {
      db.raw.exec(sql);
      db.run('INSERT INTO schema_migrations (id) VALUES (?)', [m.id]);
    });
    applied.push(m.id);
  }
  return applied;
}
