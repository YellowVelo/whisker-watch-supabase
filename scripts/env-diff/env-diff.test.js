// Spec 0089: unit tests for the environment comparison script.
// No network: every test uses small fake project snapshots.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PROJECTS,
  applyExpectedDifferences,
  checkSafetyRules,
  cliCalls,
  cliFetcher,
  diffSnapshots,
  exitCodeFor,
  extractRows,
  normalizeAcl,
  normalizeRows,
  parseArgs,
  parseExpectedDifferences,
  run,
  runSupabase,
} from './env-diff.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// A minimal project snapshot that passes every safety rule.
function baseRows() {
  return [
    { kind: 'function', item: 'public.f()', detail: 'type=f; security_definer=false; body_md5=abc' },
    { kind: 'function_acl', item: 'public.f()', detail: 'postgres=X/postgres,service_role=X/postgres' },
    { kind: 'function_acl', item: 'private.g()', detail: 'postgres=X/postgres' },
    { kind: 'table', item: 'public.pets', detail: 'relkind=r; rls=true; force_rls=false' },
    { kind: 'table', item: 'public.v_view', detail: 'relkind=v; rls=false; force_rls=false' },
    { kind: 'table', item: 'storage.objects', detail: 'relkind=r; rls=true; force_rls=false' },
    { kind: 'default_acl', item: 'postgres / ALL / functions', detail: 'postgres=X/postgres' },
    { kind: 'default_acl', item: 'postgres / public / functions', detail: 'postgres=X/postgres,service_role=X/postgres' },
    { kind: 'bucket', item: 'uploads', detail: 'public=false; file_size_limit=10485760; allowed_mime_types=' },
    { kind: 'migration', item: '0063', detail: 'pet_sit_date_check' },
    { kind: 'migration', item: '0064', detail: 'account_setup_consent' },
  ];
}

function withRow(rows, row) {
  const out = rows.filter((r) => !(r.kind === row.kind && r.item === row.item));
  if (row.detail !== undefined) out.push(row);
  return out;
}

const snap = (rows) => normalizeRows(rows);
const fakeFetcher = (byName) => async (project) => {
  const v = byName[project.name];
  if (v instanceof Error) throw v;
  return v;
};

describe('diffSnapshots', () => {
  it('reports nothing when projects match', () => {
    expect(diffSnapshots({ dev: snap(baseRows()), prod: snap(baseRows()) })).toEqual([]);
  });

  it('reports a changed detail and a missing item', () => {
    const prod = withRow(baseRows(), { kind: 'function', item: 'public.f()', detail: 'type=f; security_definer=true; body_md5=abc' });
    prod.push({ kind: 'constraint', item: 'public.pets.x_check', detail: 'type=c; definition_md5=1' });
    const diffs = diffSnapshots({ dev: snap(baseRows()), prod: snap(prod) });
    expect(diffs).toHaveLength(2);
    const byItem = Object.fromEntries(diffs.map((d) => [d.item, d]));
    expect(byItem['public.f()'].values.prod).toContain('security_definer=true');
    expect(byItem['public.pets.x_check'].values).toEqual({ dev: '(missing)', prod: 'type=c; definition_md5=1' });
  });
});

describe('normalization (AC3)', () => {
  it('ignores Windows vs Unix line endings', () => {
    const dev = withRow(baseRows(), { kind: 'column', item: 'public.pets.name', detail: 'type=text\nnullable=NO' });
    const prod = withRow(baseRows(), { kind: 'column', item: 'public.pets.name', detail: 'type=text\r\nnullable=NO\r\n' });
    expect(diffSnapshots({ dev: snap(dev), prod: snap(prod) })).toEqual([]);
  });

  it('hashes function bodies with carriage returns removed', () => {
    const sql = fs.readFileSync(path.join(HERE, 'inventory.sql'), 'utf8');
    expect(sql).toMatch(/md5\(replace\(p\.prosrc, chr\(13\), ''\)\)/);
  });

  it('treats ACL entries in a different order as equal', () => {
    expect(normalizeAcl('service_role=X/postgres,postgres=X/postgres')).toBe('postgres=X/postgres,service_role=X/postgres');
    const dev = withRow(baseRows(), { kind: 'function_acl', item: 'public.f()', detail: 'service_role=X/postgres,postgres=X/postgres' });
    expect(diffSnapshots({ dev: snap(dev), prod: snap(baseRows()) })).toEqual([]);
  });

  it('only hashes function bodies with carriage returns stripped (never raw prosrc)', () => {
    const sql = fs.readFileSync(path.join(HERE, 'inventory.sql'), 'utf8');
    const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    const safeHash = /md5\(\s*replace\(\s*p\.prosrc\s*,\s*chr\(13\)\s*,\s*''\s*\)\s*\)/g;
    const functionBlock = code.slice(code.indexOf("'function'::text"), code.indexOf("'function_acl'"));
    expect(functionBlock).toMatch(safeHash);
    const uses = code.match(/\bprosrc\b/g) ?? [];
    const safeUses = code.match(safeHash) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.length).toBe(safeUses.length);
  });

  it('rejects rows without kind/item', () => {
    expect(() => normalizeRows([{ item: 'x', detail: 'y' }])).toThrow();
    expect(() => normalizeRows('nope')).toThrow();
  });
});

describe('expected differences (AC4)', () => {
  const prodRows = withRow(baseRows(), { kind: 'bucket', item: 'uploads', detail: 'public=false; file_size_limit=1; allowed_mime_types=' });

  it('the shipped file is valid and empty', () => {
    const text = fs.readFileSync(path.join(HERE, 'expected-differences.json'), 'utf8');
    expect(parseExpectedDifferences(text)).toEqual({ entries: [], errors: [] });
  });

  it('hides a listed difference, counts it, and can still pass', async () => {
    const expectedText = JSON.stringify([{ kind: 'bucket', item: 'uploads', reason: 'prod has a smaller limit on purpose' }]);
    const { code, report } = await run({
      argv: ['--only', 'dev,prod'],
      fetcher: fakeFetcher({ dev: baseRows(), prod: prodRows }),
      expectedText,
    });
    expect(code).toBe(0);
    expect(report).toMatch(/0 difference\(s\), 1 expected \(hidden\), 0 broken/);
  });

  it('an unlisted difference fails', async () => {
    const { code, report } = await run({
      argv: ['--only', 'dev,prod'],
      fetcher: fakeFetcher({ dev: baseRows(), prod: prodRows }),
      expectedText: '[]',
    });
    expect(code).toBe(1);
    expect(report).toContain('Storage buckets (1)');
  });

  it('rejects an entry with no reason (exit 1)', async () => {
    const parsed = parseExpectedDifferences(JSON.stringify([{ kind: 'bucket', item: 'uploads' }]));
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toContain('reason');
    const blank = parseExpectedDifferences(JSON.stringify([{ kind: 'bucket', item: 'uploads', reason: '  ' }]));
    expect(blank.errors).toHaveLength(1);

    const { code, report } = await run({
      argv: ['--only', 'dev,prod'],
      fetcher: fakeFetcher({ dev: baseRows(), prod: prodRows }),
      expectedText: JSON.stringify([{ kind: 'bucket', item: 'uploads' }]),
    });
    expect(code).toBe(1);
    expect(report).toContain('INVALID');
  });

  it('rejects a file that is not a list or not JSON', () => {
    expect(parseExpectedDifferences('{}').errors).toHaveLength(1);
    expect(parseExpectedDifferences('not json').errors).toHaveLength(1);
  });

  it('applyExpectedDifferences reports unused entries', () => {
    const result = applyExpectedDifferences([], [{ kind: 'a', item: 'b', reason: 'c' }]);
    expect(result.unused).toHaveLength(1);
  });
});

describe('safety rules (AC5)', () => {
  const rulesOf = (rows) => checkSafetyRules(snap(rows)).map((b) => b.rule);

  it('a clean project passes every rule', () => {
    expect(checkSafetyRules(snap(baseRows()))).toEqual([]);
  });

  describe('R1 app functions', () => {
    it.each([
      ['DEFAULT (null ACL)', 'DEFAULT'],
      ['everyone', '=X/postgres,postgres=X/postgres'],
      ['anon', 'anon=X/postgres,postgres=X/postgres'],
    ])('fails when %s may run it', (_label, detail) => {
      expect(rulesOf(withRow(baseRows(), { kind: 'function_acl', item: 'public.f()', detail }))).toEqual(['R1']);
      expect(rulesOf(withRow(baseRows(), { kind: 'function_acl', item: 'private.g()', detail }))).toEqual(['R1']);
    });

    it('passes for signed-in-only functions and ignores other schemas', () => {
      expect(rulesOf(withRow(baseRows(), { kind: 'function_acl', item: 'public.f()', detail: 'authenticated=X/postgres,postgres=X/postgres' }))).toEqual([]);
      expect(rulesOf([...baseRows(), { kind: 'function_acl', item: 'extensions.h()', detail: 'DEFAULT' }])).toEqual([]);
    });
  });

  describe('R2 starting permissions for new functions', () => {
    it.each([
      ['postgres / ALL / functions', '=X/postgres,postgres=X/postgres'],
      ['postgres / public / functions', '=X/postgres,postgres=X/postgres'],
      ['postgres / public / functions', 'anon=X/postgres,postgres=X/postgres'],
      ['postgres / public / functions', 'authenticated=X/postgres,postgres=X/postgres'],
    ])('fails when %s grants %s', (item, detail) => {
      expect(rulesOf(withRow(baseRows(), { kind: 'default_acl', item, detail }))).toEqual(['R2']);
    });

    it('fails when the database-wide row is missing (built-in default lets everyone run)', () => {
      expect(rulesOf(withRow(baseRows(), { kind: 'default_acl', item: 'postgres / ALL / functions' }))).toEqual(['R2']);
    });

    it('ignores other roles and object types', () => {
      const rows = [
        ...baseRows(),
        { kind: 'default_acl', item: 'supabase_admin / public / functions', detail: '=X/supabase_admin,anon=X/supabase_admin' },
        { kind: 'default_acl', item: 'postgres / public / tables', detail: 'anon=arwdDxtm/postgres' },
      ];
      expect(rulesOf(rows)).toEqual([]);
    });
  });

  describe('R3 row lock on public tables', () => {
    it('fails for a table or partitioned table with rls off', () => {
      expect(rulesOf(withRow(baseRows(), { kind: 'table', item: 'public.pets', detail: 'relkind=r; rls=false; force_rls=false' }))).toEqual(['R3']);
      expect(rulesOf([...baseRows(), { kind: 'table', item: 'public.logs', detail: 'relkind=p; rls=false; force_rls=false' }])).toEqual(['R3']);
    });

    it('ignores views, sequences and the private schema', () => {
      const rows = [
        ...baseRows(),
        { kind: 'table', item: 'public.seq', detail: 'relkind=S; rls=false; force_rls=false' },
        { kind: 'table', item: 'private.deploy_markers', detail: 'relkind=r; rls=false; force_rls=false' },
      ];
      expect(rulesOf(rows)).toEqual([]);
    });
  });

  describe('R4 uploads bucket', () => {
    it('fails when public or missing', () => {
      expect(rulesOf(withRow(baseRows(), { kind: 'bucket', item: 'uploads', detail: 'public=true; file_size_limit=1; allowed_mime_types=' }))).toEqual(['R4']);
      expect(rulesOf(withRow(baseRows(), { kind: 'bucket', item: 'uploads' }))).toEqual(['R4']);
    });
  });

  describe('R5 row lock on storage.objects', () => {
    it('passes when storage.objects has rls on', () => {
      expect(rulesOf(baseRows())).toEqual([]);
    });

    it('fails when storage.objects has rls off or is missing', () => {
      expect(rulesOf(withRow(baseRows(), { kind: 'table', item: 'storage.objects', detail: 'relkind=r; rls=false; force_rls=false' }))).toEqual(['R5']);
      expect(rulesOf(withRow(baseRows(), { kind: 'table', item: 'storage.objects' }))).toEqual(['R5']);
    });

    it('fails the run even when every project agrees', async () => {
      const bad = withRow(baseRows(), { kind: 'table', item: 'storage.objects', detail: 'relkind=r; rls=false; force_rls=false' });
      const { code, report } = await run({
        fetcher: fakeFetcher({ dev: bad, staging: bad, prod: bad }),
        expectedText: '[]',
      });
      expect(code).toBe(1);
      expect(report).toContain('R5 storage.objects: row lock (RLS) is off');
      expect(report).toContain('0 difference(s), 0 expected (hidden), 3 broken safety rule(s)');
    });

    it('does not apply to storage.buckets (compared, but no rule)', () => {
      const rows = [...baseRows(), { kind: 'table', item: 'storage.buckets', detail: 'relkind=r; rls=false; force_rls=false' }];
      expect(rulesOf(rows)).toEqual([]);
    });
  });

  it('fails the run even when every project agrees', async () => {
    const bad = withRow(baseRows(), { kind: 'table', item: 'public.pets', detail: 'relkind=r; rls=false; force_rls=false' });
    const { code, report } = await run({
      fetcher: fakeFetcher({ dev: bad, staging: bad, prod: bad }),
      expectedText: '[]',
    });
    expect(code).toBe(1);
    expect(report).toMatch(/0 difference\(s\), 0 expected \(hidden\), 3 broken safety rule\(s\)/);
    expect(report).toContain('Broken safety rules on prod');
  });
});

describe('unreachable project (AC2)', () => {
  it('names the project, exits 2, never says all clear', async () => {
    const { code, report } = await run({
      fetcher: fakeFetcher({ dev: baseRows(), staging: baseRows(), prod: new Error('supabase link failed: not logged in') }),
      expectedText: '[]',
    });
    expect(code).toBe(2);
    expect(report).toContain('COULD NOT READ prod');
    expect(report).toContain('INCOMPLETE: could not read prod');
  });

  it('rejects a duplicate kind + item instead of overwriting it', () => {
    const rows = [...baseRows(), { kind: 'function_acl', item: 'public.f()', detail: 'DEFAULT' }];
    expect(() => normalizeRows(rows)).toThrow(/duplicate row: function_acl public\.f\(\)/);
  });

  it('treats a snapshot with a duplicate key as unreadable (exit 2, names project and key)', async () => {
    const prod = [...baseRows(), { kind: 'bucket', item: 'uploads', detail: 'public=true; file_size_limit=; allowed_mime_types=' }];
    const { code, report } = await run({
      fetcher: fakeFetcher({ dev: baseRows(), staging: baseRows(), prod }),
      expectedText: '[]',
    });
    expect(code).toBe(2);
    expect(report).toContain('COULD NOT READ prod: query result has a duplicate row: bucket uploads');
    expect(report).toContain('INCOMPLETE: could not read prod');
  });

  it('keys scheduled jobs by owner and name, since names are only unique per owner', () => {
    const sql = fs.readFileSync(path.join(HERE, 'inventory.sql'), 'utf8');
    expect(sql).toMatch(/'cron_job',\s*j\.username \|\| ' \/ ' \|\| coalesce\(j\.jobname/);
  });

  it('treats an empty result as unreadable', async () => {
    const { code, report } = await run({ argv: ['--only', 'dev'], fetcher: fakeFetcher({ dev: [] }), expectedText: '[]' });
    expect(code).toBe(2);
    expect(report).toContain('COULD NOT READ dev');
  });

  it('exit code 2 wins over differences', () => {
    expect(exitCodeFor({ failures: [{ name: 'prod' }], shown: [{}], broken: {}, expectedErrors: [] })).toBe(2);
  });
});

describe('clean run and migrations banner', () => {
  it('exits 0 with matching projects', async () => {
    const { code, report } = await run({
      fetcher: fakeFetcher({ dev: baseRows(), staging: baseRows(), prod: baseRows() }),
      expectedText: '[]',
    });
    expect(code).toBe(0);
    expect(report).toContain('same migrations (latest: dev 0064, staging 0064, prod 0064)');
    expect(report).toMatch(/Summary: compared dev, staging, prod; 0 difference\(s\)/);
  });

  it('shows a banner with each latest version when migrations differ', async () => {
    const prod = withRow(baseRows(), { kind: 'migration', item: '0064' });
    const { code, report } = await run({ fetcher: fakeFetcher({ dev: baseRows(), staging: baseRows(), prod }), expectedText: '[]' });
    expect(code).toBe(1);
    expect(report).toContain('Projects are on different migrations');
    expect(report).toContain('dev 0064, staging 0064, prod 0063');
  });
});

describe('arguments', () => {
  it('parses --only and --json', () => {
    expect(parseArgs(['--only', 'dev,staging', '--json', 'out'])).toEqual({ only: ['dev', 'staging'], jsonDir: 'out' });
    expect(() => parseArgs(['--only', 'qa'])).toThrow();
    expect(() => parseArgs(['--bogus'])).toThrow();
  });

  it('bad options exit 3 (not 2, which means a project could not be read)', async () => {
    for (const argv of [['--bogus'], ['--only', 'qa'], ['--json']]) {
      let fetched = false;
      const { code, report } = await run({
        argv,
        fetcher: async () => { fetched = true; return baseRows(); },
        expectedText: '[]',
      });
      expect(code).toBe(3);
      expect(report).toMatch(/^env-diff: /);
      expect(fetched).toBe(false);
    }
  });

  it('documents exit code 3 in the file header', () => {
    const src = fs.readFileSync(path.join(HERE, 'env-diff.mjs'), 'utf8');
    expect(src).toMatch(/^\/\/\s+3 bad command-line options/m);
  });

  it('--only limits which projects are fetched', async () => {
    const asked = [];
    await run({
      argv: ['--only', 'dev'],
      fetcher: async (p) => { asked.push(p.name); return baseRows(); },
      expectedText: '[]',
    });
    expect(asked).toEqual(['dev']);
  });

  it('--json writes each snapshot', async () => {
    const written = [];
    await run({
      argv: ['--only', 'dev', '--json', 'snapdir'],
      fetcher: fakeFetcher({ dev: baseRows() }),
      expectedText: '[]',
      writeJson: (dir, name) => written.push(`${dir}/${name}`),
    });
    expect(written).toEqual(['snapdir/dev']);
  });
});

describe('CLI fetcher (FR5: never touches the repo link)', () => {
  it('every CLI call passes --workdir <temp folder>', () => {
    for (const project of PROJECTS) {
      const calls = cliCalls(project.ref, '/tmp/env-diff-x', '/abs/inventory.sql');
      expect(calls).toHaveLength(2);
      for (const args of calls) {
        const i = args.indexOf('--workdir');
        expect(i).toBeGreaterThanOrEqual(0);
        expect(args[i + 1]).toBe('/tmp/env-diff-x');
      }
    }
  });

  it('runs link then query in a temp folder with config.toml, then deletes it', async () => {
    const seen = [];
    const rows = await cliFetcher(PROJECTS[0], {
      run: async (args) => {
        const workdir = args[args.indexOf('--workdir') + 1];
        seen.push({ args, configExists: fs.existsSync(path.join(workdir, 'supabase', 'config.toml')) });
        if (args[0] === 'link') return '';
        return 'Initialising login role...\n' + JSON.stringify({ boundary: 'b', rows: baseRows(), warning: 'untrusted' });
      },
    });
    expect(rows).toHaveLength(baseRows().length);
    expect(seen.map((s) => s.args[0])).toEqual(['link', 'db']);
    expect(seen.every((s) => s.configExists)).toBe(true);
    const workdir = seen[0].args[seen[0].args.indexOf('--workdir') + 1];
    expect(path.resolve(workdir).startsWith(path.resolve(HERE, '..', '..'))).toBe(false);
    expect(fs.existsSync(workdir)).toBe(false);
    expect(seen[1].args).toContain('--linked');
    expect(path.isAbsolute(seen[1].args[seen[1].args.indexOf('-f') + 1])).toBe(true);
  });

  it('deletes the temp folder when the CLI fails', async () => {
    let workdir;
    await expect(
      cliFetcher(PROJECTS[2], {
        run: async (args) => {
          workdir = args[args.indexOf('--workdir') + 1];
          throw new Error('not logged in');
        },
      }),
    ).rejects.toThrow('not logged in');
    expect(fs.existsSync(workdir)).toBe(false);
  });

  it('runSupabase includes the last 10 lines of stderr when the CLI fails', async () => {
    const stderr = Array.from({ length: 15 }, (_, i) => `err line ${i + 1}`).join('\r\n');
    const spawn = (_args, _opts, done) => done(new Error('Command failed: supabase link'), 'some stdout', stderr);
    const err = await runSupabase(['link', '--project-ref', 'x'], { spawn }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    const tail = Array.from({ length: 10 }, (_, i) => `err line ${i + 6}`).join(' | ');
    expect(err.message).toBe(`supabase link --project-ref failed: ${tail}`);
  });

  it('runSupabase falls back to stdout when stderr is empty', async () => {
    const spawn = (_args, _opts, done) =>
      done(new Error('Command failed'), 'Connecting...\nError: password authentication failed\n', '');
    await expect(runSupabase(['db', 'query'], { spawn })).rejects.toThrow(
      'supabase db query failed: Connecting... | Error: password authentication failed',
    );
  });

  it('runSupabase resolves stdout on success', async () => {
    const spawn = (args, _opts, done) => done(null, `ran ${args.join(' ')}`, 'noise');
    await expect(runSupabase(['link'], { spawn })).resolves.toBe('ran link');
  });

  it('extractRows reads only the rows field', () => {
    expect(extractRows(JSON.stringify({ rows: [{ kind: 'a', item: 'b', detail: 'c' }], warning: 'x' }))).toEqual([
      { kind: 'a', item: 'b', detail: 'c' },
    ]);
    expect(() => extractRows('Error: unauthorized')).toThrow();
    expect(() => extractRows(JSON.stringify({ message: 'no rows' }))).toThrow();
  });
});

// Remove comments and quoted text so keyword checks only see SQL code.
function stripCommentsAndQuotes(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (ch === "'" || ch === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch && sql[i + 1] === ch) i += 2;
        else if (sql[i] === ch) { i++; break; }
        else i++;
      }
      out += ' ';
    } else if (ch === '$') {
      // Dollar-quoted text is not allowed at all: it could hide dynamic SQL.
      out += '$';
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

const FORBIDDEN = /\b(insert|update|delete|alter|create|drop|grant|revoke|truncate|copy|merge|call|do|execute|set|reset|lock|vacuum|analyze|comment|refresh|notify|listen|prepare|reindex|cluster|discard|import|into)\b/i;

// Functions that write or have side effects even inside a select.
const SIDE_EFFECT_FUNCTIONS = /\b(query_to_xml|dblink\w*|set_config|nextval|setval|pg_advisory\w*|pg_notify|pg_reload_conf|pg_terminate_backend|pg_cancel_backend|lo_\w+)\b/i;

describe('inventory.sql is one read-only select (AC10)', () => {
  const sql = fs.readFileSync(path.join(HERE, 'inventory.sql'), 'utf8');
  const code = stripCommentsAndQuotes(sql).trim();

  it('starts with select', () => {
    expect(code).toMatch(/^select\b/i);
  });

  it('is a single statement', () => {
    expect(code.replace(/;\s*$/, '')).not.toContain(';');
  });

  it('has no write, change or dynamic-SQL keywords outside quoted text', () => {
    expect(code).not.toMatch(FORBIDDEN);
    expect(code).not.toContain('$');
    expect(code).not.toMatch(SIDE_EFFECT_FUNCTIONS);
  });

  it('the side-effect guard catches write and side-effect functions', () => {
    for (const q of [
      "select nextval('s')",
      "select setval('s', 1)",
      'select pg_advisory_lock(1)',
      'select pg_advisory_xact_lock(1)',
      "select pg_notify('c', 'x')",
      'select pg_reload_conf()',
      'select pg_cancel_backend(1)',
      'select pg_terminate_backend(1)',
      "select dblink('x', 'y')",
      "select lo_import('/etc/passwd')",
    ]) {
      expect(stripCommentsAndQuotes(q)).toMatch(SIDE_EFFECT_FUNCTIONS);
    }
    expect(stripCommentsAndQuotes("select 'nextval(' as x")).not.toMatch(SIDE_EFFECT_FUNCTIONS);
  });

  it('the guard catches a write hidden after the select', () => {
    const bad = stripCommentsAndQuotes("select 'drop' as x; drop table pets");
    expect(bad.replace(/;\s*$/, '')).toContain(';');
    expect(bad).toMatch(FORBIDDEN);
    expect(stripCommentsAndQuotes("select 'update me' -- delete\n")).not.toMatch(FORBIDDEN);
  });

  it('reports null function ACLs as DEFAULT and casts "char" columns to text', () => {
    expect(sql).toMatch(/when p\.proacl is null then 'DEFAULT'/);
    for (const col of ['relkind', 'tgenabled', 'contype', 'defaclobjtype']) {
      expect(sql).not.toMatch(new RegExp(`\\.${col}(?!::text)\\b`));
    }
  });
});
