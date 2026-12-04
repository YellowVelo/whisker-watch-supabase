// Spec 0091 incident (2026-12-03): the CI "Security scanner (spec 0091)" step
// printed the Supabase CLI's stderr raw, and the CLI's "failed to parse
// connection string" error carried the dev database address, password
// included, into a public log. This runs that step's real script under bash
// with a stand-in `npx` and checks the password never reaches the output.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

// The step's `run: |` body, de-indented. Ends at the next step or job.
function scannerScript() {
  const start = yml.indexOf('- name: Security scanner (spec 0091)');
  if (start === -1) throw new Error('scanner step not found in ci.yml');
  const rest = yml.slice(start);
  const end = rest.search(/\n {6}- |\n {2}[A-Za-z_-]+:/);
  const lines = (end === -1 ? rest : rest.slice(0, end)).split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l));
  const body = lines.slice(at + 1);
  const indent = body.find((l) => l.trim())?.match(/^\s*/)?.[0].length ?? 0;
  return body.map((l) => l.slice(indent)).join('\n');
}

const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
const DB_URL = 'postgresql://postgres.abc:SECRETPW@host:5432/postgres';

function runStep({ dbUrl = DB_URL, fakeStderr, fakeExit }) {
  // A stand-in for `npx --yes supabase@... db advisors ...`: writes the
  // given text to stderr and exits with the given code. Shell functions win
  // over PATH, so the real CLI is never run.
  const fake = `npx() { printf '%s\n' "$FAKE_STDERR" >&2; return "$FAKE_EXIT"; }\n`;
  return spawnSync('bash', ['-e', '-c', fake + scannerScript()], {
    cwd: ROOT,
    env: { ...process.env, DEV_SUPABASE_DB_URL: dbUrl, FAKE_STDERR: fakeStderr, FAKE_EXIT: String(fakeExit) },
    encoding: 'utf8',
  });
}

describe('CI security scanner step never prints the database address', () => {
  it('the step no longer prints the CLI stderr raw', () => {
    const script = scannerScript();
    expect(script).not.toMatch(/cat "\$scan_err"/);
    expect(script).toMatch(/redact_db_url <"\$scan_err" >&2/);
    expect(script).toMatch(/::add-mask::\$line/);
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
    expect(output).toContain(`::add-mask::${DB_URL}`);
    expect(output).toContain('::add-mask::SECRETPW');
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
    expect(run.stdout).toContain(`::add-mask::${DB_URL}`);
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
      expect(run.stdout).toContain('::add-mask::postgresql://postgres.abc:SECRETPW@ho');
      expect(run.stdout).toContain('::add-mask::st:5432/postgres');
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
    expect(run.stdout).toContain('::add-mask::SEC%40RET%2FPW');
    expect(run.stdout).toContain('::add-mask::SEC@RET/PW');
    const shown = shownLines(run).join('\n');
    expect(shown).toContain('auth failed for password [hidden] and [hidden]');
    expect(shown).not.toContain('SEC@RET/PW');
    expect(shown).not.toContain('SEC%40RET%2FPW');
  });

  it.skipIf(!hasBash)('a missing secret still fails the step with the plain message', () => {
    const run = runStep({ dbUrl: '   ', fakeStderr: '', fakeExit: 0 });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('The DEV_SUPABASE_DB_URL secret is not set');
  });
});
