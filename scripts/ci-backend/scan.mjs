#!/usr/bin/env node
// Runs Supabase's security scanner against the throwaway backend (spec 0093,
// FR4), covering what the hosted (--linked) scan covers for the database.
//
//   node scripts/ci-backend/scan.mjs
//
// `supabase db advisors --db-url` alone is not enough, in two ways:
//   1. Its checks of what the API exposes only look at the schemas named in
//      the `pgrst.db_schemas` setting. A direct database connection has none,
//      so they silently match nothing. It's set here for the scan.
//   2. CLI 2.109.1 doesn't contain lints 0025-0032 at all (among them
//      "signed-in users can execute SECURITY DEFINER function"). They're run
//      here from scripts/security-scan/splinter/.
//
// A scan that quietly checks nothing must fail, so:
//   - a deliberate warning (the canary) is created for the CLI's scan and
//     must be reported, and
//   - every accepted warning the database can show must be seen.
//
// Auth settings (accepted entries marked linked_only) can't be seen from a
// database connection at all.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCEPTED_PATH,
  cliAdvisorText,
  parseAdvisorOutput,
  redactConnectionStrings,
  runCheck,
} from '../security-scan/check-advisors.mjs';

const CLI = 'supabase@2.109.1';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SPLINTER_DIR = path.resolve(SCRIPT_DIR, '../security-scan/splinter');
// The local stack's fixed, public default addresses. Never a hosted project.
const DB_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
// Setting a custom parameter for the whole database needs the superuser.
const ADMIN_URL = 'postgresql://supabase_admin:postgres@127.0.0.1:54322/postgres';
// The API's schemas, as on the hosted projects (the CLI's default too).
export const API_SCHEMAS = 'public, graphql_public';

export const CANARY = 'ci_scan_canary';
export const CANARY_KEY = `materialized_view_in_api_public_${CANARY}`;

// The query inside one vendored `create view lint."..." as <query>;` file.
export function viewBody(text) {
  const match = /^\s*create view lint\."[0-9a-z_]+" as\s([\s\S]*);\s*$/.exec(text);
  if (!match) throw new Error('A vendored lint is not in the expected "create view" form.');
  return match[1];
}

// A psql script printing the lint's findings as one JSON array. Lint 0025
// reads the public buckets from a setting that the hosted scanner fills in.
export function lintScript(body) {
  return [
    "set search_path = '';",
    `select pg_catalog.set_config('splinter.public_buckets', (
       select coalesce(json_agg(json_build_object('bucket_id', id, 'bucket_name', name)), '[]')::text
       from storage.buckets where public), false) \\g /dev/null`,
    `select coalesce(json_agg(lint_row), '[]'::json) from (\n${body}\n) as lint_row;`,
    '',
  ].join('\n');
}

export function splinterFiles(dir = SPLINTER_DIR) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
}

// Combines the CLI's findings with the vendored lints' and judges them.
// Returns { code, report }.
export function judge({ cliExitCode, cliStdout, cliStderr, extraLints, acceptedText }) {
  const fail = (message) => ({ code: 1, report: `FAIL ${message}\nSecurity scanner: FAIL` });
  const cli = cliAdvisorText({ exitCode: cliExitCode, stdout: cliStdout, stderr: cliStderr });
  if (cli.error) return fail(cli.error);
  const parsed = parseAdvisorOutput(cli.text);
  if (parsed.error) return fail(parsed.error);
  if (!parsed.lints.some((l) => l.cache_key === CANARY_KEY)) {
    return fail(`the scanner did not report the deliberate warning ${CANARY_KEY}, so its checks of what the API exposes did not run`);
  }
  const merged = new Map();
  for (const lint of [...parsed.lints, ...extraLints]) {
    if (!String(lint?.cache_key).includes(CANARY)) merged.set(lint?.cache_key, lint);
  }
  return runCheck({
    advisorText: JSON.stringify([...merged.values()]),
    acceptedText,
    dbUrlMode: true,
    requireAccepted: true,
  });
}

function run(command, args, input) {
  return spawnSync(command, args, {
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, DO_NOT_TRACK: '1' },
  });
}

// The database holds no accounts or pets, so psql's errors are safe to show.
function psql(url, script) {
  const result = run('psql', [url, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-f', '-'], script);
  if (result.status !== 0) throw new Error(`A scan statement failed:\n${result.stderr || result.error?.message}`);
  return result.stdout;
}

function main() {
  let cli;
  let extraLints;
  psql(ADMIN_URL, `alter database postgres set "pgrst.db_schemas" = '${API_SCHEMAS}';`);
  try {
    psql(
      DB_URL,
      `create materialized view public.${CANARY} as select 1 as n;
       grant select on public.${CANARY} to anon, authenticated;`,
    );
    try {
      cli = run('npx', [
        '--yes', CLI, 'db', 'advisors', '--db-url', `${DB_URL}?sslmode=disable`,
        '--type', 'security', '--level', 'info', '-o', 'json',
      ]);
    } finally {
      psql(DB_URL, `drop materialized view public.${CANARY};`);
    }
    extraLints = splinterFiles().flatMap((file) => {
      const body = viewBody(fs.readFileSync(path.join(SPLINTER_DIR, file), 'utf8'));
      const found = JSON.parse(psql(DB_URL, lintScript(body)).trim());
      console.log(`Ran ${file}: ${found.length} finding(s)`);
      return found;
    });
  } finally {
    psql(ADMIN_URL, 'alter database postgres reset "pgrst.db_schemas";');
  }

  if (cli.status !== 0) process.stderr.write(redactConnectionStrings(cli.stderr));
  const { code, report } = judge({
    cliExitCode: cli.status,
    cliStdout: cli.stdout,
    cliStderr: cli.stderr,
    extraLints,
    acceptedText: fs.readFileSync(ACCEPTED_PATH, 'utf8'),
  });
  console.log(report);
  process.exitCode = code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}
