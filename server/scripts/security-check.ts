/**
 * Run the security suite and record the outcome where the live gate reads it.
 *
 *   npm --prefix server run security:check
 *
 * The live gate only accepts a fresh, fully passing run, so a regression in any of the guarantees
 * (no key material in payloads or logs, no transfer path from the AI, duplicate execution blocked,
 * signer guard rails) closes live mode again.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db/client.js';
import { recordSecurityCheck } from '../src/wallet/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '..');
const outputFile = path.join(os.tmpdir(), `dexai-security-${Date.now()}.json`);

const run = spawnSync(
  process.execPath,
  [path.join(serverDir, 'node_modules', 'vitest', 'vitest.mjs'), 'run', 'tests/security.test.ts', 'tests/security-phase4.test.ts', '--reporter=json', `--outputFile=${outputFile}`],
  { cwd: serverDir, encoding: 'utf8' },
);

let total = 0;
let failed = 1;
let details: unknown = { stderr: (run.stderr ?? '').slice(-2000) };
try {
  const report = JSON.parse(fs.readFileSync(outputFile, 'utf8')) as {
    numTotalTests?: number;
    numFailedTests?: number;
    testResults?: { name?: string; assertionResults?: { title?: string; status?: string }[] }[];
  };
  total = report.numTotalTests ?? 0;
  failed = report.numFailedTests ?? (report.testResults?.length ? 0 : 1);
  details = (report.testResults ?? []).flatMap((file) =>
    (file.assertionResults ?? []).map((test) => ({ name: test.title, status: test.status })),
  );
} catch {
  // A crashed or unparsable run is a failed run.
  failed = 1;
} finally {
  fs.rmSync(outputFile, { force: true });
}

const dbPath = process.env.DATABASE_PATH ?? path.join(serverDir, '..', 'data', 'trader.db');
const db = openDb({ path: dbPath });
const row = recordSecurityCheck(db, { total, failed });
db.close();

const summary = `${total - failed}/${total} security checks passed`;
console.log(`[security:check] ${summary} (recorded ${row.run_at})`);
if (failed !== 0 || total === 0) {
  console.error('[security:check] live mode stays locked until this suite passes.');
  process.exit(1);
}
