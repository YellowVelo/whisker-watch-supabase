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
const jobs = Object.fromEntries(
  code
    .slice(code.indexOf('\njobs:\n') + '\njobs:\n'.length)
    .split(/^(?= {2}[a-z][a-z-]*:\n)/m)
    .map((block) => [block.match(/^ {2}([a-z-]+):/)[1], block]),
);
const stepsOf = (job) => job.slice(job.indexOf('    steps:\n')).trimEnd().split('\n      - ').slice(1).map((s) => `${s}\n`);
const drillSteps = stepsOf(jobs['restore-test']);
const wipeSteps = stepsOf(jobs.wipe);
const steps = [...drillSteps, ...wipeSteps];
// The part of a job before its steps.
const head = (job) => job.slice(0, job.indexOf('    steps:\n'));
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
  it('runs database, then files, then the forced failure, with the wipe in a later job', () => {
    expect(Object.keys(jobs)).toEqual(['restore-test', 'wipe']);
    expect(drillSteps.indexOf(RESTORE)).toBeLessThan(drillSteps.indexOf(FILES));
    expect(drillSteps.indexOf(FILES)).toBeLessThan(drillSteps.indexOf(FORCED));
    expect(drillSteps).not.toContain(WIPE);
    expect(wipeSteps.at(-1)).toBe(WIPE);
    expect(runScript(RESTORE)).toContain('bash scripts/restore-test.sh');
    expect(runScript(FILES)).toBe('node scripts/restore-files.mjs');
    expect(runScript(WIPE)).toBe('bash scripts/restore-wipe.sh');
  });

  it('the wipe is a job of its own that always runs after the drill job (AC2)', () => {
    expect(head(jobs.wipe)).toContain('\n    needs: restore-test\n');
    expect(head(jobs.wipe)).toContain('\n    if: always()\n');
    expect(head(jobs.wipe)).toContain('\n    runs-on: ubuntu-latest\n');
    // Nothing else, in either job, runs after a failure or a cancel.
    expect(code.match(/always\(\)|failure\(\)|cancelled\(\)/g)).toEqual(['always()']);
    expect(code).not.toContain('continue-on-error');
  });

  it('the wipe job brings its own checkout and database client', () => {
    expect(wipeSteps).toHaveLength(3);
    expect(wipeSteps[0]).toBe(drillSteps[0]);
    expect(wipeSteps[1]).toBe(drillSteps[1]);
    expect(wipeSteps[1]).toContain('postgresql-client-17');
  });

  it('wipe_only skips the drill and still wipes', () => {
    // A skipped drill job does not skip the wipe, because of its always().
    expect(head(jobs['restore-test'])).toContain('\n    if: inputs.wipe_only != true\n');
    expect(head(jobs.wipe)).not.toContain('inputs.');
    expect(wipeSteps.join('')).not.toContain('inputs.');
  });

  it('keeps the quarterly schedule, and its inputs default to a full, unforced run (FR6)', () => {
    expect(code).toContain("- cron: '0 9 15 1,4,7,10 *'");
    expect(code).toMatch(/backup_key:\n\s+description: [^\n]+\n\s+required: false\n\s+type: string\n/);
    for (const input of ['skip_files', 'force_failure', 'wipe_only']) {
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
    expect(secrets(code.slice(0, code.indexOf('\njobs:\n')))).toEqual([]);
    for (const job of Object.values(jobs)) expect(secrets(head(job))).toEqual([]);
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
    expect(drillSteps[0]).toContain('persist-credentials: false');
    expect(wipeSteps[0]).toContain('persist-credentials: false');
    // Workflow level only, so the lock is held until the wipe job has ended.
    expect(code.match(/concurrency:/g)).toHaveLength(1);
  });

  it.each(['restore-test', 'wipe'])('every %s step has a time limit, and the job outlasts them all together', (name) => {
    const limits = stepsOf(jobs[name]).map((s) => Number(s.match(/\n\s+timeout-minutes: (\d+)\n/)?.[1]));
    expect(limits.every((n) => n > 0)).toBe(true);
    const job = Number(head(jobs[name]).match(/\n {4}timeout-minutes: (\d+)\n/)[1]);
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
