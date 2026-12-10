#!/usr/bin/env node
// Writes one CI job's evidence record (spec 0093, FR10/FR11).
//
//   node scripts/evidence/make-record.mjs <job>   -> ci-evidence/<job>.json
//
// The repo is public, so a record is built field by field from fixed words,
// numbers, commit ids and file, migration and function names. The raw test
// reports hold error text and are only read here, from $RUNNER_TEMP/ci-reports;
// they are never uploaded.
//
// Anything unknown reads "not recorded". A suite or check is "pass" only if
// its own CI step succeeded. This script never fails the job.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NOT_RECORDED = 'not recorded';
export const NOT_APPLICABLE = 'not applicable';

// `step` values are step ids in .github/workflows/ci.yml.
export const JOBS = {
  frontend: {
    environment: 'GitHub runner, no backend',
    backend: false,
    checks: [
      { name: 'install', step: 'install' },
      { name: 'lint', step: 'lint' },
      { name: 'typecheck', step: 'typecheck' },
      { name: 'build', step: 'build' },
    ],
    suites: [
      { name: 'app unit tests', step: 'unit_tests', proof: 'candidate', report: 'vitest.json', format: 'vitest' },
    ],
  },
  'edge-functions': {
    environment: 'throwaway Supabase built from the tested commit',
    backend: true,
    // ci.yml checks out the candidate itself, so GITHUB_SHA (the merge commit
    // on a pull request) is not what this job tested.
    testsCheckout: true,
    checks: [
      { name: 'function type check', step: 'typecheck_functions' },
      { name: 'backend built', step: 'build' },
      { name: 'every function starts', step: 'functions_start' },
      { name: 'test data seeded', step: 'seed' },
      { name: 'no email sent', step: 'no_email' },
      { name: 'security scanner', step: 'scanner' },
    ],
    suites: [
      { name: 'backend', step: 'backend_tests', proof: 'candidate', report: 'backend.xml', format: 'junit' },
      { name: 'code checks', step: 'code_checks', proof: 'candidate', report: 'code.xml', format: 'junit' },
      { name: 'backend unit', step: 'unit_tests', proof: 'candidate', report: 'unit.xml', format: 'junit' },
      { name: 'dev settings', step: 'dev_check', proof: 'dev check, not candidate proof', report: 'dev.xml', format: 'junit' },
    ],
  },
  e2e: {
    environment: 'shared wysker-watch-dev backend, not the candidate',
    backend: false,
    checks: [
      { name: 'Playwright version', step: 'playwright_version' },
      { name: 'install', step: 'install' },
    ],
    suites: [
      {
        name: 'browser tests',
        step: 'e2e',
        proof: 'candidate app on the shared dev backend, not the candidate backend',
        report: 'e2e.json',
        format: 'playwright',
      },
    ],
  },
};

const RESULTS = { success: 'pass', failure: 'fail', cancelled: 'cancelled', skipped: 'not run' };

export function resultWord(outcome) {
  return Object.hasOwn(RESULTS, outcome) ? RESULTS[outcome] : NOT_RECORDED;
}

export const isSha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
export const isMigrationName = (value) => typeof value === 'string' && /^\d{4}_[A-Za-z0-9_-]+\.sql$/.test(value);
export const isFunctionName = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(value);
export const isTestFile = (value) =>
  typeof value === 'string' && /^(?:src|scripts|supabase|e2e|workers)\/[A-Za-z0-9_./-]+\.(?:test|spec)\.[jt]sx?$/.test(value);

function totals(perFile) {
  const all = { passed: 0, failed: 0, skipped: 0 };
  for (const counts of perFile.values()) {
    for (const key of Object.keys(all)) all[key] += counts[key];
  }
  if (all.passed + all.failed + all.skipped === 0) return null;
  const files = [...perFile]
    .filter(([file]) => isTestFile(file))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, counts]) => ({ file, ...counts }));
  return { ...all, files };
}

function counter(perFile, file) {
  if (!perFile.has(file)) perFile.set(file, { passed: 0, failed: 0, skipped: 0 });
  return perFile.get(file);
}

const posix = (file) => String(file).replace(/\\/g, '/').replace(/^\.\//, '');

// Deno's --junit-path output. Failure text is XML-escaped, so a "<testcase"
// can only be a real tag.
function readJunit(text) {
  if (!text.includes('</testsuites>') && !/<testsuites\b[^>]*\/>/.test(text)) return null;
  const perFile = new Map();
  for (const [, attributes, body = ''] of text.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const counts = counter(perFile, posix(attributes.match(/\bclassname="([^"]*)"/)?.[1] ?? ''));
    if (/<(failure|error)\b/.test(body)) counts.failed += 1;
    else if (/<skipped\b/.test(body)) counts.skipped += 1;
    else counts.passed += 1;
  }
  return totals(perFile);
}

function readVitest(text, root) {
  const perFile = new Map();
  for (const result of JSON.parse(text).testResults) {
    const counts = counter(perFile, posix(path.relative(root, result.name)));
    let failed = 0;
    for (const { status } of result.assertionResults) {
      if (status === 'passed') counts.passed += 1;
      else if (status === 'failed') failed += 1;
      else counts.skipped += 1;
    }
    // A file that didn't load has no tests of its own.
    if (result.status === 'failed' && failed === 0) failed = 1;
    counts.failed += failed;
  }
  return totals(perFile);
}

function readPlaywright(text) {
  const perFile = new Map();
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      const counts = counter(perFile, `e2e/${posix(spec.file)}`);
      for (const { status } of spec.tests) {
        if (status === 'expected' || status === 'flaky') counts.passed += 1;
        else if (status === 'skipped') counts.skipped += 1;
        else counts.failed += 1;
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of JSON.parse(text).suites) walk(suite);
  return totals(perFile);
}

const READERS = { junit: readJunit, vitest: readVitest, playwright: readPlaywright };

// Counts from one raw report, or null if there is none or it can't be read.
export function readReport(format, file, root) {
  try {
    return READERS[format](fs.readFileSync(file, 'utf8'), root);
  } catch {
    return null;
  }
}

// One fingerprint per function: its own git tree hash together with _shared's,
// so a change in either one changes it.
export function functionFingerprints(root, revision) {
  const listing = execFileSync('git', ['ls-tree', revision, 'supabase/functions/'], { cwd: root, encoding: 'utf8' });
  const trees = new Map(
    [...listing.matchAll(/^\d+ tree ([0-9a-f]+)\tsupabase\/functions\/(.+)$/gm)].map(([, hash, name]) => [name, hash]),
  );
  const shared = trees.get('_shared') ?? '';
  const functions = [...trees]
    .filter(([name]) => isFunctionName(name))
    .map(([name, hash]) => [name, createHash('sha256').update(`${hash}\n${shared}`).digest('hex')]);
  if (functions.length === 0) throw new Error('no functions found');
  return Object.fromEntries(functions);
}

export function checkedOutCommit(root) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

// replay.mjs's build step fails unless every migration file was applied, so
// its success is what makes this list the applied one.
function appliedMigrations(root, buildOutcome) {
  if (buildOutcome !== 'success') return NOT_RECORDED;
  try {
    const files = fs.readdirSync(path.join(root, 'supabase/migrations')).filter((f) => f.endsWith('.sql'));
    return files.length > 0 && files.every(isMigrationName) ? files.sort() : NOT_RECORDED;
  } catch {
    return NOT_RECORDED;
  }
}

export function makeRecord(
  job,
  { env, root, reportDir, now = new Date(), fingerprints = functionFingerprints, headCommit = checkedOutCommit },
) {
  const spec = JOBS[job];
  if (!spec) throw new Error('unknown job');

  let steps = {};
  try {
    steps = JSON.parse(env.STEPS_JSON) ?? {};
  } catch {
    // Every step then reads "not recorded".
  }
  const outcome = (id) => steps[id]?.outcome;

  let commit = env.GITHUB_SHA;
  if (spec.testsCheckout) {
    try {
      commit = headCommit(root);
    } catch {
      commit = undefined;
    }
  }
  const testedCommit = isSha(commit) ? commit : NOT_RECORDED;
  const attempt = /^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT ?? '') ? Number(env.GITHUB_RUN_ATTEMPT) : NOT_RECORDED;

  let functions = NOT_APPLICABLE;
  if (spec.backend) {
    try {
      functions = fingerprints(root, testedCommit === NOT_RECORDED ? 'HEAD' : testedCommit);
    } catch {
      functions = NOT_RECORDED;
    }
  }

  return {
    recordVersion: 1,
    job,
    environment: spec.environment,
    candidateCommit: isSha(env.CANDIDATE_SHA) ? env.CANDIDATE_SHA : NOT_RECORDED,
    testedCommit,
    runId: /^\d+$/.test(env.GITHUB_RUN_ID ?? '') ? env.GITHUB_RUN_ID : NOT_RECORDED,
    attempt,
    date: now.toISOString(),
    jobResult: resultWord(env.JOB_STATUS),
    checks: spec.checks.map(({ name, step }) => ({ name, result: resultWord(outcome(step)) })),
    suites: spec.suites.map(({ name, step, proof, report, format }) => {
      // A step that never ran has no report of its own.
      const ran = outcome(step) !== 'skipped';
      const counts = ran ? readReport(format, path.join(reportDir, report), root) : null;
      return {
        name,
        proof,
        result: resultWord(outcome(step)),
        passed: counts?.passed ?? NOT_RECORDED,
        failed: counts?.failed ?? NOT_RECORDED,
        skipped: counts?.skipped ?? NOT_RECORDED,
        files: counts?.files ?? NOT_RECORDED,
      };
    }),
    migrationsApplied: spec.backend ? appliedMigrations(root, outcome('build')) : NOT_APPLICABLE,
    functions,
  };
}

function main([job]) {
  const root = process.cwd();
  const reportDir = path.join(process.env.RUNNER_TEMP ?? root, 'ci-reports');
  const record = makeRecord(job, { env: process.env, root, reportDir });
  fs.mkdirSync(path.join(root, 'ci-evidence'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ci-evidence', `${job}.json`), `${JSON.stringify(record, null, 2)}\n`);
  console.log(`Evidence record written: ci-evidence/${job}.json`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    // Exit 0 on purpose: a missing record counts as "not verified", and
    // recording must not change whether the job passes.
    console.log(`::warning::Evidence record not written (${err.code ?? 'error'}).`);
  }
}
