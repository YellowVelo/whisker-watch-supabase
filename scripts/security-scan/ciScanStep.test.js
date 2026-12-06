// Spec 0091 incident (2026-12-03): the CI "Security scanner (spec 0091)" step
// printed the Supabase CLI's stderr raw, and the CLI's "failed to parse
// connection string" error carried the dev database address, password
// included, into a public log. This runs that step's real script under bash
// with a stand-in `npx` and checks the password never reaches the output.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

// The step's raw YAML text. Ends at the next step or job.
function scannerStepText() {
  const start = yml.indexOf('- name: Security scanner (spec 0091)');
  if (start === -1) throw new Error('scanner step not found in ci.yml');
  const rest = yml.slice(start);
  const end = rest.search(/\n {6}- |\n {2}[A-Za-z0-9_-]+:/);
  return end === -1 ? rest : rest.slice(0, end);
}

// The step's `run: |` body, de-indented.
function scannerScript() {
  const lines = scannerStepText().split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l));
  const body = lines.slice(at + 1);
  const indent = body.find((l) => l.trim())?.match(/^\s*/)?.[0].length ?? 0;
  return body.map((l) => l.slice(indent)).join('\n');
}

const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
const DB_URL = 'postgresql://postgres.abc:SECRETPW@host:5432/postgres';

// A stand-in for `npx --yes supabase@... db advisors ...`: writes the
// given text to stderr and exits with the given code. Shell functions win
// over PATH, so the real CLI is never run.
const FAILING_NPX = `npx() { printf '%s\n' "$FAKE_STDERR" >&2; return "$FAKE_EXIT"; }\n`;

function runStep({ dbUrl = DB_URL, fakeStderr = '', fakeExit = 0, fake = FAILING_NPX, env = {} }) {
  return spawnSync('bash', ['-e', '-c', fake + scannerScript()], {
    cwd: ROOT,
    env: { ...process.env, DEV_SUPABASE_DB_URL: dbUrl, FAKE_STDERR: fakeStderr, FAKE_EXIT: String(fakeExit), ...env },
    encoding: 'utf8',
  });
}

// The set of values GitHub would actually register as masks: every
// `::add-mask::` line's data, un-escaped the way the runner does it
// (%0D -> CR and %0A -> LF first, then %25 -> %).
function masks(run) {
  return new Set(
    run.stdout
      .split(/\r?\n/)
      .filter((l) => l.startsWith('::add-mask::'))
      .map((l) =>
        l
          .slice('::add-mask::'.length)
          .replaceAll('%0D', '\r')
          .replaceAll('%0A', '\n')
          .replaceAll('%25', '%'),
      ),
  );
}

// Spec 0092 (FR10, PA-56): each bash run here can take ~4s on a busy machine,
// close to vitest's 5s default, which made the unit suite fail now and then.
describe('CI security scanner step never prints the database address', { timeout: 20_000 }, () => {
  it('the step no longer prints the CLI stderr raw', () => {
    const script = scannerScript();
    expect(script).not.toMatch(/cat "\$scan_err"/);
    expect(script).toMatch(/redact_db_url <"\$scan_err" >&2/);
    expect(script).toMatch(/::add-mask::\$escaped/);
    // Never echo a whole (possibly multi-line) value as a mask.
    expect(script).not.toMatch(/::add-mask::\$(secret_value|db_url|db_pw)/);
    expect(script).not.toMatch(/set -x/);
  });

  it.skipIf(!hasBash)('a CLI that echoes the connection string and fails: the password never appears', () => {
    const run = runStep({ fakeStderr: `failed to parse connection string: ${DB_URL}`, fakeExit: 1 });
    const output = run.stdout + run.stderr;
    expect(run.status).toBe(1);
    expect(output).toContain('failed to parse connection string: [hidden]');
    expect(output).toContain('The security scanner exited with code 1');
    // Only the ::add-mask:: commands may carry the value (GitHub swallows
    // them; they are never shown in the log).
    const shown = output.split(/\r?\n/).filter((l) => !l.startsWith('::add-mask::')).join('\n');
    expect(shown).not.toContain('SECRETPW');
  });

  it.skipIf(!hasBash)('an address that differs from the secret (e.g. reworded by the CLI) is hidden too', () => {
    const run = runStep({
      dbUrl: 'postgresql://postgres.abc:OTHERPW@host:6543/postgres',
      fakeStderr: 'failed to parse connection string: postgres://postgres.abc:SECRETPW@host:5432/postgres?sslmode=require',
      fakeExit: 1,
    });
    const output = run.stdout + run.stderr;
    expect(run.status).toBe(1);
    expect(output).toContain('failed to parse connection string: postgresql://[hidden]');
    expect(output).not.toContain('SECRETPW');
  });

  it.skipIf(!hasBash)('the password is hidden even outside an address, and with stray whitespace in the secret', () => {
    const run = runStep({ dbUrl: `  ${DB_URL}\n`, fakeStderr: 'auth failed for password SECRETPW', fakeExit: 1 });
    const output = run.stdout + run.stderr;
    expect(run.status).toBe(1);
    expect(output).toContain('auth failed for password [hidden]');
    // The trimmed value and the password itself are masked as well.
    expect(masks(run)).toContain(DB_URL);
    expect(masks(run)).toContain('SECRETPW');
    const shown = output.split(/\r?\n/).filter((l) => !l.startsWith('::add-mask::')).join('\n');
    expect(shown).not.toContain('SECRETPW');
  });

  // Every line that GitHub will actually show (anything but ::add-mask::).
  const shownLines = (run) => (run.stdout + run.stderr).split(/\r?\n/).filter((l) => !l.startsWith('::add-mask::'));
  const ADDRESS_PARTS = ['SECRETPW', 'postgres.abc', 'host:5432', 'st:5432'];

  it.skipIf(!hasBash)('a secret with a leading newline: neither the password nor the address is shown', () => {
    const dbUrl = `\n${DB_URL}`;
    const run = runStep({ dbUrl, fakeStderr: `failed to parse connection string: ${dbUrl}`, fakeExit: 1 });
    expect(run.status).toBe(1);
    expect(masks(run)).toContain(DB_URL);
    expect(run.stdout).not.toMatch(/^::add-mask::$/m);
    for (const line of shownLines(run)) {
      for (const part of ADDRESS_PARTS) expect(line).not.toContain(part);
    }
  });

  it.skipIf(!hasBash)('a secret with a newline inside it is refused, and none of it is shown', () => {
    for (const dbUrl of ['postgresql://postgres.abc:SECRETPW@ho\nst:5432/postgres', 'postgresql://postgres.abc:SECRETPW@ho\r\nst:5432/postgres']) {
      const run = runStep({ dbUrl, fakeStderr: `failed to parse connection string: ${dbUrl}`, fakeExit: 1 });
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('has a line break inside it');
      // The scan never ran, so the stand-in CLI's echo is absent.
      expect(run.stderr).not.toContain('failed to parse connection string');
      expect(masks(run)).toContain('postgresql://postgres.abc:SECRETPW@ho');
      expect(masks(run)).toContain('st:5432/postgres');
      for (const line of shownLines(run)) {
        for (const part of ADDRESS_PARTS) expect(line).not.toContain(part);
      }
    }
  });

  it.skipIf(!hasBash)('a URL-encoded password is masked and hidden in decoded form too', () => {
    const run = runStep({
      dbUrl: 'postgresql://postgres.abc:SEC%40RET%2FPW@host:5432/postgres',
      fakeStderr: 'auth failed for password SEC@RET/PW and SEC%40RET%2FPW',
      fakeExit: 1,
    });
    expect(run.status).toBe(1);
    // Registered as the exact raw and decoded values, not the runner's
    // un-escaped reading of them.
    expect(masks(run)).toContain('SEC%40RET%2FPW');
    expect(masks(run)).toContain('SEC@RET/PW');
    expect(run.stdout).toContain('::add-mask::SEC%2540RET%252FPW');
    const shown = shownLines(run).join('\n');
    expect(shown).toContain('auth failed for password [hidden] and [hidden]');
    expect(shown).not.toContain('SEC@RET/PW');
    expect(shown).not.toContain('SEC%40RET%2FPW');
  });

  it('the step script ends at the scanner step, not in the next job', () => {
    const step = scannerStepText();
    expect(step).toMatch(/check-advisors\.mjs --db-url-mode[^\n]*\s*$/);
    expect(step).not.toMatch(/\n {2}e2e:/);
    expect(step).not.toMatch(/runs-on:/);
  });

  it.skipIf(!hasBash)('a well-formed secret with stray whitespace: the scan runs on the trimmed address and passes', () => {
    // Stand-in CLI that succeeds: records the --db-url it was given and
    // prints a clean advisor list (the dev sample) as JSON on stdout.
    const argsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scan-step-')), 'db-url.txt');
    const fake = [
      'npx() {',
      '  while [ "$#" -gt 0 ]; do',
      `    if [ "$1" = "--db-url" ]; then printf '%s' "$2" >"$FAKE_ARGS_FILE"; fi`,
      '    shift',
      '  done',
      '  cat "$FAKE_SAMPLE"',
      '}',
      '',
    ].join('\n');
    const run = runStep({
      dbUrl: `${DB_URL} \n`,
      fake,
      env: {
        FAKE_ARGS_FILE: argsFile,
        FAKE_SAMPLE: path.join(ROOT, 'scripts', 'security-scan', 'samples', 'dev-linked.json'),
      },
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('Security scanner: PASS');
    const received = fs.readFileSync(argsFile, 'utf8');
    expect(received).toBe(DB_URL);
    expect(received).not.toMatch(/\s/);
    for (const line of shownLines(run)) expect(line).not.toContain('SECRETPW');
  });

  // Stand-in CLI that succeeds: records the --db-url it was given and prints
  // the dev sample.
  const RECORDING_NPX = [
    'npx() {',
    '  while [ "$#" -gt 0 ]; do',
    `    if [ "$1" = "--db-url" ]; then printf '%s' "$2" >"$FAKE_ARGS_FILE"; fi`,
    '    shift',
    '  done',
    '  cat "$FAKE_SAMPLE"',
    '}',
    '',
  ].join('\n');

  it.skipIf(!hasBash)('a raw password with symbols: the CLI gets it percent-encoded, and nothing of it is shown', () => {
    const rawPw = 'p@ss:w/rd#?%!';
    const encodedPw = 'p%40ss%3Aw%2Frd%23%3F%25!';
    const rawUrl = `postgresql://postgres.abc:${rawPw}@host:5432/postgres`;
    const encodedUrl = `postgresql://postgres.abc:${encodedPw}@host:5432/postgres`;
    const argsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scan-step-')), 'db-url.txt');
    const run = runStep({
      dbUrl: rawUrl,
      fake: RECORDING_NPX,
      env: {
        FAKE_ARGS_FILE: argsFile,
        FAKE_SAMPLE: path.join(ROOT, 'scripts', 'security-scan', 'samples', 'dev-linked.json'),
      },
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('Security scanner: PASS');
    expect(fs.readFileSync(argsFile, 'utf8')).toBe(encodedUrl);
    // Masked (GitHub hides these lines and every later match).
    // What GitHub registers (after its un-escaping) is the exact values.
    const registered = masks(run);
    for (const v of [rawUrl, encodedUrl, encodedPw, rawPw]) expect(registered).toContain(v);
    for (const line of shownLines(run)) {
      for (const part of [rawPw, encodedPw, rawUrl, encodedUrl, 'p@ss', 'p%40ss']) expect(line).not.toContain(part);
    }
  });

  const SAMPLE_ENV = (argsFile) => ({
    FAKE_ARGS_FILE: argsFile,
    FAKE_SAMPLE: path.join(ROOT, 'scripts', 'security-scan', 'samples', 'dev-linked.json'),
  });
  const newArgsFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scan-step-')), 'db-url.txt');

  it.skipIf(!hasBash)('a raw password containing literal "%25" text: every mask GitHub registers is the exact value', () => {
    const rawPw = 'abc%25def!';
    const encodedPw = 'abc%2525def!';
    const decodedPw = 'abc%def!';
    const rawUrl = `postgresql://postgres.abc:${rawPw}@host:5432/postgres`;
    const encodedUrl = `postgresql://postgres.abc:${encodedPw}@host:5432/postgres`;
    const argsFile = newArgsFile();
    const run = runStep({ dbUrl: ` ${rawUrl}\n`, fake: RECORDING_NPX, env: SAMPLE_ENV(argsFile) });
    expect(run.status).toBe(0);
    expect(fs.readFileSync(argsFile, 'utf8')).toBe(encodedUrl);
    const registered = masks(run);
    for (const v of [rawPw, encodedPw, decodedPw, rawUrl, encodedUrl]) expect(registered).toContain(v);
    // The runner would have read an unescaped "abc%25def!" as "abc%def!"
    // only; the escaped line keeps the raw value intact.
    expect(run.stdout).toContain('::add-mask::abc%2525def!');
    for (const line of shownLines(run)) {
      for (const part of [rawPw, encodedPw, decodedPw]) expect(line).not.toContain(part);
    }
  });

  it.skipIf(!hasBash)('a raw password containing literal "%0A" text: masked as written, not as a line break', () => {
    const rawPw = 'abcdef%0Aghijkl';
    const encodedPw = 'abcdef%250Aghijkl';
    const rawUrl = `postgresql://postgres.abc:${rawPw}@host:5432/postgres`;
    const encodedUrl = `postgresql://postgres.abc:${encodedPw}@host:5432/postgres`;
    const argsFile = newArgsFile();
    const run = runStep({ dbUrl: rawUrl, fake: RECORDING_NPX, env: SAMPLE_ENV(argsFile) });
    expect(run.status).toBe(0);
    expect(fs.readFileSync(argsFile, 'utf8')).toBe(encodedUrl);
    const registered = masks(run);
    for (const v of [rawPw, encodedPw, rawUrl, encodedUrl]) expect(registered).toContain(v);
    // No registered mask contains a real line break.
    for (const v of registered) expect(v).not.toMatch(/[\r\n]/);
    // The decoded form has a line break in it, so it's masked one line at a time.
    expect(registered).toContain('abcdef');
    expect(registered).toContain('ghijkl');
    for (const line of shownLines(run)) {
      for (const part of [rawPw, encodedPw]) expect(line).not.toContain(part);
    }
  });

  it.skipIf(!hasBash)('a decoded password shorter than 6 characters is not masked or redacted', () => {
    const run = runStep({
      dbUrl: 'postgresql://postgres.abc:xy%41@host:5432/postgres',
      fakeStderr: 'note: xyA is a common word; xy%41 is the password',
      fakeExit: 1,
    });
    expect(run.status).toBe(1);
    expect(masks(run)).toContain('xy%41');
    expect(masks(run)).not.toContain('xyA');
    const shown = shownLines(run).join('\n');
    expect(shown).toContain('note: xyA is a common word; [hidden] is the password');
  });

  it.skipIf(!hasBash)('temp files holding the address fields and CLI output are removed on success, failure and interruption', () => {
    const fakes = {
      success: [RECORDING_NPX, 0],
      failure: [FAILING_NPX, 1],
      // Records how many temp files exist mid-scan (proves they were made
      // in TMPDIR), then kills the step's shell.
      interrupted: ['npx() { ls -A "$TMPDIR" | wc -l >"$FAKE_ARGS_FILE"; kill -TERM $$; sleep 5; }\n', null],
    };
    for (const [name, [fake, expectedStatus]] of Object.entries(fakes)) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-tmp-'));
      const argsFile = newArgsFile();
      const run = runStep({
        fake,
        fakeStderr: 'boom',
        fakeExit: 1,
        env: { ...SAMPLE_ENV(argsFile), TMPDIR: tmp },
      });
      if (expectedStatus !== null) expect(run.status, name).toBe(expectedStatus);
      else expect(run.status, name).not.toBe(0);
      if (name === 'interrupted') expect(Number(fs.readFileSync(argsFile, 'utf8').trim()), name).toBe(2); // scan_out and scan_err (the URL-fields file is already gone)
      expect(fs.readdirSync(tmp), name).toEqual([]);
    }
  });

  it.skipIf(!hasBash)('the CLI echoing the encoded address on failure: it is hidden', () => {
    const encodedUrl = 'postgresql://postgres.abc:p%40ss%3Aw%2Frd%23%3F%25!@host:5432/postgres';
    const run = runStep({
      dbUrl: 'postgresql://postgres.abc:p@ss:w/rd#?%!@host:5432/postgres',
      fakeStderr: `connect failed: ${encodedUrl} password p%40ss%3Aw%2Frd%23%3F%25!`,
      fakeExit: 1,
    });
    expect(run.status).toBe(1);
    const shown = shownLines(run).join('\n');
    expect(shown).toContain('connect failed: [hidden] password [hidden]');
    expect(shown).not.toContain('p%40ss');
    expect(shown).not.toContain('p@ss');
  });

  it.skipIf(!hasBash)('a secret without the expected shape fails plainly and shows nothing of it', () => {
    for (const dbUrl of ['postgresql://postgres.abc@host:5432/postgres', 'SECRETPW-just-a-password', 'postgresql://postgres.abc:SECRETPW']) {
      const run = runStep({ dbUrl, fakeStderr: `failed to parse connection string: ${dbUrl}`, fakeExit: 1 });
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("The DEV_SUPABASE_DB_URL secret doesn't look like postgresql://USER:PASSWORD@HOST:PORT/DATABASE");
      // The scan never ran.
      expect(run.stderr).not.toContain('failed to parse connection string');
      for (const line of shownLines(run)) {
        expect(line).not.toContain('SECRETPW');
        expect(line).not.toContain('postgres.abc');
      }
    }
  });

  it.skipIf(!hasBash)('a missing secret still fails the step with the plain message', () => {
    const run = runStep({ dbUrl: '   ', fakeStderr: '', fakeExit: 0 });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('The DEV_SUPABASE_DB_URL secret is not set');
  });
});
