// Spec 0093 (AC5): every backend test file is run by some group, and the
// seeding script's small helpers. No Docker, Deno or network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GROUPS } from './run-tests.mjs';
import { assertLocalUrl, legalVersions, parseStatusEnv } from './seed.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const onDisk = fs
  .readdirSync(path.join(REPO, 'supabase'), { recursive: true })
  .map((f) => `supabase/${f.split(path.sep).join('/')}`)
  .filter((f) => /\.test\.[jt]s$/.test(f) && !f.includes('node_modules'))
  .sort();

describe('backend test groups', () => {
  it('list every test file under supabase/ exactly once', () => {
    expect(Object.values(GROUPS).flatMap((g) => g.files).sort()).toEqual(onDisk);
  });

  it('run the three sign-up files against the throwaway backend', () => {
    for (const name of ['sign-up', 'beta-signup', 'early-adopter-signup']) {
      expect(GROUPS.backend.files).toContain(`supabase/functions/${name}/index.test.ts`);
    }
  });

  it('keep only the two hosted-settings checks on dev', () => {
    expect(GROUPS.dev.files).toEqual([
      'supabase/tests/password_reset_redirect.test.ts',
      'supabase/tests/auth_settings.test.ts',
    ]);
  });
});

// The required `edge-functions` job in ci.yml, as its text and its steps.
const ci = fs.readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const job = ci.slice(ci.indexOf('\n  edge-functions:\n'), ci.indexOf('\n  e2e:\n'));
const steps = job
  .replace(/^\s*#.*\n/gm, '')
  .split(/\n {6}- /)
  .slice(1);
const stepRunning = (command) => steps.findIndex((s) => s.includes(`run: ${command}`));
const groupStep = (group) => stepRunning(`node scripts/ci-backend/run-tests.mjs ${group}`);

describe('the edge-functions CI job (AC4, AC5, AC6)', () => {
  const CANDIDATE = ['backend', 'code', 'unit'];

  it('has every test group, and runs each of them once', () => {
    expect(Object.keys(GROUPS).sort()).toEqual([...CANDIDATE, 'dev'].sort());
    for (const group of Object.keys(GROUPS)) {
      expect(job.split(`run-tests.mjs ${group}`).length - 1, group).toBe(1);
      expect(groupStep(group), group).toBeGreaterThan(-1);
    }
    expect(steps[groupStep('backend')]).toContain('--env-file="$WORKDIR/test.env"');
  });

  it('reports no test result unless the backend was built, started and seeded', () => {
    const order = [
      stepRunning('node scripts/ci-backend/replay.mjs build'),
      stepRunning('bash scripts/check-functions-start.sh'),
      stepRunning('node scripts/ci-backend/seed.mjs seed'),
    ];
    expect(order[0]).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // No `if:`, so a failed step before them skips them.
    for (const i of order) expect(steps[i]).not.toMatch(/\bif:/);
    expect(steps[order[2]]).toContain('id: seed');

    const after = [
      ...Object.keys(GROUPS).map(groupStep),
      stepRunning('node scripts/ci-backend/seed.mjs check'),
      stepRunning('node scripts/ci-backend/scan.mjs'),
    ];
    for (const i of after) {
      expect(i).toBeGreaterThan(order[2]);
      expect(steps[i]).toContain("if: ${{ !cancelled() && steps.seed.outcome == 'success' }}");
    }
    // Only the evidence upload may be ignored; no check or test ever is.
    expect(job.slice(0, job.indexOf('\n    steps:'))).not.toContain('continue-on-error');
    const ignored = steps.filter((s) => s.includes('continue-on-error'));
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toMatch(/^uses: actions\/upload-artifact@v4\n/);
  });

  it('always destroys the backend it built', () => {
    const stop = steps[stepRunning('node scripts/ci-backend/replay.mjs stop')];
    expect(stop).toContain("if: ${{ always() && steps.build.outcome != 'skipped' }}");
  });

  it('gives hosted keys to the labelled dev check only', () => {
    const dev = steps[groupStep('dev')];
    expect(dev).toMatch(/^name: Dev settings check, not candidate proof\n/);
    expect(dev).toContain('secrets.');
    for (const step of steps) if (step !== dev) expect(step).not.toContain('secrets.');
    // Nothing set for the whole job either.
    expect(job.slice(0, job.indexOf('\n    steps:'))).not.toContain('secrets.');
    expect(ci.slice(0, ci.indexOf('\njobs:'))).not.toContain('secrets.');
  });
});

describe('seeding helpers', () => {
  it('reads the CLI status lines', () => {
    expect(parseStatusEnv('noise\nAPI_URL="http://127.0.0.1:54321"\r\nANON_KEY="a.b.c"\n')).toEqual({
      API_URL: 'http://127.0.0.1:54321',
      ANON_KEY: 'a.b.c',
    });
  });

  it('refuses anything but this computer', () => {
    expect(() => assertLocalUrl('http://127.0.0.1:54321')).not.toThrow();
    expect(() => assertLocalUrl('https://example.supabase.co')).toThrow(/local throwaway/);
    expect(() => assertLocalUrl('http://127.0.0.1.example.com')).toThrow(/local throwaway/);
    expect(() => assertLocalUrl(undefined)).toThrow(/local throwaway/);
  });

  it('records the live legal versions for the fixture account', () => {
    const source = fs.readFileSync(path.join(REPO, 'supabase/functions/_shared/legalVersions.ts'), 'utf8');
    const versions = legalVersions(source);
    expect(versions.terms_version).toBeTruthy();
    expect(versions.privacy_version).toBeTruthy();
  });
});
