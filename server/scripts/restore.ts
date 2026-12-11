/**
 * Restore a verified backup over the live database.
 *
 *   npm --prefix server run db:restore -- --from <backup.db> [--db <file>] [--force true]
 *
 * Refuses to overwrite an existing database unless `--force true` is passed, and takes a
 * pre-restore snapshot of the current file first. The restored file is re-opened on its own and
 * checked for integrity and row counts before success is reported. Stop the server first: a restore
 * replaces the file a running process has open.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CORE_TABLES, parseFlags, describe, fail, resolveDbPath } from './db-common.js';

const flags = parseFlags(process.argv.slice(2), ['from', 'db', 'force']);
const from = flags.from ?? process.env.RESTORE_FROM;
if (!from) fail('--from <backup.db> is required (or set RESTORE_FROM)');
const fromPath = path.resolve(from);
const target = resolveDbPath(flags.db);
const force = (flags.force ?? process.env.RESTORE_FORCE) === 'true';

if (!fs.existsSync(fromPath)) fail(`no backup at ${fromPath}`);

const source = new Database(fromPath, { readonly: true, fileMustExist: true });
const sourceIntegrity = String(source.pragma('integrity_check', { simple: true }));
const sourceShape = describe(source);
source.close();

if (sourceIntegrity !== 'ok') fail(`backup fails integrity_check: ${sourceIntegrity}`);
const missing = CORE_TABLES.filter((table) => sourceShape.tables[table] < 0);
if (missing.length) fail(`backup is missing core tables: ${missing.join(', ')}`);

if (fs.existsSync(target) && !force) {
  fail(`refusing to overwrite ${target}; stop the server and re-run with --force true`);
}

let preRestore: string | null = null;
if (fs.existsSync(target)) {
  preRestore = `${target}.pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const live = new Database(target, { readonly: true, fileMustExist: true });
  await live.backup(preRestore);
  live.close();
}

for (const suffix of ['', '-wal', '-shm']) {
  const file = `${target}${suffix}`;
  if (fs.existsSync(file)) fs.rmSync(file);
}
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.copyFileSync(fromPath, target);

const restored = new Database(target, { readonly: true, fileMustExist: true });
const integrity = String(restored.pragma('integrity_check', { simple: true }));
const shape = describe(restored);
restored.close();

const drift = CORE_TABLES.filter((table) => shape.tables[table] !== sourceShape.tables[table]);
const report = {
  ok: integrity === 'ok' && drift.length === 0,
  restored: target,
  from: fromPath,
  preRestore,
  integrity,
  migrations: shape.migrations,
  tables: shape.tables,
  rowCountMismatch: drift,
};

console.log(JSON.stringify(report, null, 2));
if (!report.ok) fail(`restore verification failed (integrity=${integrity}, drift=${drift.join(',') || 'none'})`);
