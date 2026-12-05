// Spec 0091 (AC9, AC11): unit tests for the security scanner checker.
// No network: samples/dev-linked.json is dev's real scanner output
// (`supabase db advisors --linked --type security --level info -o json`,
// saved 2026-12-03); other samples are built from it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ACCEPTED_PATH,
  checkAdvisors,
  cliAdvisorText,
  connectionPasswords,
  parseAccepted,
  parseAdvisorOutput,
  parseArgs,
  redactConnectionStrings,
  runCheck,
  validateAccepted,
} from './check-advisors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEV_SAMPLE = fs.readFileSync(path.join(HERE, 'samples', 'dev-linked.json'), 'utf8');
const ACCEPTED_TEXT = fs.readFileSync(ACCEPTED_PATH, 'utf8');
const devLints = () => JSON.parse(DEV_SAMPLE);

function lint(level, cache_key, extra = {}) {
  return { name: cache_key, title: `Title of ${cache_key}`, level, cache_key, ...extra };
}

describe('the real accepted list (AC11)', () => {
  it('is valid and every entry has a written reason', () => {
    const { entries, errors } = parseAccepted(ACCEPTED_TEXT);
    expect(errors).toEqual([]);
    expect(entries).toHaveLength(11);
    for (const e of entries) expect(e.reason.trim()).not.toBe('');
  });

  it('holds the 10 migration-0059 helpers and the 12-hour link warning (linked only)', () => {
    const { entries } = parseAccepted(ACCEPTED_TEXT);
    const helpers = entries.filter((e) => e.cache_key.startsWith('authenticated_security_definer_function_executable_'));
    expect(helpers).toHaveLength(10);
    for (const name of [
      'caller_owns_every_pet', 'caller_owns_pet_sit', 'claim_pending_co_owner_invites',
      'claim_pending_sitter_invites', 'is_pet_owner', 'is_pet_sit_sitter', 'is_pet_sitter',
      'is_primary_pet_owner', 'pet_in_sit', 'pet_sit_is_open',
    ]) {
      expect(helpers.some((e) => e.cache_key.includes(`_public_${name}_`))).toBe(true);
    }
    const otp = entries.find((e) => e.cache_key === 'auth_otp_long_expiry');
    expect(otp?.linked_only).toBe(true);
  });
});

describe('runCheck on dev-shaped samples (AC9)', () => {
  it('passes on dev today (clean)', () => {
    const { code, report } = runCheck({ advisorText: DEV_SAMPLE, acceptedText: ACCEPTED_TEXT });
    expect(code).toBe(0);
    expect(report).toContain('Security scanner: PASS (11 accepted warnings, 7 info)');
    expect(report).not.toContain('no longer seen');
  });

  it('prints INFO items and never fails on them', () => {
    const lints = devLints().filter((l) => l.level === 'INFO');
    const result = checkAdvisors(lints, [], {});
    expect(result.ok).toBe(true);
    expect(result.info).toHaveLength(7);
    const { report } = runCheck({ advisorText: DEV_SAMPLE, acceptedText: ACCEPTED_TEXT });
    expect(report).toContain('info rls_enabled_no_policy_public_email_logs');
  });

  it('fails and names an unaccepted warning', () => {
    const lints = [...devLints(), lint('WARN', 'function_search_path_mutable_public_new_fn')];
    const { code, report } = runCheck({ advisorText: JSON.stringify(lints), acceptedText: ACCEPTED_TEXT });
    expect(code).toBe(1);
    expect(report).toContain('FAIL warning not on the accepted list: function_search_path_mutable_public_new_fn');
    expect(report).toContain('Security scanner: FAIL');
  });

  it('fails on any ERROR and names it', () => {
    const lints = [...devLints(), lint('ERROR', 'rls_disabled_in_public_public_new_table')];
    const { code, report } = runCheck({ advisorText: JSON.stringify(lints), acceptedText: ACCEPTED_TEXT });
    expect(code).toBe(1);
    expect(report).toContain('FAIL error: rls_disabled_in_public_public_new_table');
  });

  it('fails on an ERROR even when its cache_key is on the accepted list', () => {
    const accepted = [{ cache_key: 'x', reason: 'r' }];
    const { code } = runCheck({ advisorText: JSON.stringify([lint('ERROR', 'x')]), acceptedText: JSON.stringify(accepted) });
    expect(code).toBe(1);
  });
});

describe('accepted list validation (AC11)', () => {
  it('refuses an entry with no reason', () => {
    const accepted = [{ cache_key: 'a' }];
    const { code, report } = runCheck({ advisorText: JSON.stringify([lint('WARN', 'a')]), acceptedText: JSON.stringify(accepted) });
    expect(code).toBe(1);
    expect(report).toContain('FAIL accepted list: accepted entry 1 (a) has no written reason');
  });

  it('refuses an empty or blank reason', () => {
    expect(validateAccepted([{ cache_key: 'a', reason: '' }]).errors).toHaveLength(1);
    expect(validateAccepted([{ cache_key: 'a', reason: '   ' }]).errors).toHaveLength(1);
  });

  it('refuses a missing cache_key, a repeated cache_key, a bad linked_only and a non-array list', () => {
    expect(validateAccepted([{ reason: 'r' }]).errors[0]).toContain('has no cache_key');
    expect(validateAccepted([{ cache_key: 'a', reason: 'r' }, { cache_key: 'a', reason: 'r' }]).errors[0]).toContain('repeats');
    expect(validateAccepted([{ cache_key: 'a', reason: 'r', linked_only: 'yes' }]).errors[0]).toContain('linked_only');
    expect(validateAccepted({}).errors[0]).toContain('must be a JSON array');
    expect(parseAccepted('not json').errors[0]).toContain('not valid JSON');
  });
});

describe('stale accepted entries', () => {
  it('lists an accepted entry no longer seen, as a warning only', () => {
    const lints = devLints().filter((l) => !l.cache_key.includes('_public_pet_in_sit_'));
    const { code, report } = runCheck({ advisorText: JSON.stringify(lints), acceptedText: ACCEPTED_TEXT });
    expect(code).toBe(0);
    expect(report).toMatch(/note accepted entry no longer seen.*_public_pet_in_sit_/);
  });

  it('skips linked_only entries in --db-url-mode', () => {
    // --db-url can't see Auth settings, so auth_otp_long_expiry never appears.
    const lints = devLints().filter((l) => l.cache_key !== 'auth_otp_long_expiry');
    const dbUrl = runCheck({ advisorText: JSON.stringify(lints), acceptedText: ACCEPTED_TEXT, dbUrlMode: true });
    expect(dbUrl.code).toBe(0);
    expect(dbUrl.report).not.toContain('no longer seen');
    const linked = runCheck({ advisorText: JSON.stringify(lints), acceptedText: ACCEPTED_TEXT });
    expect(linked.code).toBe(0);
    expect(linked.report).toContain('note accepted entry no longer seen (consider removing it): auth_otp_long_expiry');
  });
});

describe('bad scanner output is never "clean"', () => {
  it.each([
    ['empty', ''],
    ['whitespace', '  \n'],
    ['not JSON', 'Initialising login role...'],
    ['null', 'null'],
    ['an object', '{}'],
    ['a finding with an unknown level', JSON.stringify([{ level: 'CRITICAL', cache_key: 'a' }])],
    ['a finding with no cache_key', JSON.stringify([{ level: 'WARN' }])],
  ])('fails on %s input', (_label, text) => {
    expect(parseAdvisorOutput(text).error).toBeTruthy();
    const { code, report } = runCheck({ advisorText: text, acceptedText: ACCEPTED_TEXT });
    expect(code).toBe(1);
    expect(report).toContain('Security scanner: FAIL');
  });
});

// QA finding: with no findings the CLI prints 0 bytes to stdout and
// "No issues found" on stderr, exit 0. Only that exact shape is clean.
const NO_ISSUES_STDERR = 'Connecting to remote database...\nNo issues found\n';

describe('the CLI\'s "No issues found" shape', () => {
  it('empty stdout + "No issues found" on stderr + exit 0 is a clean empty list', () => {
    expect(cliAdvisorText({ exitCode: 0, stdout: '', stderr: NO_ISSUES_STDERR })).toEqual({ text: '[]' });
    const { code, report } = runCheck({ advisorText: '', acceptedText: '[]', cliStderr: NO_ISSUES_STDERR });
    expect(code).toBe(0);
    expect(report).toContain('Security scanner: PASS (0 accepted warnings, 0 info)');
  });

  it('a clean scan still lists accepted entries no longer seen, without failing', () => {
    const { code, report } = runCheck({ advisorText: '\n', acceptedText: ACCEPTED_TEXT, cliStderr: NO_ISSUES_STDERR });
    expect(code).toBe(0);
    expect(report).toContain('note accepted entry no longer seen');
  });

  it('a clean scan still fails on an accepted entry with no reason', () => {
    const acceptedText = JSON.stringify([{ cache_key: 'x', reason: '' }]);
    const { code } = runCheck({ advisorText: '', acceptedText, cliStderr: NO_ISSUES_STDERR });
    expect(code).toBe(1);
  });

  it.each([
    ['empty stderr', ''],
    ['some other message', 'Connecting to remote database...\nfailed to connect\n'],
  ])('empty stdout + exit 0 + %s fails (never clean)', (_label, stderr) => {
    expect(cliAdvisorText({ exitCode: 0, stdout: '', stderr }).error).toContain('scanner output is empty');
    const { code, report } = runCheck({ advisorText: '', acceptedText: '[]', cliStderr: stderr });
    expect(code).toBe(1);
    expect(report).toContain('FAIL scanner output is empty');
    expect(report).toContain('Security scanner: FAIL');
  });

  it('a non-zero exit fails even with empty stdout and "No issues found" on stderr', () => {
    expect(cliAdvisorText({ exitCode: 1, stdout: '', stderr: NO_ISSUES_STDERR })).toEqual({
      error: 'scanner exited with code 1 (the scan failed)',
    });
    expect(cliAdvisorText({ exitCode: 2, stdout: '[]', stderr: '' }).error).toContain('code 2');
  });

  it('non-empty stdout is checked as usual, whatever stderr says', () => {
    expect(cliAdvisorText({ exitCode: 0, stdout: DEV_SAMPLE, stderr: NO_ISSUES_STDERR })).toEqual({ text: DEV_SAMPLE });
    const bad = runCheck({ advisorText: 'not json', acceptedText: '[]', cliStderr: NO_ISSUES_STDERR });
    expect(bad.code).toBe(1);
    const error = JSON.stringify([lint('ERROR', 'rls_disabled_in_public_public_x')]);
    expect(runCheck({ advisorText: error, acceptedText: '[]', cliStderr: NO_ISSUES_STDERR }).code).toBe(1);
  });

  it('without --cli-stderr, empty input still fails', () => {
    expect(runCheck({ advisorText: '', acceptedText: '[]' }).code).toBe(1);
  });
});

describe('parseArgs', () => {
  it('reads the flags and an optional file', () => {
    expect(parseArgs([])).toEqual({ dbUrlMode: false, acceptedPath: ACCEPTED_PATH, file: null, cliStderrPath: null });
    expect(parseArgs(['--db-url-mode', 'x.json', '--accepted', 'a.json', '--cli-stderr', 'e.txt'])).toEqual({
      dbUrlMode: true, acceptedPath: 'a.json', file: 'x.json', cliStderrPath: 'e.txt',
    });
    expect(() => parseArgs(['--nope'])).toThrow();
    expect(() => parseArgs(['--accepted'])).toThrow();
    expect(() => parseArgs(['--cli-stderr'])).toThrow();
    expect(() => parseArgs(['a', 'b'])).toThrow();
  });
});

// 2026-12-03 incident: the CLI printed the dev database address, password
// included, into a public CI log. Nothing printed may carry an address.
describe('redactConnectionStrings', () => {
  const LEAK = 'failed to parse connection string: postgresql://postgres.abc:SECRETPW@host:5432/postgres';

  it('hides any postgres:// or postgresql:// address, whatever its case', () => {
    const out = redactConnectionStrings(LEAK);
    expect(out).toBe('failed to parse connection string: postgresql://[hidden]');
    expect(out).not.toContain('SECRETPW');
    expect(redactConnectionStrings('a postgres://u:p@h/db b')).toBe('a postgresql://[hidden] b');
    expect(redactConnectionStrings('POSTGRESQL://u:SECRETPW@h')).not.toContain('SECRETPW');
    expect(redactConnectionStrings('one postgresql://a:x@h\ntwo postgres://b:y@h')).toBe(
      'one postgresql://[hidden]\ntwo postgresql://[hidden]',
    );
  });

  it('hides the literal secret values, trimmed or not, even outside an address', () => {
    const secret = '  postgresql://postgres.abc:SECRETPW@host:5432/postgres\n';
    expect(redactConnectionStrings('pw SECRETPW here', ['SECRETPW'])).toBe('pw [hidden] here');
    expect(redactConnectionStrings(`bad: ${secret.trim()} end`, [secret])).toBe('bad: [hidden] end');
    expect(redactConnectionStrings('nothing to hide', [undefined, '', '   '])).toBe('nothing to hide');
  });

  it('hides the bare password of an address secret, as written and URL-decoded', () => {
    const url = 'postgresql://postgres.abc:SEC%40RET%2FPW@host:5432/postgres';
    expect(connectionPasswords(url)).toEqual(['SEC%40RET%2FPW', 'SEC@RET/PW']);
    expect(connectionPasswords('postgresql://postgres.abc:SECRETPW@host/db')).toEqual(['SECRETPW']);
    expect(connectionPasswords('postgresql://host/db')).toEqual([]);
    expect(connectionPasswords('not a url')).toEqual([]);
    expect(connectionPasswords('postgresql://u:bad%zz@h')).toEqual(['bad%zz']);
    expect(redactConnectionStrings('auth SEC@RET/PW and SEC%40RET%2FPW', [url])).toBe('auth [hidden] and [hidden]');
    expect(redactConnectionStrings('Error: auth SECRETPW', ['postgresql://postgres.abc:SECRETPW@host/db'])).toBe(
      'Error: auth [hidden]',
    );
  });

  it('hides each line of a secret with newlines in it', () => {
    const secret = 'postgresql://postgres.abc:SECRETPW@ho\nst:5432/postgres';
    const out = redactConnectionStrings('a postgres.abc:SECRETPW@ho b st:5432/postgres c', [secret]);
    expect(out).not.toContain('SECRETPW');
    expect(out).not.toContain('st:5432');
  });

  it('the command line never prints the password from DEV_SUPABASE_DB_URL / SUPABASE_DB_URL', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-advisors-'));
    const file = path.join(dir, 'out.json');
    fs.writeFileSync(file, 'Error: auth SECRETPW');
    try {
      for (const name of ['DEV_SUPABASE_DB_URL', 'SUPABASE_DB_URL']) {
        const run = spawnSync(process.execPath, [path.join(HERE, 'check-advisors.mjs'), file], {
          env: { ...process.env, DEV_SUPABASE_DB_URL: '', SUPABASE_DB_URL: '', [name]: 'postgresql://postgres.abc:SECRETPW@host:5432/postgres' },
          encoding: 'utf8',
        });
        expect(run.status).toBe(1);
        expect(run.stdout).toContain('Security scanner: FAIL');
        expect(run.stdout + run.stderr).not.toContain('SECRETPW');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves ordinary text alone and copes with non-strings', () => {
    expect(redactConnectionStrings('Security scanner: PASS (3 accepted warnings, 0 info)')).toBe(
      'Security scanner: PASS (3 accepted warnings, 0 info)',
    );
    expect(redactConnectionStrings(undefined)).toBe('');
  });
});
