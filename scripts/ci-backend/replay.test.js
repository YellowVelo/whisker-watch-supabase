// Spec 0093: unit tests for the migration replay's stage plan and its log
// filter. No Docker or network.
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
  const output = (file, error) =>
    [
      `Applying migration ${file}...`,
      error,
      'At statement: 1',
      "INSERT INTO public.pets VALUES ('Secret Pet')",
      'DETAIL: Failing row contains (Secret Pet).',
    ].join('\n');

  it('shows only the code and constraint for a data migration', () => {
    const summary = summarizeFailure(
      output(
        '0007_restore.sql',
        'ERROR: new row for relation "pets" violates check constraint "pets_species_check" (SQLSTATE 23514)',
      ),
    );
    expect(summary).toBe(
      'Failed migration: 0007_restore.sql\nSQLSTATE: 23514\nConstraint: pets_species_check',
    );
  });

  it('hides quoted values while the database holds personal data', () => {
    const summary = summarizeFailure(
      output('0012_x.sql', 'ERROR: invalid value "Secret Pet" for column "name" (SQLSTATE 22P02)'),
    );
    expect(summary).toContain('"[hidden]" for column "name"');
    expect(summary).not.toContain('Secret');
  });

  it('shows the error line, never the statement or DETAIL, otherwise', () => {
    const summary = summarizeFailure(
      output('9999_bad.sql', 'ERROR: relation "public.nope" does not exist (SQLSTATE 42P01)'),
    );
    expect(summary).toContain('42P01');
    expect(summary).not.toContain('Secret');
  });

  it('treats an unidentified failure in a data stage as data', () => {
    const summary = summarizeFailure('ERROR: bad "Secret Pet" (SQLSTATE 22P02)', ['0003_real.sql']);
    expect(summary).toBe('Failed migration: not identified\nSQLSTATE: 22P02');
  });
});
