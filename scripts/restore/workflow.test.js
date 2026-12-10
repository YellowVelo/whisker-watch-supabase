// Spec 0094 (FR2, FR6; AC1, AC2): the wiring of .github/workflows/db-restore-test.yml.
// Reads the file as text and runs the restore step's own script with stand-ins.
// Whether GitHub then does what the file says is only proved by a real run.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const yml = fs
  .readFileSync(path.resolve(HERE, '../../.github/workflows/db-restore-test.yml'), 'utf8')
  .replace(/\r\n/g, '\n');

// On Windows a plain "bash" can be WSL's; use the one that comes with Git.
const BASH =
  process.platform === 'win32'
    ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../..', 'bin/bash.exe')
    : 'bash';

// Comment lines are dropped so a comment can't satisfy or break a check.
const code = yml.replace(/^\s*#.*\n/gm, '');
const steps = code.slice(code.indexOf('    steps:\n')).split('\n      - ').slice(1);
const step = (name) => {
  const found = steps.find((s) => s.startsWith(`name: ${name}\n`));
  if (!found) throw new Error(`step not found: ${name}`);
  return found;
};
const runScript = (block) => {
  const [, inline, body] = block.match(/\n\s+run: (\|\n)?([\s\S]*)$/);
  return inline ? body.replace(/^ {10}/gm, '') : body.trim();
};
const secrets = (block) => [...new Set([...block.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))].sort();

const RESTORE = step('Run restore test');
const FILES = step('Restore test-account files');
const FORCED = step('Forced failure (test only)');
const WIPE = step('Wipe the scratch project');

describe('restore drill workflow (spec 0094)', () => {
  it('runs database, then files, then the forced failure, then the wipe last', () => {
    expect(steps.indexOf(RESTORE)).toBeLessThan(steps.indexOf(FILES));
    expect(steps.indexOf(FILES)).toBeLessThan(steps.indexOf(FORCED));
    expect(steps.indexOf(FORCED)).toBeLessThan(steps.indexOf(WIPE));
    expect(steps.at(-1)).toBe(WIPE);
    expect(runScript(RESTORE)).toContain('bash scripts/restore-test.sh');
    expect(runScript(FILES)).toBe('node scripts/restore-files.mjs');
    expect(runScript(WIPE)).toBe('bash scripts/restore-wipe.sh');
  });

  it('the wipe always runs, and no other step runs after a failure (AC2)', () => {
    expect(WIPE).toMatch(/\n\s+if: always\(\)\n/);
    for (const other of steps.filter((s) => s !== WIPE)) {
      expect(other).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
    }
    expect(code).not.toContain('continue-on-error');
  });

  it('keeps the quarterly schedule, and its inputs default to a full, unforced run (FR6)', () => {
    expect(code).toContain("- cron: '0 9 15 1,4,7,10 *'");
    expect(code).toMatch(/backup_key:\n\s+description: [^\n]+\n\s+required: false\n\s+type: string\n/);
    for (const input of ['skip_files', 'force_failure']) {
      expect(code).toMatch(new RegExp(`${input}:\\n\\s+description: [^\\n]+\\n\\s+type: boolean\\n\\s+default: false\\n`));
    }
    // On a schedule the inputs are empty, which both conditions read as "off".
    expect(FILES).toMatch(/\n\s+if: inputs\.skip_files != true\n/);
    expect(FORCED).toMatch(/\n\s+if: inputs\.force_failure == true\n/);
    expect(runScript(FORCED)).toMatch(/\nexit 1$/m);
  });

  it('only a scheduled run may find no deleted file', () => {
    expect(FILES).toContain("FILE_DRILL_ALLOW_NO_DELETED: ${{ github.event_name == 'schedule' && '1' || '0' }}");
  });

  it('builds the scratch address from the allowed target, with no trailing slash', () => {
    const url = "SCRATCH_SUPABASE_URL: ${{ format('https://{0}.supabase.co', secrets.RESTORE_TEST_ALLOW_TARGET) }}\n";
    expect(FILES).toContain(url);
    expect(WIPE).toContain(url);
  });

  it('gives each step only the secrets it needs, with the two R2 credentials apart', () => {
    expect(secrets(RESTORE)).toEqual([
      'BACKUP_ENCRYPTION_PASSPHRASE', 'R2_ACCESS_KEY_ID', 'R2_ACCOUNT_ID', 'R2_BUCKET_NAME',
      'R2_SECRET_ACCESS_KEY', 'RESTORE_TEST_ALLOW_TARGET', 'RESTORE_TEST_DB_URL',
    ]);
    expect(secrets(FILES)).toEqual([
      'R2_ACCOUNT_ID', 'R2_STORAGE_ACCESS_KEY_ID', 'R2_STORAGE_BUCKET_NAME', 'R2_STORAGE_SECRET_ACCESS_KEY',
      'RESTORE_TEST_ALLOW_TARGET', 'RESTORE_TEST_DB_URL', 'SCRATCH_SUPABASE_PUBLISHABLE_KEY',
      'SCRATCH_SUPABASE_SECRET_KEY',
    ]);
    expect(secrets(WIPE)).toEqual(['RESTORE_TEST_ALLOW_TARGET', 'RESTORE_TEST_DB_URL', 'SCRATCH_SUPABASE_SECRET_KEY']);
    expect(secrets(FORCED)).toEqual([]);
    // Nothing is shared at workflow or job level.
    expect(secrets(code.slice(0, code.indexOf('    steps:\n')))).toEqual([]);
  });

  it('never puts an input or other expression into script text, or the typed key into env', () => {
    for (const s of steps) {
      if (/\n\s+run: /.test(s)) expect(runScript(s)).not.toContain('${{');
    }
    expect(code).not.toContain('inputs.backup_key }}');
    expect(code).not.toMatch(/\n\s+BACKUP_KEY:/);
    expect(code).not.toContain('run-name');
    expect(code).not.toContain('set -x');
  });

  it('asks only to read the code, and runs one drill at a time without cancelling', () => {
    expect(code).toMatch(/\npermissions:\n {2}contents: read\n\njobs:/);
    expect(code).toMatch(/\nconcurrency:\n {2}group: db-restore-test\n {2}cancel-in-progress: false\n/);
    expect(steps[0]).toContain('persist-credentials: false');
  });

  it('every step has a time limit, and the job outlasts them all together', () => {
    const limits = steps.map((s) => Number(s.match(/\n\s+timeout-minutes: (\d+)\n/)?.[1]));
    expect(limits.every((n) => n > 0)).toBe(true);
    const job = Number(code.match(/\n {4}timeout-minutes: (\d+)\n/)[1]);
    expect(job).toBeGreaterThan(limits.reduce((a, b) => a + b, 0));
  });

  // The step's own script under GitHub's default shell flags, with stand-ins
  // for jq (returning `typed`) and for the restore script.
  function runRestoreStep(typed, { jqFails = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drill-wf-'));
    const seen = path.join(dir, 'seen').replace(/\\/g, '/');
    const stubs = `jq() { [ -z "$JQ_FAILS" ] || return 5; printf '%s' "$TYPED"; }
bash() { printf '%s|%s' "$*" "$BACKUP_KEY" > "$SEEN"; }
`;
    const run = spawnSync(BASH, ['-e', '-c', stubs + runScript(RESTORE)], {
      env: { ...process.env, TYPED: typed, SEEN: seen, JQ_FAILS: jqFails ? '1' : '', GITHUB_EVENT_PATH: 'event.json' },
      encoding: 'utf8',
    });
    const result = { status: run.status, output: run.stdout + run.stderr, seen: fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : null };
    fs.rmSync(dir, { recursive: true, force: true });
    return result;
  }

  it('hands the typed backup_key to the script as data, printing nothing', () => {
    const typed = 'x"; echo INJECTED $(echo INJECTED) `echo INJECTED`';
    const run = runRestoreStep(typed);
    expect(run.status).toBe(0);
    expect(run.output).toBe('');
    expect(run.seen).toBe(`scripts/restore-test.sh|${typed}`);
    expect(runRestoreStep('').seen).toBe('scripts/restore-test.sh|');
  });

  it('does not restore the newest backup instead if the typed key cannot be read', () => {
    const run = runRestoreStep('', { jqFails: true });
    expect(run.status).not.toBe(0);
    expect(run.seen).toBeNull();
  });
});
