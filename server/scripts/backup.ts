/**
 * Online SQLite backup with verification.
 *
 *   npm --prefix server run db:backup -- [--db <file>] [--out <dir>] [--keep <n>]
 *
 * Uses better-sqlite3's backup API, which takes a consistent snapshot of a live WAL database
 * without stopping the server. The copy is then opened on its own, integrity-checked and its row
 * counts reported, so a backup that cannot be restored is not reported as a good one.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CORE_TABLES, parseFlags, describe, fail, resolveDbPath } from './db-common.js';

const flags = parseFlags(process.argv.slice(2), ['db', 'out', 'keep']);
const dbPath = resolveDbPath(flags.db);
const outDir = path.resolve(
  flags.out ?? process.env.BACKUP_DIR ?? path.join(path.dirname(dbPath), 'backups'),
);
const keep = Number(flags.keep ?? 14);

if (!fs.existsSync(dbPath)) fail(`no database at ${dbPath}`);
if (!Number.isInteger(keep) || keep < 1) fail(`--keep must be a positive integer, got ${flags.keep}`);

const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('Z', 'Z');
const base = path.basename(dbPath, path.extname(dbPath));
const dest = path.join(outDir, `${base}-${stamp}.db`);
fs.mkdirSync(outDir, { recursive: true });

const source = new Database(dbPath, { readonly: true, fileMustExist: true });
const sourceCounts = describe(source);
source.close();

await new Promise<void>((resolve, reject) => {
  const live = new Database(dbPath, { readonly: true, fileMustExist: true });
  live
    .backup(dest)
    .then(() => {
      live.close();
      resolve();
    })
    .catch((error: unknown) => {
      live.close();
      reject(error);
    });
});

const copy = new Database(dest, { readonly: true, fileMustExist: true });
const integrity = String(copy.pragma('integrity_check', { simple: true }));
const copyCounts = describe(copy);
copy.close();

const drift = CORE_TABLES.filter((table) => (copyCounts.tables[table] ?? 0) < (sourceCounts.tables[table] ?? 0));
const sizeBytes = fs.statSync(dest).size;

const report = {
  ok: integrity === 'ok' && drift.length === 0,
  backup: dest,
  sizeBytes,
  integrity,
  tables: copyCounts.tables,
  migrations: copyCounts.migrations,
  source: { path: dbPath, migrations: sourceCounts.migrations },
  fewerRowsThanSource: drift,
};

const existing = fs
  .readdirSync(outDir)
  .filter((name) => name.startsWith(`${base}-`) && name.endsWith('.db'))
  .sort()
  .reverse();
for (const stale of existing.slice(keep)) fs.rmSync(path.join(outDir, stale));

console.log(JSON.stringify({ ...report, kept: Math.min(existing.length, keep) }, null, 2));
if (!report.ok) fail(`backup verification failed (integrity=${integrity}, drift=${drift.join(',') || 'none'})`);
