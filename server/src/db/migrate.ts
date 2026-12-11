import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Migrations live one level up from this module in both src/ and dist/ (the build copies them). */
function migrationsDir(): string {
  const candidates = [path.join(here, 'migrations'), path.join(here, '..', 'migrations')];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  throw new Error(`No migrations directory found. Looked in: ${candidates.join(', ')}`);
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export function runMigrations(db: Database.Database): MigrationResult {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);

  const dir = migrationsDir();
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const already = new Set(
    db.prepare('SELECT name FROM schema_migrations').all().map((r) => (r as { name: string }).name),
  );
  const applied: string[] = [];
  const skipped: string[] = [];

  const insert = db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)');

  for (const file of files) {
    if (already.has(file)) {
      skipped.push(file);
      continue;
    }
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const apply = db.transaction(() => {
      db.exec(sql);
      insert.run(file, new Date().toISOString());
    });
    apply();
    applied.push(file);
  }

  return { applied, skipped };
}
