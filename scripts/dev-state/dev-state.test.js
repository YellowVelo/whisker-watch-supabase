// Spec 0093 (FR9, AC9): the dev state report and release record. Made-up
// inputs only; nothing here touches a hosted project.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEV,
  MIGRATIONS_SQL,
  compareDev,
  fetchDev,
  readFunctionList,
  readMain,
  readMigrationRows,
  readRelease,
  report,
} from './report.mjs';
import { checkCheckout, recordRelease, releaseRecord } from './record-release.mjs';

const COMMIT = 'a'.repeat(40);
const hash = (c) => c.repeat(64);

const onMain = () => ({
  commit: COMMIT,
  migrations: { '0001': 'initial', '0002': 'storage' },
  functions: { 'sign-up': hash('1'), 'delete-pet': hash('2') },
});

const onDev = () => ({
  migrations: { '0001': 'initial', '0002': 'storage' },
  functions: {
    'sign-up': { version: 3, ezbr_sha256: hash('b'), verify_jwt: true },
    'delete-pet': { version: 7, ezbr_sha256: hash('c'), verify_jwt: true },
  },
});

const recorded = () => releaseRecord(onMain(), onDev(), new Date('2026-12-09T00:00:00Z'));

const listJson = (functions) =>
  JSON.stringify(Object.entries(functions).map(([slug, f]) => ({ slug, ...f, status: 'ACTIVE' })));

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-state-test-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const runReport = (dev, release = recorded(), main = onMain()) =>
  report({ main: () => main, fetch: async () => dev, release: () => release });

describe('report', () => {
  it('says matches when dev has main and the recorded release', async () => {
    const { code, text } = await runReport(onDev());
    expect(code).toBe(0);
    expect(text).toContain('Dev vs main: MATCHES');
  });

  it('flags an extra migration on dev', async () => {
    const dev = onDev();
    dev.migrations['0003'] = 'unmerged';
    const { code, text } = await runReport(dev);
    expect(code).toBe(1);
    expect(text).toContain('migration 0003_unmerged: applied on dev, not on main');
    expect(text).toContain('DOES NOT MATCH');
  });

  it('flags a missing migration and a different one with the same number', () => {
    const dev = onDev();
    delete dev.migrations['0001'];
    dev.migrations['0002'] = 'another_branch';
    expect(compareDev(onMain(), dev, recorded()).problems).toEqual([
      'migration 0001_initial: on main, not applied on dev',
      'migration 0002: dev applied "another_branch", main\'s file is "storage"',
    ]);
  });

  it.each([
    ['version', 4, 'version'],
    ['ezbr_sha256', hash('d'), 'fingerprint'],
    ['verify_jwt', false, 'verify_jwt'],
  ])('flags a changed function %s', async (field, value, label) => {
    const dev = onDev();
    dev.functions['sign-up'][field] = value;
    const { code, text } = await runReport(dev);
    expect(code).toBe(1);
    expect(text).toContain(`function sign-up: ${label} on dev differs from the recorded release`);
  });

  it('flags extra and missing functions', () => {
    const dev = onDev();
    delete dev.functions['delete-pet'];
    dev.functions['trial-thing'] = { version: 1, ezbr_sha256: hash('e'), verify_jwt: true };
    expect(compareDev(onMain(), dev, recorded()).problems).toEqual([
      'function delete-pet: on main, missing from dev',
      'function trial-thing: extra on dev, not on main',
    ]);
  });

  it('flags code merged to main after the recorded release', () => {
    const main = onMain();
    main.functions['sign-up'] = hash('9');
    expect(compareDev(main, onDev(), recorded()).problems).toEqual([
      'function sign-up: its code on main changed after the recorded release',
    ]);
  });

  it('says not recorded, never matches, with no recorded release', async () => {
    const { code, text } = await runReport(onDev(), null);
    expect(code).toBe(4);
    expect(text).toContain('Dev vs main: NOT RECORDED');
    expect(text).not.toContain('Dev vs main: MATCHES');
  });

  it('still reports a mismatch with no recorded release', async () => {
    const dev = onDev();
    dev.migrations['0003'] = 'unmerged';
    const { code, text } = await runReport(dev, null);
    expect(code).toBe(1);
    expect(text).toContain('not recorded');
  });

  it('exits 2 and never says matches when something cannot be read', async () => {
    const { code, text } = await report({
      main: onMain,
      release: recorded,
      fetch: async () => {
        throw new Error('failed: postgresql://postgres:hunter2@db.example.com:5432/postgres');
      },
    });
    expect(code).toBe(2);
    expect(text).toContain('COULD NOT CHECK');
    expect(text).not.toContain('MATCHES');
    expect(text).not.toContain('hunter2');
  });
});

describe('reading dev', () => {
  it('only links a temporary folder, selects and lists, on dev', async () => {
    const calls = [];
    const run = async (args) => {
      calls.push(args);
      if (args[0] === 'db') {
        expect(fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')).toBe(MIGRATIONS_SQL);
        return JSON.stringify({ rows: [{ version: '0001', name: 'initial' }] });
      }
      return args[0] === 'functions' ? listJson(onDev().functions) : '';
    };
    const dev = await fetchDev({ run });
    expect(dev).toEqual({ migrations: { '0001': 'initial' }, functions: onDev().functions });
    expect(calls.map((c) => c.slice(0, 2).join(' '))).toEqual(['link --project-ref', 'db query', 'functions list']);
    expect(DEV.ref).toBe('rebvizgpchpzjpoohjrd');
    for (const args of calls) {
      const workdir = args[args.indexOf('--workdir') + 1];
      expect(path.dirname(workdir)).toBe(os.tmpdir());
      expect(fs.existsSync(workdir)).toBe(false);
    }
    expect(MIGRATIONS_SQL).toMatch(/^select /);
  });

  it('rejects odd CLI output without repeating it', () => {
    const bad = { slug: 'sign-up', version: 'SECRET', ezbr_sha256: hash('a'), verify_jwt: true };
    expect(() => readFunctionList(JSON.stringify([bad]))).toThrow(/unexpected shape/);
    expect(() => readFunctionList('SECRET')).toThrow(/^the function list is not valid JSON$/);
    expect(() => readMigrationRows([{ version: 'x; drop', name: '' }])).toThrow(/unexpected shape/);
    expect(() => readMigrationRows([])).toThrow(/no migration history/);
  });

  it('reads main from the fetched origin/main, and fails if the fetch does', () => {
    const git = (_root, args) => {
      if (args[0] === 'rev-parse') return COMMIT;
      if (args[0] === 'ls-tree') return 'supabase/migrations/0001_initial.sql\nsupabase/migrations/0002_storage.sql';
      return '';
    };
    const main = readMain({ git, fingerprints: () => onMain().functions });
    expect(main).toEqual(onMain());
    expect(() =>
      readMain({
        git: () => {
          throw new Error('offline');
        },
      }),
    ).toThrow('could not fetch origin/main');
  });

  it('treats a missing record as none and a broken one as unreadable', () => {
    const file = path.join(dir, 'dev-release.json');
    expect(readRelease(file)).toBeNull();
    fs.writeFileSync(file, '{"recordVersion":1}');
    expect(() => readRelease(file)).toThrow(/expected shape/);
    fs.writeFileSync(file, 'nonsense');
    expect(() => readRelease(file)).toThrow(/not valid JSON/);
  });
});

describe('record-release', () => {
  const record = (overrides = {}) => {
    const file = path.join(dir, 'dev-release.json');
    return recordRelease({
      main: onMain,
      fetch: async () => onDev(),
      check: () => {},
      file,
      ...overrides,
    }).then((result) => ({ ...result, file }));
  };

  it('writes a record the report then matches', async () => {
    const { code, file } = await record();
    expect(code).toBe(0);
    expect(compareDev(onMain(), onDev(), readRelease(file)).verdict).toBe('matches');
  });

  it('writes nothing when dev has an unmerged migration', async () => {
    const dev = onDev();
    dev.migrations['0003'] = 'unmerged';
    const { code, text, file } = await record({ fetch: async () => dev });
    expect(code).toBe(1);
    expect(text).toContain('0003_unmerged');
    expect(fs.existsSync(file)).toBe(false);
  });

  const git = ({ status = '', head = 'tree1' } = {}) => (_root, args) => {
    if (args[0] === 'status') return status;
    return args[1] === 'HEAD^{tree}' ? head : 'tree1';
  };

  it.each([
    ['an uncommitted change', git({ status: ' M supabase/functions/sign-up/index.ts' }), 'not clean'],
    ['code that is not main', git({ head: 'tree2' }), "not main's code"],
  ])('refuses %s', async (_label, fake, message) => {
    const { code, text, file } = await record({ check: (commit) => checkCheckout(commit, { git: fake }) });
    expect(code).toBe(1);
    expect(text).toContain(message);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("accepts a clean checkout of main's code", () => {
    expect(() => checkCheckout(COMMIT, { git: git() })).not.toThrow();
  });
});

describe('dev state edge cases (QA)', () => {
  it('flags a function that the recorded release does not hold', () => {
    const release = recorded();
    delete release.functions['delete-pet'];
    expect(compareDev(onMain(), onDev(), release).problems).toEqual(['function delete-pet: not in the recorded release']);
  });

  it('exits 2 and removes its temporary folder when the network drops partway', async () => {
    let workdir;
    const run = async (args) => {
      workdir = args[args.indexOf('--workdir') + 1];
      if (args[0] === 'functions') throw new Error('network error');
      return args[0] === 'db' ? JSON.stringify({ rows: [{ version: '0001', name: 'initial' }] }) : '';
    };
    const { code, text } = await report({ main: onMain, release: recorded, fetch: () => fetchDev({ run }) });
    expect(code).toBe(2);
    expect(text).toContain('COULD NOT CHECK');
    expect(text).not.toContain('MATCHES');
    expect(fs.existsSync(workdir)).toBe(false);
  });

  it('records nothing when dev cannot be reached', async () => {
    const file = path.join(dir, 'dev-release.json');
    const { code, text } = await recordRelease({
      main: onMain,
      check: () => {},
      file,
      fetch: async () => {
        throw new Error('failed: postgresql://postgres:hunter2@db.example.com:5432/postgres');
      },
    });
    expect(code).toBe(1);
    expect(text).not.toContain('hunter2');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('refuses a main with two migrations of the same number', () => {
    const git = (_root, args) => {
      if (args[0] === 'rev-parse') return COMMIT;
      if (args[0] === 'ls-tree') return 'supabase/migrations/0001_one.sql\nsupabase/migrations/0001_two.sql';
      return '';
    };
    expect(() => readMain({ git, fingerprints: () => onMain().functions })).toThrow(/repeated migration/);
  });
});
