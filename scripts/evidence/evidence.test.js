// Spec 0093 (AC8, FR10-FR13): CI evidence records and the combined file, with
// made-up inputs.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { JOBS, checkedOutCommit, functionFingerprints, makeRecord, readReport } from './make-record.mjs';
import { combine, readRecords } from './combine.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const HEAD = 'a'.repeat(40);
const MERGE = 'b'.repeat(40);
// Things that must never reach a record, planted in every raw report.
const SECRET = 'sb_secret_DUMMY person@example.com hunter2-password';

const junit = (cases) => `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="deno test" tests="9">
  <testsuite name="./supabase/functions/sign-up/index.test.ts">${cases}</testsuite>
</testsuites>`;
const CASE = (name, body = '') =>
  `<testcase name="${name}" classname="./supabase/functions/sign-up/index.test.ts" time="0.1">${body}</testcase>`;
const PASSING = junit(CASE('one') + CASE('two'));
const FAILING = junit(
  CASE('one') + CASE('bad', `<failure message="${SECRET}">${SECRET}</failure>`) + CASE('ign', '<skipped/>'),
);

function reports(name, files) {
  const dir = path.join(temp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
}

const stepsFor = (job, outcome, overrides = {}) =>
  Object.fromEntries(
    [...JOBS[job].checks, ...JOBS[job].suites].map(({ step }) => [
      step,
      { outcome: overrides[step] ?? outcome, outputs: { token: SECRET } },
    ]),
  );

function record(
  job,
  { reportDir = reports('empty', {}), steps, attempt = '1', status = 'success', env = {}, headCommit = () => HEAD } = {},
) {
  return makeRecord(job, {
    headCommit,
    root: REPO,
    reportDir,
    now: new Date('2026-12-09T10:00:00Z'),
    fingerprints: () => ({ 'sign-up': 'c'.repeat(64) }),
    env: {
      CANDIDATE_SHA: HEAD,
      GITHUB_SHA: MERGE,
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: attempt,
      JOB_STATUS: status,
      STEPS_JSON: JSON.stringify(steps ?? stepsFor(job, 'success')),
      SUPABASE_SERVICE_ROLE_KEY: SECRET,
      ...env,
    },
  });
}

const backendReports = (name, xml) =>
  reports(name, { 'backend.xml': xml, 'code.xml': xml, 'unit.xml': xml, 'dev.xml': xml });

const FIELDS = [
  'recordVersion',
  'job',
  'environment',
  'candidateCommit',
  'testedCommit',
  'runId',
  'attempt',
  'date',
  'jobResult',
  'checks',
  'suites',
  'migrationsApplied',
  'functions',
];

describe('evidence record', () => {
  it('has every FR10 field for a passing backend run', () => {
    const made = record('edge-functions', { reportDir: backendReports('pass', PASSING) });
    expect(Object.keys(made)).toEqual(FIELDS);
    expect(made).toMatchObject({
      candidateCommit: HEAD,
      testedCommit: HEAD,
      environment: 'throwaway Supabase built from the tested commit',
      attempt: 1,
      date: '2026-12-09T10:00:00.000Z',
      jobResult: 'pass',
      functions: { 'sign-up': 'c'.repeat(64) },
    });
    expect(made.migrationsApplied).toContain('0001_init_schema.sql');
    expect(made.suites[0]).toMatchObject({
      name: 'backend',
      result: 'pass',
      passed: 2,
      failed: 0,
      skipped: 0,
      files: [{ file: 'supabase/functions/sign-up/index.test.ts', passed: 2, failed: 0, skipped: 0 }],
    });
    expect(made.suites.at(-1).proof).toBe('dev check, not candidate proof');
  });

  it('records the checked-out commit and its fingerprints for edge-functions, not GITHUB_SHA', () => {
    const revisions = [];
    const made = makeRecord('edge-functions', {
      root: REPO,
      reportDir: reports('empty', {}),
      env: { CANDIDATE_SHA: HEAD, GITHUB_SHA: MERGE },
      headCommit: () => HEAD,
      fingerprints: (_root, revision) => {
        revisions.push(revision);
        return {};
      },
    });
    expect(made.testedCommit).toBe(HEAD);
    expect(revisions).toEqual([HEAD]);
    for (const job of ['frontend', 'e2e']) expect(record(job).testedCommit).toBe(MERGE);
  });

  it('reads the checked-out commit from git', () => {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
    expect(checkedOutCommit(REPO)).toBe(head);
  });

  it('records a failing rerun, with counts and nothing from the report text', () => {
    const made = record('edge-functions', {
      reportDir: backendReports('fail', FAILING),
      steps: stepsFor('edge-functions', 'success', { backend_tests: 'failure' }),
      attempt: '2',
      status: 'failure',
    });
    expect(made).toMatchObject({ attempt: 2, jobResult: 'fail' });
    expect(made.suites[0]).toMatchObject({ result: 'fail', passed: 1, failed: 1, skipped: 1 });
    const text = JSON.stringify(made);
    for (const word of [...SECRET.split(' '), 'bad', 'token']) expect(text).not.toContain(word);
  });

  it('reads "not recorded", never "pass", when the backend never built', () => {
    // Stale reports lying around must not be counted for steps that never ran.
    const made = record('edge-functions', {
      reportDir: backendReports('stale', PASSING),
      steps: stepsFor('edge-functions', 'skipped', { typecheck_functions: 'success', build: 'failure' }),
      status: 'failure',
    });
    expect(made.migrationsApplied).toBe('not recorded');
    for (const suite of made.suites) {
      expect(suite).toMatchObject({ result: 'not run', passed: 'not recorded', failed: 'not recorded' });
    }
  });

  it('records a run it knows nothing about', () => {
    const made = record('edge-functions', {
      headCommit: () => {
        throw new Error('not a git checkout');
      },
      env: { CANDIDATE_SHA: '', GITHUB_SHA: 'main', GITHUB_RUN_ATTEMPT: '', GITHUB_RUN_ID: '', JOB_STATUS: '', STEPS_JSON: '{' },
    });
    expect(made).toMatchObject({
      candidateCommit: 'not recorded',
      testedCommit: 'not recorded',
      attempt: 'not recorded',
      runId: 'not recorded',
      jobResult: 'not recorded',
    });
    expect([...made.checks, ...made.suites].map((x) => x.result)).toEqual(Array(10).fill('not recorded'));
  });

  it('says e2e ran against shared dev, not the candidate backend', () => {
    const dir = reports('e2e', {
      'e2e.json': JSON.stringify({
        errors: [{ message: SECRET }],
        suites: [
          {
            title: SECRET,
            suites: [
              {
                specs: [
                  { title: SECRET, file: 'pets.spec.js', tests: [{ status: 'expected' }, { status: 'unexpected' }] },
                  { title: 'x', file: 'pets.spec.js', tests: [{ status: 'skipped' }, { status: 'flaky' }] },
                ],
              },
            ],
          },
        ],
      }),
    });
    const made = record('e2e', { reportDir: dir });
    expect(made.environment).toBe('shared wysker-watch-dev backend, not the candidate');
    expect(made.suites[0]).toMatchObject({ passed: 2, failed: 1, skipped: 1 });
    expect(made.suites[0].files[0].file).toBe('e2e/pets.spec.js');
    expect(made).toMatchObject({ migrationsApplied: 'not applicable', functions: 'not applicable' });
    expect(JSON.stringify(made)).not.toContain('hunter2');
  });

  it('counts app unit tests, including a file that failed to load', () => {
    const dir = reports('vitest', {
      'vitest.json': JSON.stringify({
        testResults: [
          {
            name: path.join(REPO, 'src/lib/a.test.js'),
            status: 'passed',
            assertionResults: [{ status: 'passed' }, { status: 'pending' }],
          },
          { name: path.join(REPO, 'src/lib/b.test.js'), status: 'failed', message: SECRET, assertionResults: [] },
        ],
      }),
    });
    const made = record('frontend', { reportDir: dir });
    expect(made.suites[0]).toMatchObject({ passed: 1, failed: 1, skipped: 1 });
    expect(JSON.stringify(made)).not.toContain('hunter2');
  });

  it('gives no counts for a missing, broken or empty report', () => {
    const dir = reports('broken', { 'half.xml': '<testsuites><testsuite>', 'empty.json': '{"suites":[]}' });
    expect(readReport('junit', path.join(dir, 'none.xml'), REPO)).toBeNull();
    expect(readReport('junit', path.join(dir, 'half.xml'), REPO)).toBeNull();
    expect(readReport('playwright', path.join(dir, 'empty.json'), REPO)).toBeNull();
  });

  it('fingerprints every function from the commit', () => {
    const fingerprints = functionFingerprints(REPO, 'HEAD');
    expect(Object.keys(fingerprints)).toContain('sign-up');
    expect(Object.keys(fingerprints)).not.toContain('_shared');
    for (const hash of Object.values(fingerprints)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('writes a file and never fails the job', () => {
    const run = (job) =>
      spawnSync(process.execPath, [path.join(REPO, 'scripts/evidence/make-record.mjs'), job], {
        cwd: temp,
        env: { ...process.env, RUNNER_TEMP: temp, STEPS_JSON: '{}' },
        encoding: 'utf8',
      });
    expect(run('frontend').status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(temp, 'ci-evidence/frontend.json'), 'utf8')).job).toBe('frontend');
    const bad = run('nonsense');
    expect(bad.status).toBe(0);
    expect(bad.stdout).toContain('::warning::');
  });
});

describe('combined release evidence', () => {
  const failed = () =>
    record('edge-functions', {
      reportDir: backendReports('c-fail', FAILING),
      steps: stepsFor('edge-functions', 'success', { backend_tests: 'failure' }),
      status: 'failure',
    });
  const rerun = () => record('edge-functions', { reportDir: backendReports('c-pass', PASSING), attempt: '2' });

  it('keeps the failed first attempt beside the rerun, and marks what is missing', () => {
    const { text } = combine({ records: [rerun(), failed()] });
    expect(text).toContain(`Candidate commit: ${HEAD}`);
    expect(text.indexOf('edge-functions: first attempt')).toBeLessThan(text.indexOf('edge-functions: rerun (attempt 2)'));
    expect(text).toContain('| backend | candidate | fail | 1 / 1 / 1 |');
    expect(text).toContain('| dev settings | dev check, not candidate proof |');
    expect(text).toContain('- supabase/functions/sign-up/index.test.ts: 2 / 0 / 0');
    expect(text).toContain(`| sign-up | ${'c'.repeat(64)} |`);
    expect(text).toContain('Migrations applied:');
    expect(text).toContain('## frontend\n\nnot recorded (no record for this commit)');
    expect(text).toContain('## e2e\n\nnot recorded (no record for this commit)');
    for (const label of ['Environment check', 'Release check', 'Open P0/P1 items', 'Gates met']) {
      expect(text).toContain(`- ${label}: not recorded`);
    }
  });

  it('adds the hand-entered items', () => {
    const { text } = combine({
      records: [rerun()],
      input: { environmentCheck: 'pass', releaseCheck: 'fail', openP0P1: ['PA-12', '14'], gatesMet: [] },
    });
    expect(text).toContain('- Environment check: pass');
    expect(text).toContain('- Release check: fail');
    expect(text).toContain('- Open P0/P1 items: PA-12, 14');
    expect(text).toContain('- Gates met: none');
    expect(text).toContain('- Defects introduced by fixes: not recorded');
  });

  it('refuses hand-entered text that is not a result or an item number', () => {
    for (const input of [{ openP0P1: [SECRET] }, { releaseCheck: SECRET }, { openP0P1: 'PA-1' }, { notes: 'x' }]) {
      expect(() => combine({ records: [rerun()], input })).toThrow();
      try {
        combine({ records: [rerun()], input });
      } catch (err) {
        expect(err.message).not.toContain('hunter2');
      }
    }
  });

  it('copies nothing unexpected from a tampered record', () => {
    const bad = rerun();
    bad.environment = SECRET;
    bad.jobResult = SECRET;
    bad.checks[0].result = SECRET;
    bad.suites[0].proof = SECRET;
    bad.suites[0].passed = SECRET;
    bad.suites[0].files = [{ file: SECRET, failed: 1 }];
    bad.functions[SECRET] = SECRET;
    bad.migrationsApplied = [SECRET];
    bad.runId = SECRET;
    bad.date = SECRET;
    expect(combine({ records: [bad] }).text).not.toContain('hunter2');
  });

  it('never mixes two candidates', () => {
    const other = record('frontend', { env: { CANDIDATE_SHA: 'd'.repeat(40) } });
    expect(() => combine({ records: [rerun(), other] })).toThrow(/more than one candidate/);
    expect(combine({ records: [rerun(), other], candidate: HEAD }).text).toContain('## frontend\n\nnot recorded');
    expect(() => combine({ records: [] })).toThrow(/No candidate/);
  });

  it('reads downloaded artifact folders and never overwrites a saved file', () => {
    const dir = path.join(temp, 'downloaded');
    fs.mkdirSync(path.join(dir, 'evidence-edge-functions-attempt-1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'evidence-edge-functions-attempt-1/edge-functions.json'), JSON.stringify(rerun()));
    expect(readRecords(dir)).toHaveLength(1);

    const out = path.join(temp, 'release.md');
    const run = () =>
      spawnSync(process.execPath, [path.join(REPO, 'scripts/evidence/combine.mjs'), '--records', dir, '--out', out]);
    expect(run().status).toBe(0);
    expect(run().status).toBe(1);
    expect(fs.readFileSync(out, 'utf8')).toContain(HEAD);
  });
});

describe('ci.yml evidence steps (AC8)', () => {
  const ci = fs.readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const names = Object.keys(JOBS);
  const jobText = (name) => {
    const start = ci.indexOf(`\n  ${name}:\n`);
    const next = names.map((n) => ci.indexOf(`\n  ${n}:\n`)).filter((i) => i > start);
    return ci.slice(start, next.length ? Math.min(...next) : ci.length);
  };

  it.each(names)('%s always saves a record, and only the record', (name) => {
    const steps = jobText(name)
      .replace(/^\s*#.*\n/gm, '')
      .split(/\n {6}- /)
      .slice(1);
    const [make, upload] = steps.slice(-2);
    expect(make).toContain(`run: node scripts/evidence/make-record.mjs ${name}`);
    expect(make).toContain('if: always()');
    expect(make).toContain('CANDIDATE_SHA: ${{ github.event.pull_request.head.sha || github.sha }}');
    expect(upload).toContain('if: always()');
    expect(upload).toContain('continue-on-error: true');
    expect(upload).toContain('name: evidence-${{ github.job }}-attempt-${{ github.run_attempt }}');
    expect(upload).toMatch(/\n {10}path: ci-evidence\/\*\.json\n/);

    // Every step the record names exists, and every report it reads is written.
    const withId = (id) => steps.filter((s) => s.split('\n').some((line) => line.trim() === `id: ${id}`));
    for (const { step } of [...JOBS[name].checks, ...JOBS[name].suites]) {
      expect(withId(step), step).toHaveLength(1);
    }
    for (const { step, report } of JOBS[name].suites) {
      expect(withId(step)[0], step).toContain(`$RUNNER_TEMP/ci-reports/${report}`);
    }
  });

  it('checks out the candidate itself in edge-functions only (FR3)', () => {
    const checkout = (name) =>
      jobText(name)
        .replace(/^\s*#.*\n/gm, '')
        .split(/\n {6}- /)
        .filter((step) => step.startsWith('uses: actions/checkout@'));
    expect(checkout('edge-functions')).toHaveLength(1);
    expect(checkout('edge-functions')[0]).toMatch(
      /\n {10}ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}\n/,
    );
    for (const name of ['frontend', 'e2e']) expect(checkout(name)[0]).not.toContain('ref:');
  });

  it('uploads no raw report', () => {
    const paths = [...ci.matchAll(/^ +path: (.+)$/gm)].map((m) => m[1]);
    expect(paths.sort()).toEqual([...Array(3).fill('ci-evidence/*.json'), 'test-results/**/*.png']);
  });
});

describe('evidence edge cases (QA)', () => {
  const cancelled = () =>
    record('edge-functions', {
      reportDir: backendReports('qa-cancel', PASSING),
      steps: {
        ...stepsFor('edge-functions', 'skipped'),
        typecheck_functions: { outcome: 'success' },
        build: { outcome: 'cancelled' },
      },
      status: 'cancelled',
    });

  it('records a run cancelled during the build as cancelled, with no counts', () => {
    const made = cancelled();
    expect(made).toMatchObject({ jobResult: 'cancelled', migrationsApplied: 'not recorded' });
    expect(made.checks.find((c) => c.name === 'backend built').result).toBe('cancelled');
    for (const suite of made.suites) expect(suite).toMatchObject({ result: 'not run', passed: 'not recorded' });
    const { text } = combine({ records: [made] });
    expect(text).toContain('- Job result: cancelled');
    expect(text).toContain('| backend | candidate | not run | not recorded |');
  });

  it('never says pass for a candidate that has no record of its own', () => {
    const unknown = record('frontend', { env: { CANDIDATE_SHA: '' } });
    const { text } = combine({ records: [unknown, record('edge-functions')], candidate: 'e'.repeat(40) });
    expect(text).not.toMatch(/\bpass\b/);
    expect(text.match(/no record for this commit/g)).toHaveLength(Object.keys(JOBS).length);
  });

  it('ignores other JSON files, and refuses a cut-off record without quoting it', () => {
    const dir = path.join(temp, 'qa-mixed');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.json'), 'null');
    fs.writeFileSync(path.join(dir, 'b.json'), '{"recordVersion":1,"job":"nonsense"}');
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify(cancelled()));
    expect(readRecords(dir)).toHaveLength(1);

    fs.writeFileSync(path.join(dir, 'd.json'), `{"note":"${SECRET}`);
    const out = path.join(temp, 'qa-cut.md');
    const run = spawnSync(
      process.execPath,
      [path.join(REPO, 'scripts/evidence/combine.mjs'), '--records', dir, '--out', out],
      { encoding: 'utf8' },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('could not be parsed');
    expect(run.stderr).not.toContain('hunter2');
    expect(fs.existsSync(out)).toBe(false);
  });
});
