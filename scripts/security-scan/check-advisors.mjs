// Spec 0091 (FR7, AC9, AC11): check Supabase's security scanner output
// against the accepted-warnings list.
//
// Usage:
//   npx supabase db advisors --linked --type security --level info -o json \
//     | node scripts/security-scan/check-advisors.mjs
//   node scripts/security-scan/check-advisors.mjs advisors.json
//   ... | node scripts/security-scan/check-advisors.mjs --db-url-mode
//   node scripts/security-scan/check-advisors.mjs --cli-stderr err.txt out.txt
//
// Options:
//   --db-url-mode      the scan was run with --db-url, which can't see Auth
//                      settings; accepted entries marked "linked_only" are
//                      not listed as "no longer seen" in this mode
//   --accepted <path>  use a different accepted list (default:
//                      supabase/security-advisor-accepted.json)
//   --cli-stderr <path> the scanner's stderr, saved to a file. Pass it only
//                      after the scanner exited 0 (CI checks that first).
//                      With it, empty output plus "No issues found" on
//                      stderr is a clean scan (the CLI prints nothing to
//                      stdout when there are no findings); empty output with
//                      any other stderr still fails.
//
// Rules:
//   INFO  is printed, never fails.
//   ERROR always fails, even if its cache_key is on the accepted list.
//   WARN  fails unless its cache_key is on the accepted list.
//   An accepted entry with no written reason fails the whole check.
//   Empty or invalid scanner output fails (never reported as clean), except
//   the CLI's own "nothing found" shape: exit 0, empty stdout and
//   "No issues found" on stderr (see cliAdvisorText()).
//   Accepted entries no longer seen are listed as a warning only, unless the
//   caller passes requireAccepted (the throwaway backend's scan, spec 0093):
//   then they fail, as proof the checks really ran. linked_only entries are
//   still exempt in dbUrlMode.
//
// Exit codes: 0 pass, 1 fail. Adding to the accepted list is PROTECTED work
// (0011 SDLC Governance).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ACCEPTED_PATH = path.resolve(HERE, '..', '..', 'supabase', 'security-advisor-accepted.json');

const LEVELS = new Set(['ERROR', 'WARN', 'INFO']);

// Hide database addresses before anything is printed. The Supabase CLI
// echoes the whole connection string (password included) on some failures,
// and GitHub only masks exact matches of a secret (a CI log leaked dev's
// password this way, 2026-12-03). Each non-empty `secrets` value is replaced
// literally first (as given, trimmed, each of its lines, and, for an
// address, its password both as written and URL-decoded), then any
// postgres:// or postgresql:// address.
export const HIDDEN_DB_URL = 'postgresql://[hidden]';

// The password in `scheme://user:password@host...`: after "://", before the
// last "@", after the first ":". Returns [] if there isn't one.
export function connectionPasswords(url) {
  const value = String(url ?? '').replace(/[\r\n]/g, '').trim();
  const m = /^[^:]*:\/\/(.*)@/s.exec(value);
  if (!m) return [];
  const colon = m[1].indexOf(':');
  if (colon === -1) return [];
  const pw = m[1].slice(colon + 1);
  if (pw === '') return [];
  const out = [pw];
  try {
    const decoded = decodeURIComponent(pw);
    if (decoded !== pw && decoded.trim() !== '') out.push(decoded);
  } catch {
    // not valid percent-encoding; the password as written is still hidden
  }
  return out;
}

function secretVariants(secret) {
  const value = String(secret ?? '');
  if (value.trim() === '') return [];
  const lines = value.split(/[\r\n]+/).flatMap((l) => [l, l.trim()]);
  const joined = value.replace(/[\r\n]/g, '').trim();
  return [value, value.trim(), joined, ...lines, ...connectionPasswords(value)].filter((v) => v.trim() !== '');
}

export function redactConnectionStrings(text, secrets = []) {
  let out = String(text ?? '');
  const values = [...new Set(secrets.flatMap(secretVariants))].sort((a, b) => b.length - a.length);
  for (const v of values) out = out.split(v).join('[hidden]');
  return out.replace(/postgres(?:ql)?:\/\/\S*/gi, HIDDEN_DB_URL);
}

// Values from the environment that must never be printed (with their
// passwords, see redactConnectionStrings).
function envSecrets() {
  return [process.env.DEV_SUPABASE_DB_URL, process.env.SUPABASE_DB_URL];
}

// Parse the scanner's JSON output. Returns { lints } or { error }.
export function parseAdvisorOutput(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { error: 'scanner output is empty (did the scan fail?)' };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { error: `scanner output is not valid JSON: ${err?.message ?? err}` };
  }
  if (!Array.isArray(data)) {
    return { error: 'scanner output is not a list of findings' };
  }
  for (const [i, lint] of data.entries()) {
    if (!lint || typeof lint !== 'object') {
      return { error: `finding ${i + 1} is not an object` };
    }
    if (!LEVELS.has(lint.level)) {
      return { error: `finding ${i + 1} has an unknown level: ${JSON.stringify(lint.level)}` };
    }
    if (typeof lint.cache_key !== 'string' || lint.cache_key === '') {
      return { error: `finding ${i + 1} has no cache_key` };
    }
  }
  return { lints: data };
}

// When `supabase db advisors -o json` finds nothing it prints 0 bytes to
// stdout and "No issues found" on stderr, exit 0. Turn one CLI run into the
// text to check: { text } or { error }. Only that exact shape becomes an
// empty findings list; a non-zero exit, or empty stdout with any other
// stderr, is an error (never clean).
export const NO_ISSUES_MARKER = 'No issues found';
export function cliAdvisorText({ exitCode, stdout, stderr }) {
  if (exitCode !== 0) {
    return { error: `scanner exited with code ${exitCode} (the scan failed)` };
  }
  const out = String(stdout ?? '');
  if (out.trim() !== '') return { text: out };
  if (String(stderr ?? '').includes(NO_ISSUES_MARKER)) return { text: '[]' };
  return { error: 'scanner output is empty (did the scan fail?)' };
}

// Parse and validate the accepted list. Returns { entries, errors }.
export function parseAccepted(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { entries: [], errors: [`accepted list is not valid JSON: ${err?.message ?? err}`] };
  }
  return validateAccepted(data);
}

export function validateAccepted(data) {
  if (!Array.isArray(data)) {
    return { entries: [], errors: ['accepted list must be a JSON array'] };
  }
  const errors = [];
  const seen = new Set();
  data.forEach((entry, i) => {
    const label = `accepted entry ${i + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${label} is not an object`);
      return;
    }
    if (typeof entry.cache_key !== 'string' || entry.cache_key.trim() === '') {
      errors.push(`${label} has no cache_key`);
    } else if (seen.has(entry.cache_key)) {
      errors.push(`${label} repeats cache_key ${entry.cache_key}`);
    } else {
      seen.add(entry.cache_key);
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      errors.push(`${label} (${entry.cache_key ?? 'no cache_key'}) has no written reason`);
    }
    if ('linked_only' in entry && typeof entry.linked_only !== 'boolean') {
      errors.push(`${label} (${entry.cache_key ?? 'no cache_key'}) has a linked_only that isn't true/false`);
    }
  });
  return { entries: data, errors };
}

// Pure check. Returns the findings sorted into buckets plus pass/fail.
export function checkAdvisors(lints, entries, { dbUrlMode = false, acceptedErrors = [], requireAccepted = false } = {}) {
  const accepted = new Map(entries.map((e) => [e.cache_key, e]));
  const errors = [];
  const unacceptedWarnings = [];
  const acceptedWarnings = [];
  const info = [];
  const seenKeys = new Set();
  for (const lint of lints) {
    seenKeys.add(lint.cache_key);
    if (lint.level === 'ERROR') errors.push(lint);
    else if (lint.level === 'WARN') {
      if (accepted.has(lint.cache_key)) acceptedWarnings.push(lint);
      else unacceptedWarnings.push(lint);
    } else info.push(lint);
  }
  const stale = entries.filter(
    (e) => typeof e?.cache_key === 'string' && !seenKeys.has(e.cache_key) && !(dbUrlMode && e.linked_only === true),
  );
  const missing = requireAccepted ? stale : [];
  const ok =
    errors.length === 0 && unacceptedWarnings.length === 0 && acceptedErrors.length === 0 && missing.length === 0;
  return { ok, errors, unacceptedWarnings, acceptedWarnings, info, stale: requireAccepted ? [] : stale, missing, acceptedErrors };
}

function describe(lint) {
  const title = lint.title ? ` (${lint.title})` : '';
  return `${lint.cache_key}${title}`;
}

export function formatResult(result) {
  const lines = [];
  for (const msg of result.acceptedErrors) lines.push(`FAIL accepted list: ${msg}`);
  for (const lint of result.errors) lines.push(`FAIL error: ${describe(lint)}`);
  for (const lint of result.unacceptedWarnings) lines.push(`FAIL warning not on the accepted list: ${describe(lint)}`);
  for (const lint of result.acceptedWarnings) lines.push(`ok   accepted warning: ${lint.cache_key}`);
  for (const lint of result.info) lines.push(`info ${describe(lint)}`);
  for (const e of result.missing) lines.push(`FAIL accepted entry not seen (did its check run?): ${e.cache_key}`);
  for (const e of result.stale) lines.push(`note accepted entry no longer seen (consider removing it): ${e.cache_key}`);
  lines.push(
    result.ok
      ? `Security scanner: PASS (${result.acceptedWarnings.length} accepted warnings, ${result.info.length} info)`
      : `Security scanner: FAIL (${result.errors.length} errors, ${result.unacceptedWarnings.length} unaccepted warnings, ${result.acceptedErrors.length} accepted-list problems${
          result.missing.length ? `, ${result.missing.length} accepted entries not seen` : ''
        })`,
  );
  return lines.join('\n');
}

// Full run from text inputs. Returns { code, report }.
// `cliStderr` (optional): the scanner's stderr from a run that exited 0;
// see cliAdvisorText().
export function runCheck({ advisorText, acceptedText, dbUrlMode = false, cliStderr = null, requireAccepted = false }) {
  const { entries, errors: acceptedErrors } = parseAccepted(acceptedText);
  let parsed;
  if (cliStderr === null) {
    parsed = parseAdvisorOutput(advisorText);
  } else {
    const cli = cliAdvisorText({ exitCode: 0, stdout: advisorText, stderr: cliStderr });
    parsed = cli.error ? { error: cli.error } : parseAdvisorOutput(cli.text);
  }
  if (parsed.error) {
    const extra = acceptedErrors.map((m) => `FAIL accepted list: ${m}`);
    return { code: 1, report: [...extra, `FAIL ${parsed.error}`, 'Security scanner: FAIL'].join('\n') };
  }
  const result = checkAdvisors(parsed.lints, entries, { dbUrlMode, acceptedErrors, requireAccepted });
  return { code: result.ok ? 0 : 1, report: formatResult(result) };
}

export function parseArgs(argv) {
  const opts = { dbUrlMode: false, acceptedPath: ACCEPTED_PATH, file: null, cliStderrPath: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db-url-mode') opts.dbUrlMode = true;
    else if (arg === '--accepted') {
      const next = argv[++i];
      if (!next) throw new Error('--accepted needs a path');
      opts.acceptedPath = next;
    } else if (arg === '--cli-stderr') {
      const next = argv[++i];
      if (!next) throw new Error('--cli-stderr needs a path');
      opts.cliStderrPath = next;
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (opts.file) throw new Error('only one input file may be given');
    else opts.file = arg;
  }
  return opts;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  (async () => {
    const opts = parseArgs(process.argv.slice(2));
    const acceptedText = fs.readFileSync(opts.acceptedPath, 'utf8');
    const advisorText = opts.file ? fs.readFileSync(opts.file, 'utf8') : await readStdin();
    const cliStderr = opts.cliStderrPath ? fs.readFileSync(opts.cliStderrPath, 'utf8') : null;
    return runCheck({ advisorText, acceptedText, dbUrlMode: opts.dbUrlMode, cliStderr });
  })().then(
    // The scanner's stderr is read but never printed; the redaction is a
    // backstop in case a message ever carries an address.
    ({ code, report }) => {
      console.log(redactConnectionStrings(report, envSecrets()));
      process.exitCode = code;
    },
    (err) => {
      console.log(redactConnectionStrings(`check-advisors: FAIL ${err?.message ?? err}`, envSecrets()));
      process.exitCode = 1;
    },
  );
}
