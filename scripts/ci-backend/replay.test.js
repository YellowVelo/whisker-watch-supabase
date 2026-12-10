// Spec 0093: unit tests for the migration replay's stage plan and its log
// filter. No Docker or network.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { STAGES, migrationNumber, planStages, summarizeFailure } from './replay.mjs';

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../supabase/migrations');
const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));

describe('stage plan', () => {
  const plan = planStages(files);

  it('applies every migration exactly once, in order', () => {
    expect(plan.flatMap((s) => s.files)).toEqual([...files].sort());
  });

  it('sets each deploy marker before the migration that requires it', () => {
    const gated = files.flatMap((file) => {
      const text = fs.readFileSync(path.join(MIGRATIONS, file), 'utf8');
      return [...text.matchAll(/deploy_markers where key = '(\w+)'/g)].map((m) => [file, m[1]]);
    });
    expect(gated.length).toBeGreaterThanOrEqual(4);
    for (const [file, key] of gated) {
      const stage = plan.findIndex((s) => s.files.includes(file));
      const marked = plan.findIndex((s) => s.then?.includes(`'${key}'`));
      expect(marked, `${file} needs ${key}`).toBeGreaterThanOrEqual(0);
      expect(marked, `${file} needs ${key} first`).toBeLessThan(stage);
    }
  });

  it('creates each stand-in before the data migrations and removes it after', () => {
    const throughs = STAGES.map((s) => s.through);
    expect(throughs.slice(0, 3)).toEqual(['0002', '0006', '0027']);
    expect(STAGES[0].then).toContain('faa3b477-0406-4b8c-9821-c40388c59712');
    expect(STAGES[1].then).toContain('fa875b03-2788-47cf-b0a7-75bc86783a21');
    expect(STAGES[2].then).toMatch(/^delete from auth\.users/);
    expect(plan.at(-1).files.map(migrationNumber).at(-1)).toBe(
      files.map(migrationNumber).sort().at(-1),
    );
  });
});

describe('summarizeFailure', () => {
  // The real shape from CLI 2.109.1: no code or message, only the statement.
  const cli = (file) =>
    [
      'Connecting to local database...',
      `Applying migration ${file}...`,
      '\u001b[31meffect/sql/SqlError: Failed to execute statement',
      'At statement: 0',
      "INSERT INTO public.pets VALUES ('Secret Pet', '",
      "ERROR:  99999: Secret')\u001b[39m",
      'Try rerunning the command with --debug to troubleshoot the error.',
    ].join('\n');
  // psql with VERBOSITY=verbose.
  const psql = (file, error) =>
    [
      `psql:/tmp/ci-backend/supabase/migrations/${file}:3: ${error}`,
      'DETAIL:  Failing row contains (Secret Pet).',
      'CONTEXT:  SQL statement "INSERT INTO public.pets VALUES (\'Secret Pet\')"',
      "LINE 1: INSERT INTO public.pets VALUES ('Secret Pet')",
      'LOCATION:  ExecConstraints, execMain.c:2009',
    ].join('\n');
  const summarize = (file, error) => summarizeFailure(cli(file), [], psql(file, error));

  it('shows the database code and message, and nothing else', () => {
    expect(summarize('9999_bad.sql', 'ERROR:  42P01: relation "public.nope" does not exist')).toBe(
      'Failed migration: 9999_bad.sql\nERROR:  42P01: relation "public.nope" does not exist',
    );
  });

  it('shows only the code and constraint for a data migration', () => {
    const error =
      'ERROR:  23514: new row for relation "pets" violates check constraint "pets_species_check"';
    expect(summarize('0007_restore.sql', error)).toBe(
      'Failed migration: 0007_restore.sql\nSQLSTATE: 23514\nConstraint: pets_species_check',
    );
  });

  it('hides quoted values while the database holds personal data', () => {
    const summary = summarize(
      '0012_x.sql',
      'ERROR:  22P02: invalid value "Secret Pet" for column "name"',
    );
    expect(summary).toContain('"[hidden]" for column "name"');
    expect(summary).not.toContain('Secret');
  });

  it('never takes an error line from the CLI output', () => {
    expect(summarizeFailure(cli('9999_bad.sql'))).toBe(
      'Failed migration: 9999_bad.sql\nNo database error line found.',
    );
  });

  it('treats an unidentified failure in a data stage as data', () => {
    const summary = summarizeFailure('failed to connect', ['0003_real.sql']);
    expect(summary).toBe('Failed migration: not identified\nSQLSTATE: unknown');
  });
});

describe('replay.mjs work folder (QA)', () => {
  // `apply`, not `build`: it shares the guard but never deletes anything, so a
  // broken guard can't cost the checkout.
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  const script = fileURLToPath(new URL('./replay.mjs', import.meta.url));

  it.each([
    ['the repo itself', '.'],
    ['a folder inside the repo', 'supabase'],
    ['a folder holding the repo', '..'],
  ])('refuses %s', (_label, dir) => {
    const run = spawnSync(process.execPath, [script, 'apply', dir], { cwd: repo, encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('outside the repo');
  });
});
