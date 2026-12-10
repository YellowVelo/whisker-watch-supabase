#!/usr/bin/env node
// Combines CI evidence records into the short file kept for a release
// candidate (spec 0093, FR12). See docs/testing/release-evidence/README.md.
//
//   node scripts/evidence/combine.mjs --records <dir> --input <file.json>
//        [--candidate <sha>] [--out <file.md>]
//
// The output goes into a public repo, so nothing is copied from a record or
// the input without being checked against what that field may hold. Anything
// missing reads "not recorded", never "pass".

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  JOBS,
  NOT_RECORDED,
  isFunctionName,
  isMigrationName,
  isSha,
  isTestFile,
} from './make-record.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHECK_FIELDS = { environmentCheck: 'Environment check', releaseCheck: 'Release check' };
const ITEM_FIELDS = {
  defectsFromFixes: 'Defects introduced by fixes',
  openP0P1: 'Open P0/P1 items',
  openLaunchBlocking: 'Open launch-blocking items',
  gatesMet: 'Gates met',
};
const RESULT_WORDS = ['pass', 'fail', 'cancelled', 'not run'];

const oneOf = (value, allowed) => (allowed.includes(value) ? value : NOT_RECORDED);
const word = (value) => oneOf(value, RESULT_WORDS);
const number = (value) => (Number.isInteger(value) && value >= 0 ? value : NOT_RECORDED);

// A bad value is an error, not "not recorded" or an empty list: either would
// misreport what was typed. The message names the field, never the value.
export function readInput(input) {
  const unknown = Object.keys(input).filter((key) => !Object.hasOwn(CHECK_FIELDS, key) && !Object.hasOwn(ITEM_FIELDS, key));
  if (unknown.length > 0) {
    throw new Error(`The input file has an unknown field. Allowed: ${[...Object.keys(CHECK_FIELDS), ...Object.keys(ITEM_FIELDS)].join(', ')}.`);
  }
  const out = {};
  for (const key of Object.keys(CHECK_FIELDS)) {
    if (input[key] === undefined) out[key] = NOT_RECORDED;
    else if (input[key] === 'pass' || input[key] === 'fail') out[key] = input[key];
    else throw new Error(`${key} must be "pass" or "fail", or left out.`);
  }
  for (const key of Object.keys(ITEM_FIELDS)) {
    const value = input[key];
    if (value === undefined) out[key] = NOT_RECORDED;
    else if (Array.isArray(value) && value.every((v) => /^(?:[A-Z]{1,3}-?)?\d{1,4}$/.test(v))) {
      out[key] = value.length > 0 ? value.join(', ') : 'none';
    } else throw new Error(`${key} must be a list of item numbers such as "PA-12", or left out.`);
  }
  return out;
}

export function readRecords(dir) {
  const records = [];
  for (const name of fs.readdirSync(dir, { recursive: true }).sort()) {
    if (!String(name).endsWith('.json')) continue;
    const record = JSON.parse(fs.readFileSync(path.join(dir, String(name)), 'utf8'));
    if (record?.recordVersion === 1 && Object.hasOwn(JOBS, record.job)) records.push(record);
  }
  return records;
}

function counts(suite) {
  const parts = [suite.passed, suite.failed, suite.skipped].map(number);
  return parts.includes(NOT_RECORDED) ? NOT_RECORDED : parts.join(' / ');
}

function recordSection(record) {
  const job = JOBS[record.job];
  const attempt = Number.isInteger(record.attempt) && record.attempt > 0 ? record.attempt : null;
  const kind = attempt === null ? NOT_RECORDED : attempt === 1 ? 'first attempt' : `rerun (attempt ${attempt})`;
  const date = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(record.date) ? record.date : NOT_RECORDED;
  const runId = /^\d+$/.test(record.runId) ? record.runId : NOT_RECORDED;
  const lines = [
    `## ${record.job}: ${kind}`,
    '',
    `- Environment: ${job.environment}`,
    `- Commit tested: ${isSha(record.testedCommit) ? record.testedCommit : NOT_RECORDED}`,
    `- Run: ${runId}`,
    `- Date: ${date}`,
    `- Job result: ${word(record.jobResult)}`,
    `- Checks: ${job.checks
      .map(({ name }) => `${name} ${word(record.checks?.find((c) => c.name === name)?.result)}`)
      .join('; ')}`,
    '',
    '| Suite | What it proves | Result | Passed / failed / skipped |',
    '|---|---|---|---|',
  ];
  const notable = [];
  for (const { name, proof } of job.suites) {
    const suite = record.suites?.find((s) => s.name === name) ?? {};
    lines.push(`| ${name} | ${proof} | ${word(suite.result)} | ${counts(suite)} |`);
    for (const file of Array.isArray(suite.files) ? suite.files : []) {
      if (isTestFile(file.file) && (file.failed > 0 || /\/(sign-up|beta-signup|early-adopter-signup)\/index\.test\.ts$/.test(file.file))) {
        notable.push(`- ${file.file}: ${counts(file)}`);
      }
    }
  }
  if (notable.length > 0) lines.push('', 'Files with failures, and the sign-up files:', '', ...notable);

  if (job.backend) {
    const migrations = record.migrationsApplied;
    const applied = Array.isArray(migrations) && migrations.length > 0 && migrations.every(isMigrationName);
    lines.push(
      '',
      `Migrations applied: ${applied ? `${migrations.length}: ${migrations.map((m) => m.split('_')[0]).join(', ')}` : NOT_RECORDED}`,
      '',
    );
    const functions = Object.entries(record.functions && typeof record.functions === 'object' ? record.functions : {})
      .filter(([name, hash]) => isFunctionName(name) && /^[0-9a-f]{64}$/.test(hash));
    if (functions.length === 0) lines.push(`Function fingerprints: ${NOT_RECORDED}`);
    else lines.push('| Function | Fingerprint |', '|---|---|', ...functions.map(([name, hash]) => `| ${name} | ${hash} |`));
  }
  return lines;
}

export function combine({ records, input = {}, candidate, now = new Date() }) {
  const found = [...new Set(records.map((r) => r.candidateCommit).filter(isSha))];
  const sha = candidate ?? (found.length === 1 ? found[0] : null);
  if (!isSha(sha)) {
    throw new Error(
      found.length > 1
        ? 'The records are for more than one candidate commit. Pass --candidate <full sha>.'
        : 'No candidate commit. Pass --candidate <full sha>.',
    );
  }
  // A record for another commit says nothing about this one.
  const mine = records.filter((r) => r.candidateCommit === sha);
  const entered = readInput(input);

  const lines = [
    `# Release evidence for ${sha.slice(0, 7)}`,
    '',
    `Candidate commit: ${sha}`,
    `Written: ${now.toISOString().slice(0, 10)}`,
    '',
    '## Entered by hand',
    '',
    ...Object.entries({ ...CHECK_FIELDS, ...ITEM_FIELDS }).map(([key, label]) => `- ${label}: ${entered[key]}`),
  ];
  for (const job of Object.keys(JOBS)) {
    const runs = mine
      .filter((r) => r.job === job)
      .sort((a, b) => Number(a.runId) - Number(b.runId) || a.attempt - b.attempt);
    if (runs.length === 0) lines.push('', `## ${job}`, '', `${NOT_RECORDED} (no record for this commit)`);
    for (const record of runs) lines.push('', ...recordSection(record));
  }
  return { sha, text: `${lines.join('\n')}\n` };
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      records: { type: 'string' },
      input: { type: 'string' },
      candidate: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (!values.records) throw new Error('Usage: combine.mjs --records <dir> [--input <file.json>] [--candidate <sha>] [--out <file.md>]');
  const now = new Date();
  const { sha, text } = combine({
    records: readRecords(values.records),
    input: values.input ? JSON.parse(fs.readFileSync(values.input, 'utf8')) : {},
    candidate: values.candidate,
    now,
  });
  const out =
    values.out ?? path.join(REPO, 'docs/testing/release-evidence', `${now.toISOString().slice(0, 10)}-${sha.slice(0, 7)}.md`);
  // 'wx': a saved record is never overwritten.
  fs.writeFileSync(out, text, { flag: 'wx' });
  console.log(`Written: ${path.resolve(out)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    // A JSON parse error quotes the file's text, so only say what it was.
    process.stderr.write(`${err instanceof SyntaxError ? 'A JSON file could not be parsed.' : err.message}\n`);
    process.exit(1);
  }
}
