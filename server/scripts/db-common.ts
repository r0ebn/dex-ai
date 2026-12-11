import type Database from 'better-sqlite3';

import fs from 'node:fs';
import path from 'node:path';

/** Tables whose row counts prove a copy holds the trading record, not just an empty schema. */
export const CORE_TABLES = [
  'tokens',
  'market_snapshots',
  'token_scores',
  'ai_decisions',
  'positions',
  'orders',
  'trades',
  'equity_snapshots',
  'settings',
];

export interface DbShape {
  migrations: number;
  tables: Record<string, number>;
}

export function describe(db: Database.Database): DbShape {
  const present = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => (row as { name: string }).name),
  );
  const tables: Record<string, number> = {};
  for (const table of CORE_TABLES) {
    tables[table] = present.has(table)
      ? (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
      : -1;
  }
  const migrations = present.has('schema_migrations')
    ? (db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n
    : 0;
  return { migrations, tables };
}

export function parseFlags(argv: string[], known: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    if (!known.includes(key)) fail(`unknown flag --${key} (known: ${known.map((k) => `--${k}`).join(', ')})`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) fail(`--${key} needs a value`);
    flags[key] = value;
    i += 1;
  }
  return flags;
}

export function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

/**
 * Locate the database the server uses. Accepted, in order: `--db`, `DATABASE_PATH`, `data/`
 * next to the working directory, `data/` one level up (when run from `server/`), and `data/`
 * two levels up (repo root when run from `server/scripts/`). The first existing file wins so the
 * scripts behave the same from the repo root and from `server/`.
 */
export function resolveDbPath(flag: string | undefined): string {
  const explicit = flag ?? process.env.DATABASE_PATH;
  if (explicit) return path.resolve(explicit);

  const candidates = ['data/trader.db', '../data/trader.db', '../../data/trader.db'];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (fs.existsSync(resolved)) return resolved;
  }
  return path.resolve('data/trader.db');
}
