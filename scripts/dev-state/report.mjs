#!/usr/bin/env node
// Spec 0093 (FR9): does wysker-watch-dev match main?
//
//   node scripts/dev-state/report.mjs
//
// Compares dev's applied migrations with the migration files on origin/main,
// and each deployed function's version, fingerprint (ezbr_sha256) and
// verify_jwt with the last release recorded by record-release.mjs. Extra and
// missing functions are listed with or without a record.
//
// Exit codes: 0 matches
//             1 does not match
//             2 dev, main or the record could not be read (never "matches")
//             3 bad command-line options
//             4 no release recorded, so the functions can't be checked
//
// Read-only on dev. The project is linked through a throwaway folder
// (--workdir <temp>), so the repo's own supabase/.temp link never changes.
// CLI output is untrusted data: every value is checked against what its field
// may hold before it's used or printed.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECTS, extractRows, runSupabase } from '../env-diff/env-diff.mjs';
import { redactConnectionStrings } from '../security-scan/check-advisors.mjs';
import { functionFingerprints, isFunctionName, isMigrationName, isSha } from '../evidence/make-record.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEV = PROJECTS.find((p) => p.name === 'dev');
export const RELEASE_FILE = 'docs/testing/release-evidence/dev-release.json';

export const MIGRATIONS_SQL =
  "select version, coalesce(name, '') as name from supabase_migrations.schema_migrations order by version;";

const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{32,128}$/.test(value);

// ---------------------------------------------------------------------------
// Dev
// ---------------------------------------------------------------------------

/** Dev's applied migrations as { version: name }. Throws on anything odd. */
export function readMigrationRows(rows) {
  const out = {};
  for (const row of rows) {
    const { version, name } = row ?? {};
    if (typeof version !== 'string' || !/^\d+$/.test(version) || typeof name !== 'string' || !/^[A-Za-z0-9_-]*$/.test(name)) {
      throw new Error('dev returned a migration row in an unexpected shape');
    }
    if (Object.hasOwn(out, version)) throw new Error('dev returned the same migration twice');
    out[version] = name;
  }
  if (Object.keys(out).length === 0) throw new Error('dev returned no migration history');
  return out;
}

/** `supabase functions list -o json` as { name: { version, ezbr_sha256, verify_jwt } }. */
export function readFunctionList(stdout) {
  const text = String(stdout);
  let list;
  try {
    list = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
  } catch {
    throw new Error('the function list is not valid JSON');
  }
  if (!Array.isArray(list)) throw new Error('the function list is not a list');
  const out = {};
  for (const entry of list) {
    const { slug, version, ezbr_sha256: hash, verify_jwt: jwt } = entry ?? {};
    if (!isFunctionName(slug) || !Number.isInteger(version) || !isHash(hash) || typeof jwt !== 'boolean') {
      throw new Error('the function list has an entry in an unexpected shape');
    }
    if (Object.hasOwn(out, slug)) throw new Error('the function list has the same function twice');
    out[slug] = { version, ezbr_sha256: hash, verify_jwt: jwt };
  }
  return out;
}

/** The only three CLI calls made. All read-only; link only writes to workdir. */
export function devCalls(workdir, sqlPath) {
  return [
    ['link', '--project-ref', DEV.ref, '--workdir', workdir],
    ['db', 'query', '--linked', '-o', 'json', '-f', sqlPath, '--workdir', workdir],
    ['functions', 'list', '--project-ref', DEV.ref, '-o', 'json', '--workdir', workdir],
  ];
}

export async function fetchDev({ run = runSupabase } = {}) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-state-'));
  try {
    fs.mkdirSync(path.join(workdir, 'supabase'));
    fs.writeFileSync(path.join(workdir, 'supabase', 'config.toml'), '');
    const sqlPath = path.join(workdir, 'migrations.sql');
    fs.writeFileSync(sqlPath, MIGRATIONS_SQL);
    const [link, query, list] = devCalls(workdir, sqlPath);
    await run(link);
    const migrations = readMigrationRows(extractRows(await run(query)));
    return { migrations, functions: readFunctionList(await run(list)) };
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

export function runGit(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/**
 * origin/main, freshly fetched: { commit, migrations: { version: name },
 * functions: { name: source fingerprint } }. A failed fetch throws, because an
 * old copy of main could read as "matches".
 */
export function readMain({ root = REPO, git = runGit, fingerprints = functionFingerprints } = {}) {
  let commit;
  try {
    git(root, ['fetch', '--quiet', 'origin', 'main']);
    commit = git(root, ['rev-parse', 'refs/remotes/origin/main']);
  } catch {
    throw new Error('could not fetch origin/main');
  }
  if (!isSha(commit)) throw new Error('could not read origin/main');
  const migrations = {};
  for (const file of git(root, ['ls-tree', '--name-only', commit, 'supabase/migrations/']).split('\n')) {
    const name = file.trim().replace('supabase/migrations/', '');
    if (!name.endsWith('.sql')) continue;
    const version = name.split('_')[0];
    if (!isMigrationName(name) || Object.hasOwn(migrations, version)) {
      throw new Error('main has a badly named or repeated migration file');
    }
    migrations[version] = name.slice(version.length + 1, -'.sql'.length);
  }
  if (Object.keys(migrations).length === 0) throw new Error('main has no migration files');
  return { commit, migrations, functions: fingerprints(root, commit) };
}

// ---------------------------------------------------------------------------
// Recorded release
// ---------------------------------------------------------------------------

/** The recorded release, null if there is none, or a throw if it's unreadable. */
export function readRelease(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error('the recorded release could not be read');
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    throw new Error('the recorded release is not valid JSON');
  }
  const functions = record?.functions && typeof record.functions === 'object' ? Object.entries(record.functions) : [];
  const valid =
    record?.recordVersion === 1 &&
    record.project === DEV.name &&
    isSha(record.commit) &&
    functions.length > 0 &&
    functions.every(
      ([name, f]) =>
        isFunctionName(name) && Number.isInteger(f?.version) && isHash(f.ezbr_sha256) && typeof f.verify_jwt === 'boolean' && isHash(f.source),
    );
  if (!valid) throw new Error('the recorded release is not in the expected shape');
  return record;
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

/** Differences that need no record: migrations, and extra or missing functions. */
export function compareWithMain(main, dev) {
  const problems = [];
  const versions = [...new Set([...Object.keys(main.migrations), ...Object.keys(dev.migrations)])].sort();
  for (const v of versions) {
    if (!Object.hasOwn(dev.migrations, v)) problems.push(`migration ${v}_${main.migrations[v]}: on main, not applied on dev`);
    else if (!Object.hasOwn(main.migrations, v)) problems.push(`migration ${v}_${dev.migrations[v]}: applied on dev, not on main`);
    else if (main.migrations[v] !== dev.migrations[v]) {
      problems.push(`migration ${v}: dev applied "${dev.migrations[v]}", main's file is "${main.migrations[v]}"`);
    }
  }
  const names = [...new Set([...Object.keys(main.functions), ...Object.keys(dev.functions)])].sort();
  for (const name of names) {
    if (!Object.hasOwn(dev.functions, name)) problems.push(`function ${name}: on main, missing from dev`);
    else if (!Object.hasOwn(main.functions, name)) problems.push(`function ${name}: extra on dev, not on main`);
  }
  return problems;
}

/** { verdict: 'matches' | 'does not match' | 'not recorded', problems }. */
export function compareDev(main, dev, release) {
  const problems = compareWithMain(main, dev);
  if (release) {
    for (const name of Object.keys(main.functions).sort()) {
      if (!Object.hasOwn(dev.functions, name)) continue;
      if (!Object.hasOwn(release.functions, name)) {
        problems.push(`function ${name}: not in the recorded release`);
        continue;
      }
      const was = release.functions[name];
      const now = dev.functions[name];
      for (const [field, label] of [['version', 'version'], ['ezbr_sha256', 'fingerprint'], ['verify_jwt', 'verify_jwt']]) {
        if (was[field] !== now[field]) problems.push(`function ${name}: ${label} on dev differs from the recorded release`);
      }
      if (was.source !== main.functions[name]) {
        problems.push(`function ${name}: its code on main changed after the recorded release`);
      }
    }
  }
  const verdict = problems.length > 0 ? 'does not match' : release ? 'matches' : 'not recorded';
  return { verdict, problems };
}

const EXIT = { matches: 0, 'does not match': 1, 'not recorded': 4 };

export function formatReport({ main, release, verdict, problems }) {
  return [
    `main: ${main.commit} (${Object.keys(main.migrations).length} migrations, ${Object.keys(main.functions).length} functions)`,
    release
      ? `Last recorded release: ${release.commit}`
      : 'Last recorded release: not recorded (function versions and fingerprints were NOT checked)',
    ...(problems.length > 0 ? ['', ...problems.map((p) => `  ${p}`)] : []),
    '',
    `Dev vs main: ${verdict.toUpperCase()}`,
    'Not checked: hand edits to the database, secrets and dashboard settings (see scripts/env-diff).',
  ].join('\n');
}

export async function report({
  argv = [],
  fetch = fetchDev,
  main = readMain,
  release = () => readRelease(path.join(REPO, RELEASE_FILE)),
} = {}) {
  if (argv.length > 0) return { code: 3, text: 'Usage: node scripts/dev-state/report.mjs (it takes no options)' };
  try {
    const onMain = main();
    const recorded = release();
    const result = compareDev(onMain, await fetch(), recorded);
    return { code: EXIT[result.verdict], text: formatReport({ main: onMain, release: recorded, ...result }) };
  } catch (err) {
    return { code: 2, text: redactConnectionStrings(`Dev vs main: COULD NOT CHECK (${err.message})`) };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  report({ argv: process.argv.slice(2) }).then(({ code, text }) => {
    console.log(text);
    process.exitCode = code;
  });
}
