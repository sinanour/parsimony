import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from '../db';
import { embeddedNames, isBinary, readEmbedded } from '../runtime';
import { migrateExcelDateFormats } from './010_excel_date_formats';

const dir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Migrations that change data in ways SQL can't express, as code. They're imported here rather than read from
 * the directory, so a standalone binary (where only the .sql files are embedded) bundles them too. Their ids
 * share the numbering of the SQL files, and each runs once, in a transaction, like them.
 */
const CODE_MIGRATIONS: Record<string, (db: Db) => void> = {
  '010_excel_date_formats': migrateExcelDateFormats,
};

export type Migration = { id: string } & ({ file: string; run?: undefined } | { file?: undefined; run: (db: Db) => void });

/**
 * Migration files are `NNN_description.sql`, applied with the code migrations in id order. `file` is a path in
 * this directory, or in a standalone binary, the key of the embedded copy.
 */
export function listMigrations(): Migration[] {
  const files: Migration[] = (isBinary ? embeddedNames('migrations/') : fs.readdirSync(dir))
    .filter((f) => /^\d{3}_[\w-]+\.sql$/.test(f))
    .map((f) => ({ id: f.replace(/\.sql$/, ''), file: isBinary ? `migrations/${f}` : path.join(dir, f) }));
  const code: Migration[] = Object.entries(CODE_MIGRATIONS).map(([id, run]) => ({ id, run }));
  const all = [...files, ...code].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const numbers = all.map((m) => m.id.slice(0, 3));
  const clash = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (clash) throw new Error(`Two migrations are numbered ${clash}`);
  return all;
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
    const sql = m.file !== undefined ? readMigration(m.file) : null;
    db.tx(() => {
      if (sql !== null) db.raw.exec(sql);
      else m.run!(db);
      db.run('INSERT INTO schema_migrations (id) VALUES (?)', [m.id]);
    });
    applied.push(m.id);
  }
  return applied;
}
