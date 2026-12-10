// Spec 0093 (FR4): the throwaway backend's security scan must never pass
// without having checked. No database needed here.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACCEPTED_PATH, runCheck } from '../security-scan/check-advisors.mjs';
import { CANARY, CANARY_KEY, SPLINTER_DIR, judge, lintScript, splinterFiles, viewBody } from './scan.mjs';

const acceptedText = fs.readFileSync(ACCEPTED_PATH, 'utf8');
const accepted = JSON.parse(acceptedText);
const warn = (cache_key) => ({ level: 'WARN', cache_key });
// What the database lints should report for the real accepted list.
const helpers = accepted.filter((e) => !e.linked_only).map((e) => warn(e.cache_key));
const canary = warn(CANARY_KEY);

function scan({ cliLints = [canary], extraLints = helpers, ...rest } = {}) {
  return judge({
    cliExitCode: 0,
    cliStdout: JSON.stringify(cliLints),
    cliStderr: '',
    extraLints,
    acceptedText,
    ...rest,
  });
}

describe('the throwaway backend scan', () => {
  it('passes when the canary and every database accepted entry are seen', () => {
    const { code, report } = scan();
    expect(code).toBe(0);
    expect(report).toContain(`PASS (${helpers.length} accepted warnings, 0 info)`);
    expect(report).not.toContain(CANARY);
    expect(report).not.toContain('auth_otp_long_expiry');
  });

  it('fails when an accepted entry is not seen', () => {
    const { code, report } = scan({ extraLints: helpers.slice(1) });
    expect(code).toBe(1);
    expect(report).toContain(`FAIL accepted entry not seen (did its check run?): ${helpers[0].cache_key}`);
    expect(report).toContain('1 accepted entries not seen');
  });

  it("fails when the CLI's checks do not report the canary", () => {
    const { code, report } = scan({ cliLints: [{ level: 'INFO', cache_key: 'x' }] });
    expect(code).toBe(1);
    expect(report).toContain('did not report the deliberate warning');
  });

  it('drops every finding about the canary, from either source', () => {
    const { code } = scan({ extraLints: [...helpers, warn(`pg_graphql_anon_table_exposed_public_${CANARY}`)] });
    expect(code).toBe(0);
  });

  it('fails on a new warning or error from the vendored lints', () => {
    const { code, report } = scan({ extraLints: [...helpers, warn('anon_security_definer_function_executable_public_f_')] });
    expect(code).toBe(1);
    expect(report).toContain('FAIL warning not on the accepted list: anon_security_definer_function_executable_public_f_');
    expect(scan({ extraLints: [...helpers, { level: 'ERROR', cache_key: 'bad' }] }).code).toBe(1);
  });

  it('fails when the CLI fails or prints nothing', () => {
    expect(scan({ cliExitCode: 1 }).code).toBe(1);
    expect(scan({ cliStdout: '' }).code).toBe(1);
  });

  it('leaves the dev and env-diff behaviour alone: unseen entries are only a note', () => {
    const { code, report } = runCheck({ advisorText: '[]', acceptedText, dbUrlMode: true });
    expect(code).toBe(0);
    expect(report).toContain('note accepted entry no longer seen');
  });
});

describe('the vendored lints', () => {
  it('holds every security lint the CLI lacks', () => {
    expect(splinterFiles().map((f) => f.slice(0, 4))).toEqual(['0025', '0026', '0027', '0028', '0029', '0031', '0032']);
  });

  it('each one turns into a query', () => {
    for (const file of splinterFiles()) {
      const body = viewBody(fs.readFileSync(path.join(SPLINTER_DIR, file), 'utf8'));
      expect(body).toContain('as cache_key');
      expect(body).not.toMatch(/create view/);
      expect(lintScript(body)).toContain('json_agg(lint_row)');
    }
    expect(() => viewBody('drop table x;')).toThrow();
  });
});
