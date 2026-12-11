import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/client.js';
import { makeFileDb } from './helpers.js';

const serverDir = path.resolve(__dirname, '..');
const dirs: string[] = [];

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexai-backup-test-'));
  dirs.push(dir);
  return dir;
}

/** A real file database with migrations and seed data. Removed by afterEach, never before use. */
function fileDb(configure?: (file: string) => void): string {
  const { db, file, cleanup } = makeFileDb();
  dirs.push(path.dirname(file));
  void cleanup;
  db.close();
  configure?.(file);
  return file;
}

function count(file: string, table: string): number {
  const db = openDb({ path: file, initialize: false });
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  db.close();
  return row.n;
}

/** Runs a script and returns exit status plus parsed JSON stdout, never throwing on a non-zero exit. */
function run(
  script: 'backup.ts' | 'restore.ts',
  args: string[],
): { status: number; out: string; json: Record<string, unknown> | null } {
  try {
    const out = execFileSync('npx', ['tsx', path.join('scripts', script), ...args], {
      cwd: serverDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, out, json: parseJson(out) };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    const out = `${failed.stdout ?? ''}${failed.stderr ?? ''}`;
    return { status: failed.status ?? 1, out, json: parseJson(failed.stdout ?? '') };
  }
}

function parseJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function backupIn(out: string): string {
  return path.join(out, fs.readdirSync(out).find((name) => name.endsWith('.db'))!);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('backup script', () => {
  it('writes a verified copy with the same core-table rows and migration count', () => {
    const file = fileDb();
    const before = {
      decisions: count(file, 'ai_decisions'),
      settings: count(file, 'settings'),
      migrations: count(file, 'schema_migrations'),
    };
    const out = scratch();

    const result = run('backup.ts', ['--db', file, '--out', out]);

    expect(result.status).toBe(0);
    expect(result.json?.ok).toBe(true);
    expect(result.json?.integrity).toBe('ok');
    expect((result.json?.tables as Record<string, number>).ai_decisions).toBe(before.decisions);
    expect((result.json?.tables as Record<string, number>).settings).toBe(before.settings);
    expect(result.json?.migrations).toBe(before.migrations);

    const backups = fs.readdirSync(out).filter((name) => name.endsWith('.db'));
    expect(backups).toHaveLength(1);
    expect(count(path.join(out, backups[0]), 'ai_decisions')).toBe(before.decisions);
  });

  it('keeps only the newest N backups', () => {
    const file = fileDb();
    const out = scratch();
    for (let i = 0; i < 3; i += 1) {
      const stamp = new Date(Date.now() + i * 1000).toISOString();
      fs.writeFileSync(path.join(out, `trader-${stamp.replace(/[:.]/g, '-')}.db`), 'previous run');
    }

    const result = run('backup.ts', ['--db', file, '--out', out, '--keep', '2']);

    expect(result.status).toBe(0);
    expect(fs.readdirSync(out).filter((name) => name.endsWith('.db'))).toHaveLength(2);
  });

  it('fails instead of reporting success when the database does not exist', () => {
    const out = scratch();
    const result = run('backup.ts', ['--db', path.join(out, 'missing.db'), '--out', out]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('no database at');
  });
});

describe('restore script', () => {
  it('restores a backup and verifies the row counts match it', () => {
    const file = fileDb();
    const decisions = count(file, 'ai_decisions');
    const out = scratch();
    expect(run('backup.ts', ['--db', file, '--out', out]).status).toBe(0);
    const backup = backupIn(out);
    const target = path.join(scratch(), 'restored.db');

    const result = run('restore.ts', ['--from', backup, '--db', target]);

    expect(result.status).toBe(0);
    expect(result.json?.ok).toBe(true);
    expect(result.json?.integrity).toBe('ok');
    expect(result.json?.preRestore).toBeNull();
    expect(count(target, 'ai_decisions')).toBe(decisions);
  });

  it('refuses to overwrite a live database without --force and leaves it untouched', () => {
    const file = fileDb();
    const out = scratch();
    expect(run('backup.ts', ['--db', file, '--out', out]).status).toBe(0);
    const backup = backupIn(out);

    const live = fileDb((target) => {
      const db = openDb({ path: target, initialize: false });
      db.prepare("UPDATE settings SET value = 'changed-after-backup' WHERE key = 'trading_mode'").run();
      db.close();
    });

    const refused = run('restore.ts', ['--from', backup, '--db', live]);
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('refusing to overwrite');

    const db = openDb({ path: live, initialize: false });
    const mode = db.prepare("SELECT value FROM settings WHERE key = 'trading_mode'").get() as {
      value: string;
    };
    db.close();
    expect(mode.value).toBe('changed-after-backup');
  });

  it('takes a pre-restore snapshot before overwriting', () => {
    const file = fileDb();
    const out = scratch();
    expect(run('backup.ts', ['--db', file, '--out', out]).status).toBe(0);
    const backup = backupIn(out);
    const target = path.join(scratch(), 'restored.db');

    expect(run('restore.ts', ['--from', backup, '--db', target]).status).toBe(0);
    const forced = run('restore.ts', ['--from', backup, '--db', target, '--force', 'true']);

    expect(forced.status).toBe(0);
    expect(typeof forced.json?.preRestore).toBe('string');
    expect(fs.existsSync(String(forced.json?.preRestore))).toBe(true);
  });

  it('rejects a backup that fails integrity_check and writes nothing', () => {
    const dir = scratch();
    const corrupt = path.join(dir, 'corrupt.db');
    fs.writeFileSync(corrupt, 'this is not a sqlite database, not even close'.repeat(40));
    const target = path.join(dir, 'target.db');

    const result = run('restore.ts', ['--from', corrupt, '--db', target]);

    expect(result.status).toBe(1);
    expect(result.out).toMatch(/integrity_check|malformed|not a database/i);
    expect(fs.existsSync(target)).toBe(false);
  });
});
