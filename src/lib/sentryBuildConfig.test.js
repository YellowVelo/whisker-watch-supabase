// Spec 0084 QA: guards for the build and backup settings that keep source
// maps private (AC6, AC7) and keep the backup safe from its Sentry check-ins
// (AC8, AC9). These read the config files as text; the real proof is the
// live checks in QA_Test_Plan.md §5.12.
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

describe('source maps stay private (spec 0084, AC6/AC7)', () => {
  it('public/.assetsignore keeps any .map file out of the published site', () => {
    const lines = read('public/.assetsignore').split(/\r?\n/).map((l) => l.trim());
    expect(lines).toContain('*.map');
  });

  it('vite.config.js only makes maps when there is a token, hides them, and deletes them after upload', () => {
    const config = read('vite.config.js');
    expect(config).toMatch(/const sentryUploadEnabled = !!process\.env\.SENTRY_AUTH_TOKEN/);
    expect(config).toMatch(/sourcemap:\s*sentryUploadEnabled \? 'hidden' : false/);
    expect(config).toMatch(/disable:\s*!sentryUploadEnabled/);
    expect(config).toMatch(/filesToDeleteAfterUpload:\s*\[\s*'\.\/dist\/\*\*\/\*\.map'\s*\]/);
    // The service worker is written after the upload step, so it must not make its own map.
    expect(config).toMatch(/workbox:\s*\{[^}]*sourcemap:\s*false/s);
    // A failed upload must not fail the build.
    expect(config).toMatch(/errorHandler:/);
  });

  it('the Sentry plugin is the last plugin, after VitePWA', () => {
    const config = read('vite.config.js');
    const pwa = config.indexOf('VitePWA({');
    const sentry = config.indexOf('sentryVitePlugin({');
    const pluginsEnd = config.indexOf('\n  ],', sentry);
    expect(pwa).toBeGreaterThan(-1);
    expect(sentry).toBeGreaterThan(pwa);
    expect(config.slice(sentry, pluginsEnd)).not.toMatch(/\n {4}[a-zA-Z]+\(\{/);
  });

  it('@sentry/vite-plugin is pinned to an exact version', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.devDependencies['@sentry/vite-plugin']).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

// Pulls one step's `run: |` script out of db-backup.yml by its name.
function stepBlock(yml, name) {
  const start = yml.indexOf(`- name: '${name}'`);
  if (start === -1) throw new Error(`step not found: ${name}`);
  const next = yml.indexOf('\n      - ', start + 1);
  return yml.slice(start, next === -1 ? undefined : next);
}

function runScript(block) {
  const lines = block.split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l));
  const body = lines.slice(at + 1);
  const indent = body.find((l) => l.trim())?.match(/^\s*/)?.[0].length ?? 0;
  return body.map((l) => l.slice(indent)).join('\n');
}

const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;

describe('backup Sentry check-ins (spec 0084, AC8/AC9)', () => {
  const yml = read('.github/workflows/db-backup.yml');
  const inProgress = stepBlock(yml, 'Sentry check-in: in progress');
  const result = stepBlock(yml, 'Sentry check-in: result');

  it('in-progress runs first, before checkout and the backup', () => {
    const steps = yml.indexOf('    steps:');
    expect(yml.indexOf("- name: 'Sentry check-in: in progress'")).toBeGreaterThan(steps);
    expect(yml.indexOf("- name: 'Sentry check-in: in progress'")).toBeLessThan(yml.indexOf('actions/checkout'));
    expect(yml.indexOf("- name: 'Sentry check-in: in progress'")).toBeLessThan(yml.indexOf('scripts/backup-db.sh'));
  });

  it('the result step is last, always runs, and sends ok only on success', () => {
    expect(yml.indexOf("- name: 'Sentry check-in: result'")).toBeGreaterThan(yml.indexOf('scripts/backup-db.sh'));
    expect(yml.slice(yml.indexOf("- name: 'Sentry check-in: result'")).match(/- name:/g)).toHaveLength(1);
    expect(result).toMatch(/if: always\(\)/);
    expect(result).toMatch(/CHECKIN_STATUS: \$\{\{ job\.status == 'success' && 'ok' \|\| 'error' \}\}/);
  });

  it('the address comes from the secret and is never printed', () => {
    expect(yml).toMatch(/SENTRY_CRON_URL: \$\{\{ secrets\.SENTRY_CRON_URL \}\}/);
    expect(yml).not.toMatch(/echo[^\n]*SENTRY_CRON_URL/);
    expect(yml).not.toMatch(/set -x/);
    for (const block of [inProgress, result]) {
      expect(block).not.toMatch(/continue-on-error:\s*false/);
      expect(runScript(block)).toMatch(/curl -fs --max-time 10 -o \/dev\/null/);
    }
  });

  // Runs each step's real script with GitHub's shell flags (bash -eo pipefail)
  // and a stand-in curl that records the address and fails, like an
  // unreachable Sentry would.
  const cases = [
    ['https://o1.ingest.sentry.io/api/2/cron/nightly-database-backup/key/', 'https://o1.ingest.sentry.io/api/2/cron/nightly-database-backup/key/?status='],
    ['https://o1.ingest.sentry.io/api/2/cron/nightly-database-backup/key', 'https://o1.ingest.sentry.io/api/2/cron/nightly-database-backup/key/?status='],
    ['https://o1.ingest.sentry.io/api/2/cron/x/?sentry_key=abc', 'https://o1.ingest.sentry.io/api/2/cron/x/?sentry_key=abc&status='],
  ];

  for (const [label, block, status] of [
    ['in progress', inProgress, 'in_progress'],
    ['ok', result, 'ok'],
    ['error', result, 'error'],
  ]) {
    it.skipIf(!hasBash).each(cases)(`${label}: builds the right address from %s, and a failed check-in never fails the step`, (cronUrl, expected) => {
      const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cron-')), 'curl.log');
      const script = `curl() { for a in "$@"; do last="$a"; done; printf '%s\\n' "$last" >> "$CURL_LOG"; return 7; }\n${runScript(block)}`;
      const run = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
        env: { ...process.env, SENTRY_CRON_URL: cronUrl, CHECKIN_STATUS: status, CURL_LOG: log },
        encoding: 'utf8',
      });
      expect(run.status).toBe(0);
      expect(fs.readFileSync(log, 'utf8').trim()).toBe(`${expected}${status}`);
    });

    it.skipIf(!hasBash)(`${label}: with no address set, sends nothing and passes`, () => {
      const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cron-')), 'curl.log');
      const script = `curl() { echo called >> "$CURL_LOG"; return 7; }\n${runScript(block)}`;
      const env = { ...process.env, CHECKIN_STATUS: status, CURL_LOG: log };
      delete env.SENTRY_CRON_URL;
      const run = spawnSync('bash', ['-eo', 'pipefail', '-c', script], { env, encoding: 'utf8' });
      expect(run.status).toBe(0);
      expect(fs.existsSync(log)).toBe(false);
    });

    // Spec 0091, FR11/AC6c: a failed check-in shows a warning naming it, never
    // the address, and still never fails the step.
    it.skipIf(!hasBash)(`${label}: a failed check-in prints a warning without the address`, () => {
      const cronUrl = 'https://o1.ingest.sentry.io/api/2/cron/nightly-database-backup/secretkey/';
      const script = `curl() { printf '404'; return 22; }\n${runScript(block)}`;
      const run = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
        env: { ...process.env, SENTRY_CRON_URL: cronUrl, CHECKIN_STATUS: status },
        encoding: 'utf8',
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain(`::warning::Sentry check-in (${status}) failed`);
      expect(run.stdout).toContain('HTTP 404');
      expect(run.stdout + run.stderr).not.toContain('ingest.sentry.io');
      expect(run.stdout + run.stderr).not.toContain('secretkey');
    });

    it.skipIf(!hasBash)(`${label}: a successful check-in prints no warning`, () => {
      const script = `curl() { printf '202'; return 0; }\n${runScript(block)}`;
      const run = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
        env: { ...process.env, SENTRY_CRON_URL: 'https://o1.ingest.sentry.io/x/', CHECKIN_STATUS: status },
        encoding: 'utf8',
      });
      expect(run.status).toBe(0);
      expect(run.stdout).not.toContain('::warning::');
    });
  }
});

// Spec 0091 (FR2/FR3, AC2–AC5): GitHub's schedule is only a fallback; it skips
// itself when a backup already succeeded recently, and hand runs never skip.
describe.each([
  ['.github/workflows/db-backup.yml', 'db-backup', '37 12 * * *', 'Run backup'],
  ['.github/workflows/storage-backup.yml', 'storage-backup', '52 12 * * *', 'Run storage backup'],
])('backup fallback and skip (spec 0091): %s', (file, group, cron, backupStep) => {
  // Normalize Windows line endings (core.autocrlf) so the checks below match.
  const yml = read(file).replace(/\r\n/g, '\n');
  const skip = stepBlock(yml, 'Skip if a backup already ran');
  const workflowFile = path.basename(file);

  it('runs one at a time, queueing instead of cancelling (AC4)', () => {
    expect(yml).toMatch(new RegExp(`\\nconcurrency:\\n  group: ${group}\\n  cancel-in-progress: false\\n`));
  });

  it('the schedule is the later fallback time', () => {
    expect(yml).toContain(`- cron: '${cron}'`);
    expect(yml.match(/- cron:/g)).toHaveLength(1);
  });

  it('asks only for read access to Actions and code', () => {
    expect(yml).toMatch(/\npermissions:\n  actions: read\n  contents: read\n\njobs:/);
  });

  it('a hand run only counts as scheduled when the test-only input says so (AC5)', () => {
    expect(skip).toContain(
      "IS_SCHEDULED: ${{ github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.simulate_schedule == true) }}",
    );
    expect(yml).toMatch(/simulate_schedule:\n\s+description: [^\n]+\n\s+type: boolean\n\s+default: false/);
    expect(yml).toMatch(/skip_window_hours:\n\s+description: [^\n]+\n\s+type: string\n\s+default: '20'/);
    expect(skip).toContain(`WORKFLOW_FILE: ${workflowFile}`);
    expect(skip).toContain(`BACKUP_STEP: ${backupStep}`);
    expect(yml).toContain(`- name: ${backupStep}\n`);
  });

  it('the skip check is the first step, and every later step is skipped on a skip (AC2)', () => {
    const steps = yml.slice(yml.indexOf('    steps:'));
    const all = steps.split('\n      - ').slice(1);
    expect(all[0]).toMatch(/^name: 'Skip if a backup already ran'/);
    expect(all[0]).toContain('id: skipcheck');
    for (const step of all.slice(1)) {
      expect(step).toMatch(/\n\s+if: (always\(\) && )?steps\.skipcheck\.outputs\.skip != 'true'\n/);
    }
  });

  if (group === 'storage-backup') {
    it('keeps the allow_large_prune input working', () => {
      expect(yml).toMatch(/allow_large_prune:\n\s+description: [^\n]+\n\s+type: boolean\n\s+default: false/);
      expect(yml).toContain("ALLOW_LARGE_PRUNE: ${{ inputs.allow_large_prune && '1' || '0' }}");
    });
  }

  // Runs the real step script with a stand-in `gh` that answers from fixed
  // data and records the calls it gets.
  function runSkip({ scheduled, hours, runs = [], backedUp = [], ghFails = false }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-'));
    const out = path.join(dir, 'out');
    const calls = path.join(dir, 'calls');
    fs.writeFileSync(out, '');
    const gh = `gh() {
  printf '%s\\n' "$*" >> "$GH_CALLS"
  if [ "$GH_FAILS" = 1 ]; then return 1; fi
  case "$*" in
    *"/workflows/"*) for r in $FAKE_RUNS; do echo "$r"; done ;;
    *"/jobs"*) n=0; for r in $FAKE_BACKED_UP; do case "$*" in *"/runs/$r/jobs"*) n=1 ;; esac; done; echo "$n" ;;
  esac
}
`;
    const env = {
      ...process.env,
      IS_SCHEDULED: scheduled ? 'true' : 'false',
      WINDOW_HOURS: hours ?? '',
      WORKFLOW_FILE: workflowFile,
      BACKUP_STEP: backupStep,
      GITHUB_OUTPUT: out,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_RUN_ID: '999',
      GH_CALLS: calls,
      GH_FAILS: ghFails ? '1' : '0',
      FAKE_RUNS: runs.join(' '),
      FAKE_BACKED_UP: backedUp.join(' '),
    };
    const run = spawnSync('bash', ['-eo', 'pipefail', '-c', gh + runScript(skip)], { env, encoding: 'utf8' });
    return {
      status: run.status,
      stdout: run.stdout,
      output: fs.readFileSync(out, 'utf8').trim(),
      calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [],
    };
  }

  it.skipIf(!hasBash)('a hand run never asks GitHub and never skips (AC5)', () => {
    const r = runSkip({ scheduled: false, runs: ['1'], backedUp: ['1'] });
    expect(r.status).toBe(0);
    expect(r.output).toBe('skip=false');
    expect(r.calls).toEqual([]);
  });

  it.skipIf(!hasBash)('scheduled, after a successful backup: skips and says why (AC2)', () => {
    const r = runSkip({ scheduled: true, runs: ['5', '7'], backedUp: ['7'] });
    expect(r.status).toBe(0);
    expect(r.output).toBe('skip=true');
    expect(r.stdout).toMatch(/Skipping: a backup already succeeded in run 7 \(within the last 20 hours\)/);
  });

  it.skipIf(!hasBash)('scheduled, with no backup in the window: runs in full (AC3)', () => {
    const r = runSkip({ scheduled: true, runs: [] });
    expect(r.status).toBe(0);
    expect(r.output).toBe('skip=false');
    expect(r.stdout).toContain('No successful backup in the last 20 hours');
  });

  it.skipIf(!hasBash)('a run that only skipped itself does not count as a backup', () => {
    const r = runSkip({ scheduled: true, runs: ['5'], backedUp: [] });
    expect(r.output).toBe('skip=false');
  });

  it.skipIf(!hasBash)('asks for successful runs of this workflow since the window start, excluding itself', () => {
    const before = Date.now();
    const r = runSkip({ scheduled: true, hours: '0' });
    expect(r.output).toBe('skip=false');
    const call = r.calls[0];
    expect(call).toContain(`repos/owner/repo/actions/workflows/${workflowFile}/runs`);
    expect(call).toContain('status=success');
    expect(call).toContain('select(.id != 999)');
    const since = Date.parse(call.match(/created=>=(\S+)/)[1]);
    // Window 0 hours: "since" is now (to the second).
    expect(Math.abs(since - before)).toBeLessThan(60_000);

    const r20 = runSkip({ scheduled: true });
    const since20 = Date.parse(r20.calls[0].match(/created=>=(\S+)/)[1]);
    expect(Math.abs(before - 20 * 3600_000 - since20)).toBeLessThan(60_000);
  });

  it.skipIf(!hasBash)('a window that is not a whole number falls back to 20 hours with a warning', () => {
    const r = runSkip({ scheduled: true, hours: '-1; rm -rf /' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('::warning::skip_window_hours');
    expect(r.stdout).toContain('No successful backup in the last 20 hours');
  });

  it.skipIf(!hasBash)('if GitHub cannot be asked, backs up anyway with a warning', () => {
    const r = runSkip({ scheduled: true, ghFails: true });
    expect(r.status).toBe(0);
    expect(r.output).toBe('skip=false');
    expect(r.stdout).toContain("::warning::Couldn't check earlier runs");
  });
});
