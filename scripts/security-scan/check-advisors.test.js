// Spec 0091 (AC9, AC11): unit tests for the security scanner checker.
// No network: samples/dev-linked.json is dev's real scanner output
// (`supabase db advisors --linked --type security --level info -o json`,
// saved 2026-12-03); other samples are built from it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ACCEPTED_PATH,
  checkAdvisors,
  parseAccepted,
  parseAdvisorOutput,
  parseArgs,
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

describe('parseArgs', () => {
  it('reads the flags and an optional file', () => {
    expect(parseArgs([])).toEqual({ dbUrlMode: false, acceptedPath: ACCEPTED_PATH, file: null });
    expect(parseArgs(['--db-url-mode', 'x.json', '--accepted', 'a.json'])).toEqual({
      dbUrlMode: true, acceptedPath: 'a.json', file: 'x.json',
    });
    expect(() => parseArgs(['--nope'])).toThrow();
    expect(() => parseArgs(['--accepted'])).toThrow();
    expect(() => parseArgs(['a', 'b'])).toThrow();
  });
});
