#!/usr/bin/env node
// Spec 0089: compare database structure and permissions across the three
// Supabase projects (dev, staging, prod), and check safety rules on each.
//
// Safety rules (checked on every project, fail even when all projects agree):
//   R1 no public/private function may be run by everyone or by anon
//   R2 postgres's starting permissions for new functions grant nothing to
//      everyone, anon or authenticated (and the database-wide row exists)
//   R3 every public table has its row lock (RLS) on
//   R4 the uploads bucket is private
//   R5 storage.objects has its row lock (RLS) on
//   R6 Supabase's security scanner (spec 0091): no ERROR, and no WARN that
//      isn't on supabase/security-advisor-accepted.json with a reason
//      (checked by scripts/security-scan/check-advisors.mjs, linked mode,
//      so "linked_only" entries apply). A scan that fails or returns
//      invalid output counts as "could not read" (exit 2), never all clear.
//      The one empty output that counts as clean is the CLI's own "nothing
//      found" shape: exit 0, empty stdout, "No issues found" on stderr.
//
// Usage:
//   node scripts/env-diff/env-diff.mjs                 # all three projects
//   node scripts/env-diff/env-diff.mjs --only dev,staging
//   node scripts/env-diff/env-diff.mjs --json <dir>    # also save raw snapshots
//
// Exit codes: 0 no differences and no broken rules
//             1 differences, broken rules, or an invalid expected-differences entry
//             2 a project could not be read, or returned an invalid snapshot
//               (never reported as "all clear")
//             3 bad command-line options (nothing was compared)
//
// Read-only. Each project is linked through its own throwaway folder
// (--workdir <temp>), so the repo's own supabase/.temp link never changes.
// The query result is treated as untrusted data: only its `rows` field is
// read, and nothing in it is ever executed. The scanner output is only
// parsed as JSON and checked.

import { exec, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ACCEPTED_PATH as SCANNER_ACCEPTED_PATH,
  checkAdvisors,
  cliAdvisorText,
  parseAccepted,
  parseAdvisorOutput,
  redactConnectionStrings,
} from '../security-scan/check-advisors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const INVENTORY_SQL_PATH = path.join(HERE, 'inventory.sql');
export const EXPECTED_DIFFERENCES_PATH = path.join(HERE, 'expected-differences.json');

export const PROJECTS = [
  { name: 'dev', ref: 'rebvizgpchpzjpoohjrd' },
  { name: 'staging', ref: 'vfhowemvqhwoqtwybzjs' },
  { name: 'prod', ref: 'upvtbwienebfxznnagsg' },
];

export const KIND_LABELS = {
  function: 'Functions (code and settings)',
  function_acl: 'Functions (who may run them)',
  table: 'Tables, views and sequences (type and row lock)',
  table_acl: 'Tables, views and sequences (permissions)',
  column: 'Columns',
  policy: 'Row-lock rules (policies)',
  trigger: 'Triggers',
  constraint: 'Constraints',
  index: 'Indexes',
  default_acl: 'Starting permissions for new objects',
  schema_acl: 'Schema permissions',
  cron_job: 'Scheduled jobs',
  bucket: 'Storage buckets',
  migration: 'Migration history',
};

const MISSING = '(missing)';
const SEP = '\u0000';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Strip carriage returns and surrounding whitespace from a value. */
export function normalizeDetail(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r/g, '').trim();
}

/** Sort comma-separated ACL entries so order never matters. */
export function normalizeAcl(value) {
  const v = normalizeDetail(value);
  if (v === '' || v === 'DEFAULT' || v === 'NONE') return v;
  return v.replace(/^\{|\}$/g, '').split(',').map((s) => s.trim()).filter(Boolean).sort().join(',');
}

const ACL_KINDS = new Set(['function_acl', 'table_acl', 'default_acl', 'schema_acl']);

/**
 * Turn raw query rows into a Map keyed by kind + item. Throws on any row
 * that isn't shaped like { kind, item, detail } with string kind/item, and
 * on two rows with the same kind + item (one would silently hide the other).
 */
export function normalizeRows(rows) {
  if (!Array.isArray(rows)) throw new Error('query result has no rows list');
  const map = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.kind !== 'string' || typeof row.item !== 'string') {
      throw new Error('query result has a row without kind/item');
    }
    const kind = normalizeDetail(row.kind);
    const item = normalizeDetail(row.item);
    const detail = ACL_KINDS.has(kind) ? normalizeAcl(row.detail) : normalizeDetail(row.detail);
    const key = kind + SEP + item;
    if (map.has(key)) throw new Error(`query result has a duplicate row: ${kind} ${item}`);
    map.set(key, { kind, item, detail });
  }
  return map;
}

/**
 * Compare snapshots. `snapshots` is an object { projectName: Map }.
 * Returns [{ kind, item, values: { projectName: detail | '(missing)' } }]
 * for every key whose detail isn't identical on every project.
 */
export function diffSnapshots(snapshots) {
  const names = Object.keys(snapshots);
  const keys = new Set();
  for (const name of names) for (const key of snapshots[name].keys()) keys.add(key);
  const diffs = [];
  for (const key of [...keys].sort()) {
    const values = {};
    let kind;
    let item;
    for (const name of names) {
      const entry = snapshots[name].get(key);
      values[name] = entry ? entry.detail : MISSING;
      if (entry) ({ kind, item } = entry);
    }
    const distinct = new Set(Object.values(values));
    if (distinct.size > 1) diffs.push({ kind, item, values });
  }
  return diffs;
}

/**
 * Parse and validate expected-differences.json text.
 * Returns { entries, errors }. Every entry needs a non-empty kind, item and reason.
 */
export function parseExpectedDifferences(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { entries: [], errors: [`expected-differences.json is not valid JSON (${err.message})`] };
  }
  return validateExpectedDifferences(data);
}

export function validateExpectedDifferences(data) {
  if (!Array.isArray(data)) {
    return { entries: [], errors: ['expected-differences.json must be a list ([...])'] };
  }
  const errors = [];
  const entries = [];
  data.forEach((entry, i) => {
    const label = `expected-differences.json entry ${i + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${label} is not an object`);
      return;
    }
    const missing = ['kind', 'item', 'reason'].filter(
      (f) => typeof entry[f] !== 'string' || entry[f].trim() === '',
    );
    if (missing.length) {
      errors.push(`${label} (${entry.kind ?? '?'} ${entry.item ?? '?'}) is missing: ${missing.join(', ')}`);
      return;
    }
    entries.push({ kind: entry.kind.trim(), item: entry.item.trim(), reason: entry.reason.trim() });
  });
  return { entries, errors };
}

/** Split diffs into shown and hidden (expected). Also lists entries that matched nothing. */
export function applyExpectedDifferences(diffs, entries) {
  const byKey = new Map(entries.map((e) => [e.kind + SEP + e.item, e]));
  const used = new Set();
  const shown = [];
  const hidden = [];
  for (const d of diffs) {
    const key = d.kind + SEP + d.item;
    if (byKey.has(key)) {
      hidden.push({ ...d, reason: byKey.get(key).reason });
      used.add(key);
    } else {
      shown.push(d);
    }
  }
  const unused = entries.filter((e) => !used.has(e.kind + SEP + e.item));
  return { shown, hidden, unused };
}

function aclEntries(detail) {
  if (!detail || detail === 'DEFAULT' || detail === 'NONE') return [];
  return detail.split(',').map((s) => s.trim()).filter(Boolean);
}

const isEveryoneEntry = (e) => e.startsWith('=');
const isRoleEntry = (role) => (e) => e.startsWith(role + '=');

/**
 * Safety rules for one project's snapshot (Map from normalizeRows).
 * Returns [{ rule, item, message }]; empty means every rule passes.
 */
export function checkSafetyRules(snapshot) {
  const broken = [];
  const all = [...snapshot.values()];

  // R1: no app function may be run by everyone or by logged-out visitors.
  for (const { item, detail } of all.filter((r) => r.kind === 'function_acl')) {
    if (!/^(public|private)\./.test(item)) continue;
    const entries = aclEntries(detail);
    if (detail === 'DEFAULT' || detail === '') {
      broken.push({ rule: 'R1', item, message: 'has no permissions set (DEFAULT), so everyone may run it' });
    } else if (entries.some(isEveryoneEntry)) {
      broken.push({ rule: 'R1', item, message: 'everyone may run it (=X)' });
    } else if (entries.some(isRoleEntry('anon'))) {
      broken.push({ rule: 'R1', item, message: 'logged-out visitors (anon) may run it' });
    }
  }

  // R2: new functions start locked: postgres's starting permissions for
  // functions (database-wide and in public) grant nothing to everyone,
  // anon or authenticated. With no database-wide row, PostgreSQL's built-in
  // default (everyone may run new functions) applies.
  const defaults = all.filter((r) => r.kind === 'default_acl');
  const wanted = ['postgres / ALL / functions', 'postgres / public / functions'];
  if (!defaults.some((r) => r.item === wanted[0])) {
    broken.push({
      rule: 'R2',
      item: wanted[0],
      message: 'no database-wide starting permissions row, so PostgreSQL lets everyone run new functions',
    });
  }
  for (const { item, detail } of defaults.filter((r) => wanted.includes(r.item))) {
    const entries = aclEntries(detail);
    const who = [];
    if (entries.some(isEveryoneEntry)) who.push('everyone (=X)');
    if (entries.some(isRoleEntry('anon'))) who.push('logged-out visitors (anon)');
    if (entries.some(isRoleEntry('authenticated'))) who.push('signed-in users (authenticated)');
    if (who.length) broken.push({ rule: 'R2', item, message: `new functions start runnable by ${who.join(', ')}` });
  }

  // R3: every public table has its row lock on.
  for (const { item, detail } of all.filter((r) => r.kind === 'table')) {
    if (!item.startsWith('public.')) continue;
    const relkind = /relkind=([^;]*)/.exec(detail)?.[1];
    if (relkind !== 'r' && relkind !== 'p') continue;
    if (!/(^|; )rls=true(;|$)/.test(detail)) {
      broken.push({ rule: 'R3', item, message: 'row lock (RLS) is off' });
    }
  }

  // R4: the uploads bucket is private.
  const bucket = snapshot.get('bucket' + SEP + 'uploads');
  if (!bucket) {
    broken.push({ rule: 'R4', item: 'uploads', message: 'bucket not found' });
  } else if (!/(^|; )public=false(;|$)/.test(bucket.detail)) {
    broken.push({ rule: 'R4', item: 'uploads', message: 'bucket is not private' });
  }

  // R5: storage.objects (every uploaded file) has its row lock on; with it
  // off, the storage rules don't apply at all.
  const objects = snapshot.get('table' + SEP + 'storage.objects');
  if (!objects) {
    broken.push({ rule: 'R5', item: 'storage.objects', message: 'table not found' });
  } else if (!/(^|; )rls=true(;|$)/.test(objects.detail)) {
    broken.push({ rule: 'R5', item: 'storage.objects', message: 'row lock (RLS) is off' });
  }

  return broken;
}

export const SCANNER_LIST_LABEL = 'supabase/security-advisor-accepted.json';

/**
 * R6: check one project's security scanner output against the accepted list.
 * `advisors` is { text } (the scanner's stdout) or { error } (the scan
 * couldn't run); `accepted` is parseAccepted()'s { entries, errors }.
 * Returns { unreadable: message } when the scan failed or its output isn't a
 * valid findings list (never treated as clean), otherwise
 * { broken: [{ rule, item, message }], result } where result is
 * checkAdvisors()'s buckets (linked mode, so linked_only entries apply).
 */
export function checkSecurityScanner(advisors, accepted) {
  if (!advisors || typeof advisors !== 'object') {
    return { unreadable: 'security scanner (R6) returned nothing' };
  }
  if (advisors.error !== undefined) {
    return { unreadable: `security scanner (R6) could not run: ${advisors.error}` };
  }
  const parsed = parseAdvisorOutput(advisors.text);
  if (parsed.error) return { unreadable: `security scanner (R6) ${parsed.error}` };
  const result = checkAdvisors(parsed.lints, accepted.entries, { dbUrlMode: false, acceptedErrors: accepted.errors });
  const title = (lint) => (lint.title ? ` (${lint.title})` : '');
  const broken = [
    ...result.acceptedErrors.map((msg) => ({ rule: 'R6', item: SCANNER_LIST_LABEL, message: msg })),
    ...result.errors.map((lint) => ({ rule: 'R6', item: lint.cache_key, message: `scanner error${title(lint)}` })),
    ...result.unacceptedWarnings.map((lint) => ({
      rule: 'R6',
      item: lint.cache_key,
      message: `scanner warning not on the accepted list${title(lint)}`,
    })),
  ];
  return { broken, result };
}

/** Latest migration version per project, and whether the histories differ. */
export function migrationStatus(snapshots) {
  const latest = {};
  const sets = {};
  for (const [name, map] of Object.entries(snapshots)) {
    const versions = [...map.values()].filter((r) => r.kind === 'migration').map((r) => r.item).sort();
    latest[name] = versions.length ? versions[versions.length - 1] : '(none)';
    sets[name] = versions.join(',');
  }
  const differ = new Set(Object.values(sets)).size > 1;
  return { latest, differ };
}

export function formatReport({ projectNames, failures, migrations, shown, hidden, unused, broken, expectedErrors, scanner = {} }) {
  const lines = [];
  for (const { name, error } of failures) {
    lines.push(`COULD NOT READ ${name}: ${error}`);
  }
  if (failures.length) lines.push('');

  if (migrations) {
    const latest = projectNames.filter((n) => n in migrations.latest).map((n) => `${n} ${migrations.latest[n]}`).join(', ');
    if (migrations.differ) {
      lines.push('== Projects are on different migrations ==');
      lines.push(`Latest migration: ${latest}`);
      lines.push('Differences below may just be migrations not yet pushed everywhere.');
    } else {
      lines.push(`All compared projects are on the same migrations (latest: ${latest}).`);
    }
    lines.push('');
  }

  const groups = new Map();
  for (const d of shown) {
    if (!groups.has(d.kind)) groups.set(d.kind, []);
    groups.get(d.kind).push(d);
  }
  for (const [kind, list] of groups) {
    lines.push(`== ${KIND_LABELS[kind] ?? kind} (${list.length}) ==`);
    for (const d of list) {
      lines.push(`  ${d.item}`);
      for (const [name, value] of Object.entries(d.values)) lines.push(`    ${name}: ${value}`);
    }
    lines.push('');
  }

  for (const [name, list] of Object.entries(broken)) {
    if (!list.length) continue;
    lines.push(`== Broken safety rules on ${name} (${list.length}) ==`);
    for (const b of list) lines.push(`  ${b.rule} ${b.item}: ${b.message}`);
    lines.push('');
  }

  const scanned = projectNames.filter((n) => n in scanner);
  if (scanned.length) {
    lines.push('== Security scanner (R6) ==');
    for (const name of scanned) {
      const s = scanner[name];
      if (s.unreadable) {
        lines.push(`  ${name}: COULD NOT READ (${s.unreadable})`);
        continue;
      }
      const r = s.result;
      lines.push(
        r.ok
          ? `  ${name}: PASS (${r.acceptedWarnings.length} accepted warning(s), ${r.info.length} info)`
          : `  ${name}: FAIL (${r.errors.length} error(s), ${r.unacceptedWarnings.length} unaccepted warning(s), ` +
              `${r.acceptedErrors.length} accepted-list problem(s); listed under broken safety rules)`,
      );
    }
    for (const name of scanned) {
      for (const e of scanner[name].result?.stale ?? []) {
        lines.push(`Note: accepted scanner warning no longer seen on ${name}: ${e.cache_key}`);
      }
    }
    lines.push('');
  }

  for (const e of expectedErrors) lines.push(`INVALID: ${e}`);
  if (expectedErrors.length) lines.push('');

  for (const u of unused) lines.push(`Note: expected difference no longer seen: ${u.kind} ${u.item}`);
  if (unused.length) lines.push('');

  lines.push(summarize({ projectNames, failures, shown, hidden, broken, expectedErrors }));
  return lines.join('\n');
}

export function summarize({ projectNames, failures, shown, hidden, broken, expectedErrors }) {
  const brokenCount = Object.values(broken).reduce((n, l) => n + l.length, 0);
  const read = projectNames.filter((n) => !failures.some((f) => f.name === n));
  let line =
    `Summary: compared ${read.join(', ') || 'nothing'}; ` +
    `${shown.length} difference(s), ${hidden.length} expected (hidden), ${brokenCount} broken safety rule(s)`;
  if (expectedErrors.length) line += `, ${expectedErrors.length} invalid expected-differences entr${expectedErrors.length === 1 ? 'y' : 'ies'}`;
  if (failures.length) line += `. INCOMPLETE: could not read ${failures.map((f) => f.name).join(', ')}`;
  return line + '.';
}

export function exitCodeFor({ failures, shown, broken, expectedErrors }) {
  if (failures.length) return 2;
  const brokenCount = Object.values(broken).reduce((n, l) => n + l.length, 0);
  if (shown.length || brokenCount || expectedErrors.length) return 1;
  return 0;
}

export function parseArgs(argv) {
  const opts = { only: null, jsonDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--only') {
      opts.only = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith('--only=')) {
      opts.only = a.slice(7).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--json') {
      opts.jsonDir = argv[++i] ?? null;
      if (!opts.jsonDir) throw new Error('--json needs a folder');
    } else if (a.startsWith('--json=')) {
      opts.jsonDir = a.slice(7);
    } else {
      throw new Error(`unknown option: ${a}`);
    }
  }
  if (opts.only) {
    const known = PROJECTS.map((p) => p.name);
    const bad = opts.only.filter((n) => !known.includes(n));
    if (bad.length) throw new Error(`unknown project(s): ${bad.join(', ')} (use ${known.join(', ')})`);
    if (!opts.only.length) throw new Error('--only needs at least one project');
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Real fetcher (Supabase CLI)
// ---------------------------------------------------------------------------

/** The CLI calls for one project. Every call passes --workdir <tmp>. */
export function cliCalls(ref, workdir, sqlPath) {
  return [
    ['link', '--project-ref', ref, '--workdir', workdir],
    ['db', 'query', '--linked', '-o', 'json', '-f', sqlPath, '--workdir', workdir],
    ['db', 'advisors', '--linked', '--type', 'security', '--level', 'info', '-o', 'json', '--workdir', workdir],
  ];
}

/**
 * Pull the rows out of `supabase db query -o json` output. The output wraps
 * the rows as untrusted data; only the `rows` field is read.
 */
export function extractRows(stdout) {
  const text = String(stdout);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('no JSON in query output');
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error('query output is not valid JSON');
  }
  if (!parsed || !Array.isArray(parsed.rows)) throw new Error('query output has no rows list');
  return parsed.rows;
}

function quoteForShell(arg) {
  return /^[A-Za-z0-9_\-./:\\=,]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

const FAILURE_TAIL_LINES = 10;

/**
 * Last few non-empty lines of the CLI's stderr, or stdout if stderr is empty,
 * with any database address hidden (the CLI can echo a whole connection
 * string, password included; spec 0091 incident 2026-12-03).
 */
export function failureTail(err, stdout, stderr) {
  const source = [stderr, stdout, err?.message].map((s) => String(s ?? '').trim()).find((s) => s !== '') ?? '';
  return redactConnectionStrings(tailLines(source));
}

function tailLines(source) {
  return source.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-FAILURE_TAIL_LINES).join(' | ');
}

function defaultSpawn(args, options, done) {
  if (process.platform === 'win32') {
    // On Windows the CLI is usually an npm .cmd shim, which needs a shell.
    exec(['supabase', ...args.map(quoteForShell)].join(' '), options, done);
  } else {
    execFile('supabase', args, options, done);
  }
}

/**
 * Run `supabase <args>`; resolves stdout (or { stdout, stderr } with
 * `withStderr`), rejects with a message ending in the tail of the CLI's
 * output when it exits non-zero. `spawn(args, options, done)` is replaceable
 * for tests.
 */
export function runSupabase(args, { spawn = defaultSpawn, withStderr = false } = {}) {
  const options = { maxBuffer: 64 * 1024 * 1024, windowsHide: true };
  return new Promise((resolve, reject) => {
    spawn(args, options, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`supabase ${args.slice(0, 2).join(' ')} failed: ${failureTail(err, stdout, stderr)}`));
      } else {
        resolve(withStderr ? { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') } : String(stdout));
      }
    });
  });
}

/**
 * Fetch one project's inventory rows and security scanner output through a
 * throwaway link folder. Returns { inventory: rows, advisors } where
 * advisors is { text } or, if the scan itself failed, { error } (the
 * inventory is still compared; R6 counts as "could not read"). The scan is
 * run with `withStderr` so cliAdvisorText() can tell the CLI's "No issues
 * found" (exit 0, empty stdout) from a scan that printed nothing.
 */
export async function cliFetcher(project, { run = runSupabase, sqlPath = INVENTORY_SQL_PATH } = {}) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-diff-'));
  try {
    fs.mkdirSync(path.join(workdir, 'supabase'));
    fs.writeFileSync(path.join(workdir, 'supabase', 'config.toml'), '');
    const [linkArgs, queryArgs, advisorArgs] = cliCalls(project.ref, workdir, path.resolve(sqlPath));
    await run(linkArgs);
    const inventory = extractRows(await run(queryArgs));
    let advisors;
    try {
      const scan = await run(advisorArgs, { withStderr: true });
      if (!scan || typeof scan !== 'object') throw new Error('security scan returned no output');
      // run() rejects on a non-zero exit, so reaching here means exit 0.
      advisors = cliAdvisorText({ exitCode: 0, stdout: scan.stdout, stderr: scan.stderr });
    } catch (err) {
      advisors = { error: err?.message ?? String(err) };
    }
    return { inventory, advisors };
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * Run the comparison. `fetcher(project)` resolves to
 * { inventory: rows, advisors: { text } | { error } } (a bare rows list is
 * accepted too, but then R6 has no scan and counts as "could not read").
 * Returns { code, report }.
 */
export async function run({
  argv = [],
  fetcher = cliFetcher,
  expectedText = null,
  acceptedText = null,
  writeJson = (dir, name, rows) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(rows, null, 2));
  },
} = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    return { code: 3, report: `env-diff: ${err.message}` };
  }
  const projects = opts.only ? PROJECTS.filter((p) => opts.only.includes(p.name)) : PROJECTS;
  const projectNames = projects.map((p) => p.name);

  const text = expectedText ?? fs.readFileSync(EXPECTED_DIFFERENCES_PATH, 'utf8');
  const { entries, errors: expectedErrors } = parseExpectedDifferences(text);

  let accepted;
  try {
    accepted = parseAccepted(acceptedText ?? fs.readFileSync(SCANNER_ACCEPTED_PATH, 'utf8'));
  } catch (err) {
    accepted = { entries: [], errors: [`could not read the accepted list (${err?.message ?? err})`] };
  }

  const snapshots = {};
  const advisorsByName = {};
  const failures = [];
  for (const project of projects) {
    try {
      const fetched = await fetcher(project);
      const isBundle = fetched && typeof fetched === 'object' && !Array.isArray(fetched) && 'inventory' in fetched;
      const rows = isBundle ? fetched.inventory : fetched;
      const map = normalizeRows(rows);
      if (![...map.values()].some((r) => r.kind === 'migration')) {
        throw new Error('query returned no migration history; treating the project as unreadable');
      }
      if (opts.jsonDir) writeJson(opts.jsonDir, project.name, rows);
      snapshots[project.name] = map;
      advisorsByName[project.name] = isBundle ? fetched.advisors : undefined;
    } catch (err) {
      failures.push({ name: project.name, error: err?.message ?? String(err) });
    }
  }

  const diffs = diffSnapshots(snapshots);
  const { shown, hidden, unused } = applyExpectedDifferences(diffs, entries);
  const broken = {};
  const scanner = {};
  for (const [name, map] of Object.entries(snapshots)) {
    broken[name] = checkSafetyRules(map);
    const r6 = checkSecurityScanner(advisorsByName[name], accepted);
    scanner[name] = r6;
    if (r6.unreadable) {
      failures.push({ name: `${name} (R6 security scanner)`, error: r6.unreadable });
    } else {
      broken[name].push(...r6.broken);
    }
  }
  const migrations = Object.keys(snapshots).length ? migrationStatus(snapshots) : null;

  const report = formatReport({ projectNames, failures, migrations, shown, hidden, unused, broken, expectedErrors, scanner });
  return { code: exitCodeFor({ failures, shown, broken, expectedErrors }), report };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  run({ argv: process.argv.slice(2) }).then(
    ({ code, report }) => {
      console.log(redactConnectionStrings(report));
      process.exitCode = code;
    },
    (err) => {
      console.log(redactConnectionStrings(`env-diff: unexpected failure: ${err?.message ?? err}`));
      process.exitCode = 2;
    },
  );
}
