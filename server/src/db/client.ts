import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from './migrate.js';
import { seed } from './seed.js';

export type Db = Database.Database;

export interface OpenDbOptions {
  /** File path, or ':memory:' for tests. */
  path: string;
  /** Run migrations and seed idempotently on open. Default true. */
  initialize?: boolean;
}

export function openDb({ path: file, initialize = true }: OpenDbOptions): Db {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  if (initialize) {
    runMigrations(db);
    seed(db);
  }
  return db;
}
