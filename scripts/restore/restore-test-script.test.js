// Spec 0094 (FR1, FR3-FR6; AC1, AC3, AC4): runs the real scripts/restore-test.sh
// against stand-in psql, pg_restore, gpg and aws. Every stand-in is noisy with
// fake private data on every call, as the real tools can be; none of it may
// reach the log. No database, R2 or network.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const slashes = (p) => p.replace(/\\/g, '/');
const GUARD = slashes(path.resolve(HERE, 'guard.sh'));
const SCRIPT = slashes(path.resolve(HERE, '../restore-test.sh'));

// On Windows a plain "bash" can be WSL's; use the one that comes with Git.
const BASH =
  process.platform === 'win32'
    ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../..', 'bin/bash.exe')
    : 'bash';

const REF = 'scratchrefabcdefghij';
const HOST = 'aws-0-example.pooler.supabase.com';
const DB_URL = `postgresql://postgres.${REF}:hunter2@${HOST}:5432/postgres`;
const BACKUP = 'backups/whisker-watch-20261209-080000.dump.gpg';
const LEAKS = [
  'owner.leak@example.com',
  'Secret Pet',
  '3f2a1111-account/leaked-photo.jpg',
  'hunter2',
  'postgresql://',
  HOST,
  'passphrase-xyz',
  REF,
];
const NOISE = [
  `NOTICE: row (owner.leak@example.com, Secret Pet) from ${DB_URL}`,
  'download: s3://bucket/uploads/3f2a1111-account/leaked-photo.jpg passphrase-xyz',
].join('\n');

const TOC = [
  '; Archive created at 2026-12-09',
  '4001; 0 100 TABLE DATA auth users supabase_auth_admin',
  '4002; 0 101 TABLE DATA auth identities supabase_auth_admin',
  '4003; 0 102 TABLE DATA auth audit_log_entries supabase_auth_admin',
  '4004; 0 103 TABLE DATA auth schema_migrations supabase_auth_admin',
  '4005; 0 104 TABLE DATA public profiles postgres',
  '4006; 0 105 TABLE DATA public food_logs postgres',
  '4007; 0 106 TABLE DATA public pets postgres',
  '4008; 0 107 TABLE DATA public daily_check_ins postgres',
].join('\n');

// What the backup file holds for each table: its rows, in COPY text format.
// A newline or backslash inside a value is written as \n or \\, so these three
// pets are three lines however long their notes are. The audit log is empty.
const PET_ROWS = [
  '1\tSecret Pet\tfirst line\\nsecond line\\r\\nthird',
  '2\towner.leak@example.com\t\\\\.',
  '3\t3f2a1111-account/leaked-photo.jpg\t\\N',
];
const DATA = {
  'auth.users': ['1\towner.leak@example.com', '2\tSecret Pet'],
  'auth.identities': ['1\towner.leak@example.com', '2\tSecret Pet'],
  'auth.audit_log_entries': [],
  'public.profiles': ['1\towner.leak@example.com', '2\tSecret Pet'],
  'public.pets': PET_ROWS,
  'public.daily_check_ins': ['1\tSecret Pet', '2\tSecret Pet', '3\tSecret Pet', '4\tSecret Pet'],
};

// What access-check.sql prints when the rules hold.
const ACCESS = {
  'owner_total|pets': 'rows:2',
  'owner_total|daily_check_ins': 'rows:3',
  'owner|pets': 'rows:2',
  'owner|daily_check_ins': 'rows:3',
  'stranger|pets': 'rows:0',
  'stranger|daily_check_ins': 'rows:0',
  'logged_out|pets': 'denied:is_pet_sitter',
  'logged_out|daily_check_ins': 'denied:is_pet_owner',
};

const FUNCTION_DEF = [
  'CREATE OR REPLACE FUNCTION public.handle_new_user()',
  ' RETURNS trigger',
  ' LANGUAGE plpgsql',
  ' SECURITY DEFINER',
  " SET search_path TO 'public'",
  'AS $function$ begin /* the version the migrations left */ return new; end; $function$',
].join('\n');

// One stand-in, installed under all four names.
const STUB = `#!/usr/bin/env bash
tool="\${0##*/}"
args=$(printf '%s ' "$@" | tr '\\n' ' ')
printf '%s %s\\n' "$tool" "$args" >>"$STUB_DIR/calls.log"

if [ "$tool" = "\${FAIL_TOOL:-}" ] && [[ "$args" == *"\${FAIL_MATCH:-}"* ]]; then
  cat "$STUB_DIR/noise"
  cat "$STUB_DIR/noise" "$STUB_DIR/fail-stderr" >&2
  exit "\${FAIL_CODE:-1}"
fi

cat "$STUB_DIR/noise" >&2
last="\${!#}"
case "$tool" in
  aws)
    if [ "$1" = s3api ]; then echo "$STUB_KEY"; else cat "$STUB_DIR/noise"; : >"$4"; fi ;;
  gpg)
    cat "$STUB_DIR/noise"
    while [ $# -gt 0 ]; do [ "$1" = --output ] && : >"$2"; shift; done ;;
  pg_restore)
    if [ "$1" = -l ]; then
      cat "$STUB_DIR/toc"
    elif [ "$1" = -a ]; then
      # Counting: the one table named by the -L list, as pg_restore writes it.
      read -r _ _ _ _ _ schema table _ <"$3"
      printf -- '-- Data for Name: %s\\nSET client_encoding = 0;\\nCOPY %s.%s (id) FROM stdin;\\n' "$table" "$schema" "$table"
      cat "$STUB_DIR/data/$schema.$table"
      [ "$schema.$table" = "\${TRUNCATE_TABLE:-}" ] || printf '%s\\n\\n-- complete\\n' '\\.'
    else
      cat "$STUB_DIR/noise"
    fi ;;
  psql)
    case "$args" in
      *pg_get_functiondef*) cat "$STUB_DIR/function-def" ;;
      *"count(*) FROM"*) cat "$STUB_DIR/restored" ;;
      *access-check.sql*) cat "$STUB_DIR/access" ;;
      *handle_new_user.sql*) cp "$last" "$STUB_DIR/reapplied.sql"; cat "$STUB_DIR/noise" ;;
      *) cat "$STUB_DIR/noise" ;;
    esac ;;
esac
exit 0
`;

// libpq's own variables, cleared so the machine running the tests can't matter.
const NO_PG_ENV = Object.fromEntries(
  ['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGUSER', 'PGDATABASE', 'PGSERVICE', 'PGSERVICEFILE'].map(
    (name) => [name, ''],
  ),
);

const made = [];
afterEach(() => {
  while (made.length) fs.rmSync(made.pop(), { recursive: true, force: true });
});

// `restored` and `access` override single entries; null leaves one out.
function runDrill({ env = {}, failStderr = '', toc = TOC, data = {}, restored = {}, access = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-test-'));
  made.push(root);
  const bin = path.join(root, 'bin');
  const migrations = path.join(root, 'supabase', 'migrations');
  fs.mkdirSync(bin);
  fs.mkdirSync(migrations, { recursive: true });
  for (const tool of ['psql', 'pg_restore', 'gpg', 'aws']) {
    fs.writeFileSync(path.join(bin, tool), STUB, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, 'noise'), `${NOISE}\n`);
  fs.writeFileSync(path.join(bin, 'toc'), `${toc}\n`);
  const rows = { ...DATA, ...data };
  fs.mkdirSync(path.join(bin, 'data'));
  for (const [table, lines] of Object.entries(rows)) {
    fs.writeFileSync(path.join(bin, 'data', table), lines.map((line) => `${line}\n`).join(''));
  }
  const answers = (values) =>
    Object.entries(values)
      .filter(([, value]) => value !== null)
      .map(([key, value]) => `${key}|${value}\n`)
      .join('');
  const counts = Object.fromEntries(Object.entries(rows).map(([table, lines]) => [table, lines.length]));
  fs.writeFileSync(path.join(bin, 'restored'), answers({ ...counts, ...restored }));
  fs.writeFileSync(path.join(bin, 'access'), answers({ ...ACCESS, ...access }));
  fs.writeFileSync(path.join(bin, 'function-def'), `${FUNCTION_DEF}\n`);
  fs.writeFileSync(path.join(bin, 'fail-stderr'), `${failStderr}\n`);
  fs.writeFileSync(
    path.join(migrations, '0001_init.sql'),
    'create table public.profiles (id uuid);\ncreate table public.pets (id uuid);\n',
  );
  fs.writeFileSync(path.join(migrations, '0003_real_data_import.sql'), 'select 1;\n');
  fs.writeFileSync(
    path.join(migrations, '0064_later.sql'),
    'create table if not exists public.pet_sits (id uuid);\n',
  );

  const run = spawnSync(
    BASH,
    ['-c', 'PATH="$(cd "$1" && pwd):$PATH" exec bash "$2"', '_', slashes(bin), SCRIPT],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...NO_PG_ENV,
        STUB_DIR: slashes(bin),
        STUB_KEY: BACKUP,
        BACKUP_KEY: '',
        RESTORE_TEST_DB_URL: DB_URL,
        RESTORE_TEST_ALLOW_TARGET: REF,
        BACKUP_ENCRYPTION_PASSPHRASE: 'passphrase-xyz',
        AWS_ACCESS_KEY_ID: 'key-id',
        AWS_SECRET_ACCESS_KEY: 'secret-key',
        R2_ACCOUNT_ID: 'account',
        R2_BUCKET_NAME: 'bucket',
        ...env,
      },
    },
  );
  const read = (name) => {
    const file = path.join(bin, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  return {
    status: run.status,
    log: `${run.stdout}\n${run.stderr}`,
    stderr: run.stderr,
    calls: read('calls.log').split('\n').filter(Boolean),
    reapplied: read('reapplied.sql'),
  };
}

function expectNoLeaks(log) {
  for (const secret of LEAKS) expect(log).not.toContain(secret);
}

const timeout = 60_000;

describe('restore drill: a passing run', () => {
  it('logs the backup name and date, counts, and nothing a tool printed', () => {
    const drill = runDrill();
    expect(drill.stderr).toBe('');
    expect(drill.status).toBe(0);
    expect(drill.log).toContain('Backup file: whisker-watch-20261209-080000.dump.gpg\n');
    expect(drill.log).toContain('Backup date: 2026-12-09 (UTC)\n');
    expect(drill.log).toContain('Tables to match: 6\n');
    for (const [table, lines] of Object.entries(DATA)) {
      expect(drill.log).toContain(`${table}: ${lines.length} rows, same as the backup\n`);
    }
    for (const line of [
      'Owner, own public.pets (rows:2 on file): rows:2',
      'Owner, own public.daily_check_ins (rows:3 on file): rows:3',
      'Signed-in stranger, public.pets: rows:0',
      'Signed-in stranger, public.daily_check_ins: rows:0',
      'Logged-out visitor, public.pets: denied:is_pet_sitter',
      'Logged-out visitor, public.daily_check_ins: denied:is_pet_owner',
    ]) {
      expect(drill.log).toContain(`${line}\n`);
    }
    expect(drill.log).not.toContain('schema_migrations:');
    expect(drill.log).not.toContain('food_logs:');
    expect(drill.log).toContain('== Restore test complete ==');
    expect(drill.log).not.toContain('backups/');
    expectNoLeaks(drill.log);
  }, timeout);

  it('does the steps in an order that keeps the restore faithful', () => {
    const { calls, reapplied, status } = runDrill();
    expect(status).toBe(0);
    const at = (text) => {
      const index = calls.findIndex((c) => c.includes(text));
      expect(index, `no call containing ${text}`).toBeGreaterThanOrEqual(0);
      return index;
    };
    const order = [
      at('pg_restore -a -L'),
      at('restore/reset-public.sql'),
      at('DELETE FROM auth.'),
      at('-f supabase/migrations/0001_init.sql'),
      at('-f supabase/migrations/0064_later.sql'),
      at('cron.unschedule'),
      at('pg_get_functiondef'),
      at('RETURN NEW;'),
      at('pg_restore --data-only'),
      at('handle_new_user.sql'),
      at('count(*) FROM public."pets"'),
      at('restore/access-check.sql'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(calls.some((c) => c.includes('0003_real_data_import'))).toBe(false);
    // The definition saved from the database is what goes back, not a copy
    // written into the script.
    expect(reapplied.replace(/\r/g, '')).toBe(`${FUNCTION_DEF}\n;\n`);
    expect(calls.join('\n')).not.toContain('INSERT INTO public.profiles');
  }, timeout);

  it('empties every auth table in the backup, newest first, but not its migrations', () => {
    const { calls } = runDrill();
    const emptying = calls.find((c) => c.includes('DELETE FROM auth.'));
    expect([...emptying.matchAll(/DELETE FROM auth\.(\w+);/g)].map((m) => m[1])).toEqual([
      'audit_log_entries',
      'identities',
      'users',
    ]);
  }, timeout);

  it('does not print a backup name it does not recognise', () => {
    const drill = runDrill({ env: { BACKUP_KEY: 'uploads/3f2a1111-account/leaked-photo.jpg' } });
    expect(drill.log).toContain('Backup file: name not recognised, so not shown');
    expectNoLeaks(drill.log);
  }, timeout);
});

describe('restore drill: failures show only step, exit code, class and table', () => {
  const dbError = [
    'DETAIL:  Key (email)=(owner.leak@example.com) already exists.',
    'CONTEXT:  COPY pets, line 1: "Secret Pet 3f2a1111-account/leaked-photo.jpg"',
  ];

  it.each([
    [
      'listing backups',
      { FAIL_TOOL: 'aws', FAIL_MATCH: 'list-objects-v2', FAIL_CODE: '254' },
      `An error occurred (AccessDenied) when calling the ListObjectsV2 operation: ${BACKUP}`,
      ['step="Finding latest backup" exit=254 class=aws_AccessDenied table=none'],
    ],
    [
      'downloading',
      { FAIL_TOOL: 'aws', FAIL_MATCH: 's3 cp' },
      `fatal error: Could not connect to the endpoint URL: "${DB_URL}"`,
      ['step="Downloading" exit=1 class=connection_failed table=none'],
    ],
    [
      'decrypting',
      { FAIL_TOOL: 'gpg', FAIL_CODE: '2' },
      'gpg: decryption failed: Bad session key passphrase-xyz',
      ['step="Decrypting" exit=2 class=decryption_failed table=none'],
    ],
    [
      'reading the backup list',
      { FAIL_TOOL: 'pg_restore', FAIL_MATCH: '-l' },
      'pg_restore: error: input file does not appear to be a valid archive: Secret Pet',
      ['step="Building restore list" exit=1 class=unclassified table=none'],
    ],
    [
      'connecting',
      { FAIL_TOOL: 'psql', FAIL_MATCH: 'reset-public.sql', FAIL_CODE: '2' },
      'psql: error: connection to server at "db.example.invalid" (10.0.0.1), port 5432 failed: FATAL:  password authentication failed for user "hunter2"',
      ['step="Resetting public schema" exit=2 class=authentication_failed table=none'],
    ],
    [
      'a migration',
      { FAIL_TOOL: 'psql', FAIL_MATCH: '0064_later.sql', FAIL_CODE: '3' },
      [
        'psql:supabase/migrations/0064_later.sql:3: ERROR:  23505: duplicate key value violates unique constraint "pets_pkey" on table "pets"',
        ...dbError,
        'LINE 1: insert into public.pets values (\'Secret Pet\')',
      ].join('\n'),
      ['step="Applying 0064_later.sql" exit=3 class=SQLSTATE_23505 table=pets'],
    ],
    [
      'loading the data',
      { FAIL_TOOL: 'pg_restore', FAIL_MATCH: '--data-only' },
      [
        'pg_restore: error: COPY failed for table "pet_sits": ERROR:  new row for relation "pet_sits" violates check constraint "pet_sits_dates_sane"',
        ...dbError,
        'pg_restore: error: could not execute query: ERROR:  insert or update on table "pets" violates foreign key constraint "pets_created_by_fkey"',
        ...dbError,
        'pg_restore: warning: errors ignored on restore: 2',
      ].join('\n'),
      [
        'step="Restoring data" exit=1 class=check_violation table=pet_sits',
        'step="Restoring data" exit=1 class=foreign_key_violation table=pets',
      ],
    ],
    [
      'a table name that is not ours',
      { FAIL_TOOL: 'psql', FAIL_MATCH: 'count(*) FROM', FAIL_CODE: '1' },
      'ERROR:  42P01: relation "public.secretpet" does not exist',
      ['step="Counting restored rows" exit=1 class=SQLSTATE_42P01 table=none'],
    ],
    [
      'reading a table out of the backup',
      { FAIL_TOOL: 'pg_restore', FAIL_MATCH: '-a -L' },
      'pg_restore: error: could not read from input file: Secret Pet',
      ['step="Counting backup rows for auth.users" exit=1 class=unclassified table=none'],
    ],
    [
      'running the access check',
      { FAIL_TOOL: 'psql', FAIL_MATCH: 'access-check.sql', FAIL_CODE: '3' },
      'psql:access-check.sql:40: ERROR:  42501: permission denied to set role "authenticated"',
      ['step="Checking access" exit=3 class=SQLSTATE_42501 table=none'],
    ],
  ])('%s', (_label, env, failStderr, expected) => {
    const drill = runDrill({ env, failStderr });
    expect(drill.status).toBe(Number(env.FAIL_CODE ?? 1));
    expect(drill.stderr.trim().split(/\r?\n/)).toEqual(expected.map((line) => `FAILED: ${line}`));
    expect(drill.log).not.toContain('Restore test complete');
    expect(drill.log).not.toContain('secretpet');
    expect(drill.log).not.toContain('_pkey');
    expectNoLeaks(drill.log);
  }, timeout);
});

describe('restore drill: row counts must equal the backup (FR4)', () => {
  it.each([
    ['fewer rows', { 'public.pets': 2 }, 'public.pets: MISMATCH, backup 3 rows, restored 2'],
    ['more rows', { 'public.daily_check_ins': 5 }, 'public.daily_check_ins: MISMATCH, backup 4 rows, restored 5'],
    ['rows in a table the backup has empty', { 'auth.audit_log_entries': 1 }, 'auth.audit_log_entries: MISMATCH, backup 0 rows, restored 1'],
    ['no count for a table', { 'auth.identities': null }, 'auth.identities: the restored count was missing or not a number'],
    ['something that is not a count', { 'public.pets': 'Secret Pet' }, 'public.pets: the restored count was missing or not a number'],
  ])('fails on %s', (_label, restored, message) => {
    const drill = runDrill({ restored });
    expect(drill.status).toBe(1);
    expect(drill.stderr).toContain(message);
    expect(drill.stderr).toContain('Row counts differ in 1 tables');
    expect(drill.log).not.toContain('Restore test complete');
    expectNoLeaks(drill.log);
  }, timeout);

  const without = (table) =>
    TOC.split('\n').filter((line) => !line.includes(` ${table.replace('.', ' ')} `)).join('\n');

  it.each([
    ...['public.profiles', 'public.pets', 'public.daily_check_ins', 'auth.users'].flatMap((table) => [
      [`${table} is empty`, { data: { [table]: [] } }, `${table} is missing or empty in the backup`],
      [`${table} is not listed`, { toc: without(table) }, `${table} is missing or empty in the backup`],
    ]),
    ['no table data is listed', { toc: '; Archive created at 2026-12-09' }, 'The backup lists no table data'],
    ['a table name is unexpected', { toc: `${TOC}\n4009; 0 108 TABLE DATA public Secret Pet postgres` }, 'table data in an unexpected form'],
    ['the table stream is cut short', { env: { TRUNCATE_TABLE: 'public.pets' } }, 'step="Counting backup rows for public.pets" exit=1'],
  ])('stops before wiping anything when %s', (_label, options, message) => {
    const drill = runDrill(options);
    expect(drill.status).toBe(1);
    expect(drill.stderr).toContain(message);
    expect(drill.calls.filter((c) => c.startsWith('psql') || c.includes('--data-only'))).toEqual([]);
    expect(drill.log).not.toContain('Secret');
    expectNoLeaks(drill.log);
  }, timeout);
});

describe('restore drill: access check on the restored data (FR5)', () => {
  it.each([
    ['a stranger sees a pet', { 'stranger|pets': 'rows:1' }, 'Signed-in stranger, public.pets: WRONG, got rows:1'],
    ['a stranger sees check-ins', { 'stranger|daily_check_ins': 'rows:4' }, 'Signed-in stranger, public.daily_check_ins: WRONG, got rows:4'],
    ['a logged-out visitor sees pets', { 'logged_out|pets': 'rows:3' }, 'Logged-out visitor, public.pets: WRONG, got rows:3'],
    ['a logged-out visitor gets an empty answer, not a refusal', { 'logged_out|daily_check_ins': 'rows:0' }, 'Logged-out visitor, public.daily_check_ins: WRONG, got rows:0'],
    ['a logged-out visitor is refused for another reason', { 'logged_out|pets': 'denied:other' }, 'Logged-out visitor, public.pets: WRONG, got denied:other'],
    ['the owner sees fewer of their pets', { 'owner|pets': 'rows:1' }, 'Owner, own public.pets (rows:2 on file): WRONG, got rows:1'],
    ['the owner sees none of their check-ins', { 'owner|daily_check_ins': 'rows:0' }, 'WRONG, got rows:0'],
    ['no owner was found', { 'owner_total|pets': 'rows:0', 'owner|pets': 'rows:0' }, 'Owner, own public.pets (rows:at least 1 on file): WRONG, got rows:0'],
    ['a result is missing', { 'stranger|pets': null }, 'Signed-in stranger, public.pets: WRONG, got no usable result'],
    ['a result is not a count', { 'owner|pets': 'Secret Pet 3f2a1111-account/leaked-photo.jpg' }, 'WRONG, got no usable result'],
  ])('fails the run when %s', (_label, access, message) => {
    const drill = runDrill({ access });
    expect(drill.status).toBe(1);
    expect(drill.stderr).toContain(message);
    expect(drill.stderr).toContain('The access check failed');
    expect(drill.log).not.toContain('Restore test complete');
    expectNoLeaks(drill.log);
  }, timeout);

  // The SQL itself needs a database; this holds it to the shape the script
  // reads, and to reading only.
  it('access-check.sql asks every question the script checks, and keeps nothing', () => {
    const sql = fs.readFileSync(path.join(HERE, 'access-check.sql'), 'utf8').replace(/--.*$/gm, '');
    const asked = [...sql.matchAll(/'(\w+\|\w+)\|/g)].map((m) => m[1]);
    expect(asked.sort()).toEqual(Object.keys(ACCESS).sort());
    expect(sql.trim()).toMatch(/^begin;[\s\S]*rollback;$/);
    expect(sql).not.toMatch(/\b(commit|insert|update|delete|truncate|drop)\b/i);
  });
});

describe('restore drill: target guard', () => {
  it.each([
    ['another database', { RESTORE_TEST_ALLOW_TARGET: 'otherrefabcdefghijkl' }, 'does not reference the expected scratch project'],
    ['no allowed target', { RESTORE_TEST_ALLOW_TARGET: '' }, 'RESTORE_TEST_ALLOW_TARGET is not set'],
  ])('refuses %s before running any tool', (_label, env, message) => {
    const drill = runDrill({ env });
    expect(drill.status).toBe(1);
    expect(drill.stderr).toContain(message);
    expect(drill.calls).toEqual([]);
    expect(drill.log).not.toContain('otherref');
    expectNoLeaks(drill.log);
  }, timeout);
});

// The guard on its own. The value goes in through the environment so the
// shell can't glob or rewrite it on the way.
function runGuard(value, env = {}) {
  const run = spawnSync(
    BASH,
    ['-c', 'source "$1"; require_scratch_target "$GUARD_VALUE" TARGET; echo accepted', '_', GUARD],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...NO_PG_ENV,
        RESTORE_TEST_ALLOW_TARGET: REF,
        GUARD_VALUE: value,
        ...env,
      },
    },
  );
  return { status: run.status, log: `${run.stdout}\n${run.stderr}` };
}

const DIRECT = `db.${REF}.supabase.co`;
const OTHER = 'otherrefabcdefghijkl';

describe('restore target guard: accepted shapes', () => {
  it.each([
    ['session pooler', DB_URL],
    ['postgres:// and no port', `postgres://postgres.${REF}:hunter2@${HOST}/postgres`],
    ['transaction pooler port', `postgresql://postgres.${REF}:hunter2@${HOST}:6543/postgres`],
    ['direct connection', `postgresql://postgres:hunter2@${DIRECT}:5432/postgres`],
    ['an encoded password', `postgresql://postgres.${REF}:a%40b%2Fc%3Fd@${HOST}:5432/postgres`],
    ['punctuation libpq keeps in a password', `postgresql://postgres.${REF}:a:b?c#d=e&f@${HOST}/postgres`],
    ['project URL', `https://${REF}.supabase.co`],
    ['project URL with a slash', `https://${REF}.supabase.co/`],
  ])('accepts %s', (_label, value) => {
    const run = runGuard(value);
    expect(run.log.trim()).toBe('accepted');
    expect(run.status).toBe(0);
  }, timeout);
});

describe('restore target guard: refused shapes', () => {
  it.each([
    ['an empty value', ''],
    ['the bare ref', REF],
    ['the ref as the path on another host', `postgresql://postgres:pw@db.attacker.example/${REF}`],
    ['the pooler user on another host', `postgresql://postgres.${REF}:pw@db.attacker.example:5432/postgres`],
    ['the ref in the password', `postgresql://postgres.${OTHER}:${REF}@${HOST}/postgres`],
    ['another project, pooler', `postgresql://postgres.${OTHER}:pw@${HOST}/postgres`],
    ['another project, direct', `postgresql://postgres:pw@db.${OTHER}.supabase.co/postgres`],
    ['a longer ref', `postgresql://postgres.${REF}x:pw@${HOST}/postgres`],
    ['a lookalike pooler host', `postgresql://postgres.${REF}:pw@${HOST}.attacker.example/postgres`],
    ['a lookalike direct host', `postgresql://postgres:pw@${DIRECT}.attacker.example/postgres`],
    ['no pooler subdomain', `postgresql://postgres.${REF}:pw@evilpooler.supabase.com/postgres`],
    ['another role', `postgresql://admin.${REF}:pw@${HOST}/postgres`],
    ['another database', `postgresql://postgres.${REF}:pw@${HOST}/other`],
    ['no database', `postgresql://postgres.${REF}:pw@${HOST}:5432`],
    ['another port', `postgresql://postgres.${REF}:pw@${HOST}:1234/postgres`],
    ['no password', `postgresql://postgres.${REF}@${HOST}/postgres`],
    ['an unencoded @ in the password', `postgresql://postgres.${REF}:pw@attacker.example@${HOST}/postgres`],
    ['an unencoded / in the password', `postgresql://postgres.${REF}:pw/x@${HOST}/postgres`],
    ['a second host', `postgresql://postgres.${REF}:pw@${HOST},attacker.example/postgres`],
    ['a first host', `postgresql://postgres.${REF}:pw@attacker.example,${HOST}/postgres`],
    ['an encoded host', `postgresql://postgres.${REF}:pw@attacker.example%2C${HOST}/postgres`],
    ['a host override', `${DB_URL}?host=attacker.example`],
    ['a user override', `${DB_URL}?user=postgres.${OTHER}`],
    ['a database override', `${DB_URL}?dbname=postgresql://attacker.example/x`],
    ['any query string', `${DB_URL}?sslmode=require`],
    ['a trailing line', `${DB_URL}\nhost=attacker.example`],
    ['key=value form', `host=attacker.example user=postgres.${REF} dbname=postgres`],
    ['an http project URL', `http://${REF}.supabase.co`],
    ['another project URL', `https://${OTHER}.supabase.co`],
    ['a lookalike project URL', `https://${REF}.supabase.co.attacker.example`],
    ['a project URL with a path', `https://attacker.example/${REF}.supabase.co`],
    ['a project URL with a user', `https://${REF}.supabase.co@attacker.example`],
  ])('refuses %s without printing it', (_label, value) => {
    const run = runGuard(value);
    expect(run.status).toBe(1);
    expect(run.log).toContain('TARGET does not reference the expected scratch project');
    expect(run.log).not.toContain('accepted\n');
    for (const secret of [REF, OTHER, 'attacker', 'postgresql://', 'hunter2']) {
      expect(run.log).not.toContain(secret);
    }
  }, timeout);

  it.each([
    ['too short', 'supabase'],
    ['a pattern', '.*'],
    ['uppercase', REF.toUpperCase()],
    ['too long', `${REF}x`],
  ])('refuses an allowed ref that is %s', (_label, ref) => {
    const run = runGuard(DB_URL, { RESTORE_TEST_ALLOW_TARGET: ref });
    expect(run.status).toBe(1);
    expect(run.log).toContain('RESTORE_TEST_ALLOW_TARGET is not a project ref');
  }, timeout);

  it.each(Object.keys(NO_PG_ENV))('refuses when %s is set, without printing it', (name) => {
    const run = runGuard(DB_URL, { [name]: 'attacker.example' });
    expect(run.status).toBe(1);
    expect(run.log).toContain(`${name} is set`);
    expect(run.log).not.toContain('attacker');
  }, timeout);
});

describe('restore drill: files', () => {
  it("gives the emptied public schema a new project's default permissions back", () => {
    const sql = fs.readFileSync(path.join(HERE, 'reset-public.sql'), 'utf8');
    for (const kind of ['tables', 'functions', 'sequences']) {
      expect(sql).toMatch(
        new RegExp(
          `in schema public\\s+grant all on ${kind} to postgres, anon, authenticated, service_role;`,
        ),
      );
    }
    expect(sql).toMatch(/for role postgres\s+grant execute on functions to public;/);
  });

  it('never calls a tool outside quiet(), and never traces commands', () => {
    const script = fs.readFileSync(path.resolve(HERE, '../restore-test.sh'), 'utf8');
    // The one function that pipes pg_restore into a counter runs through quiet()
    // like the rest.
    const rest = script.replace(/^count_backup_rows\(\) \{[\s\S]*?^\}/m, '');
    expect(rest).not.toBe(script);
    expect(rest.match(/count_backup_rows/g)).toHaveLength(1);
    expect(rest).toMatch(/^\s*quiet "[^"]*" count_backup_rows$/m);
    expect(rest).not.toMatch(/^\s*(psql|pg_restore|gpg|aws)\s/m);
    expect(script).not.toMatch(/\$\((psql|pg_restore|gpg|aws)\s/);
    expect(script).not.toMatch(/^\s*set -[a-z]*x/m);
  });
});

// Spec 0094 (FR2, AC2): the real scripts/restore-wipe.sh against stand-in psql
// and curl.
const WIPE = slashes(path.resolve(HERE, '../restore-wipe.sh'));
const API_URL = `https://${REF}.supabase.co`;
const KEY = 'sb_secret_do-not-print';

const WIPE_STUB = `#!/usr/bin/env bash
tool="\${0##*/}"
args=$(printf '%s ' "$@" | tr '\\n' ' ')
printf '%s %s\\n' "$tool" "$args" >>"$STUB_DIR/calls.log"

if [ "$tool" = "\${FAIL_TOOL:-}" ] && [[ "$args" == *"\${FAIL_MATCH:-}"* ]]; then
  cat "$STUB_DIR/noise"
  cat "$STUB_DIR/noise" >&2
  exit "\${FAIL_CODE:-1}"
fi

cat "$STUB_DIR/noise" >&2
if [ "$tool" = curl ]; then
  while [ $# -gt 0 ]; do
    case "$1" in
      -H) [[ "$2" == @* ]] && cp "\${2#@}" "$STUB_DIR/headers.sent" ;;
      --data-binary) cat "\${2#@}" >>"$STUB_DIR/bodies"; echo >>"$STUB_DIR/bodies" ;;
    esac
    shift
  done
  cat "$STUB_DIR/noise"
  exit 0
fi
case "$args" in
  *to_jsonb*) cat "$STUB_DIR/files" ;;
  *query_to_xml*) cat "$STUB_DIR/left" ;;
  *) cat "$STUB_DIR/noise" ;;
esac
exit 0
`;

const EMPTY = ['auth.users|0', 'auth.audit_log_entries|0', 'public.pets|0', 'storage.objects|0'];

const fileLines = (count, bucket = 'uploads') =>
  Array.from(
    { length: count },
    (_, i) => `${bucket}\t"3f2a1111-account/leaked-photo-${i}.jpg"`,
  );

function runWipe({ env = {}, files = [], left = EMPTY } = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-wipe-'));
  made.push(bin);
  for (const tool of ['psql', 'curl']) {
    fs.writeFileSync(path.join(bin, tool), WIPE_STUB, { mode: 0o755 });
  }
  const write = (name, lines) =>
    fs.writeFileSync(path.join(bin, name), lines.map((line) => `${line}\n`).join(''));
  write('noise', [NOISE, KEY]);
  write('files', files);
  write('left', left);

  const run = spawnSync(
    BASH,
    ['-c', 'PATH="$(cd "$1" && pwd):$PATH" exec bash "$2"', '_', slashes(bin), WIPE],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...NO_PG_ENV,
        STUB_DIR: slashes(bin),
        RESTORE_TEST_DB_URL: DB_URL,
        RESTORE_TEST_ALLOW_TARGET: REF,
        SCRATCH_SUPABASE_URL: API_URL,
        SCRATCH_SUPABASE_SECRET_KEY: KEY,
        ...env,
      },
    },
  );
  const read = (name) => {
    const file = path.join(bin, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  return {
    status: run.status,
    stderr: run.stderr,
    log: `${run.stdout}\n${run.stderr}`,
    calls: read('calls.log').split('\n').filter(Boolean),
    bodies: read('bodies').split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    headers: read('headers.sent'),
  };
}

function expectCleanLog(log) {
  expectNoLeaks(log);
  for (const secret of [KEY, 'leaked-photo', '3f2a1111']) expect(log).not.toContain(secret);
}

// Every wiping step, in order, ending with the check.
const WIPE_STEPS = [
  'pg_terminate_backend',
  'cron.unschedule',
  'to_jsonb(name)',
  'CREATE SCHEMA IF NOT EXISTS public',
  'restore/reset-public.sql',
  'DELETE FROM auth.%I',
  'query_to_xml',
];

describe('restore wipe: a passing run', () => {
  it('works on an empty project without a URL or key', () => {
    const wipe = runWipe({ env: { SCRATCH_SUPABASE_URL: '', SCRATCH_SUPABASE_SECRET_KEY: '' } });
    expect(wipe.stderr).toBe('');
    expect(wipe.status).toBe(0);
    for (const line of ['Files found: 0', 'Users: 0', 'Pets: 0', 'Files: 0']) {
      expect(wipe.log).toContain(`${line}\n`);
    }
    expect(wipe.log).toContain('Auth data tables checked: 2\n');
    expect(wipe.log).toContain('== Wipe complete ==');
    expect(wipe.calls.filter((c) => c.startsWith('curl'))).toEqual([]);
    expectCleanLog(wipe.log);
  }, timeout);

  it('runs every step in order and keeps what the next drill needs', () => {
    const { calls } = runWipe();
    const order = WIPE_STEPS.map((step) => calls.findIndex((c) => c.includes(step)));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const emptying = calls.find((c) => c.includes('DELETE FROM auth.%I'));
    expect(emptying).toContain("tablename <> 'schema_migrations'");
    const ending = calls.find((c) => c.includes('pg_terminate_backend'));
    expect(ending).toContain('usename = current_user');
    expect(ending).toContain('pid <> pg_backend_pid()');
    expect(calls.join('\n')).not.toMatch(/deploy_markers|DELETE FROM storage|TRUNCATE/i);
  }, timeout);

  it('deletes files through the Storage API, 100 at a time, per bucket', () => {
    const wipe = runWipe({ files: [...fileLines(2, 'other'), ...fileLines(250)] });
    expect(wipe.status).toBe(0);
    expect(wipe.log).toContain('Files found: 252\n');
    const sent = wipe.calls.filter((c) => c.startsWith('curl'));
    expect(sent.map((c) => c.trim().split(' ').pop())).toEqual([
      `${API_URL}/storage/v1/object/other`,
      `${API_URL}/storage/v1/object/uploads`,
      `${API_URL}/storage/v1/object/uploads`,
      `${API_URL}/storage/v1/object/uploads`,
    ]);
    expect(wipe.bodies.map((body) => body.prefixes.length)).toEqual([2, 100, 100, 50]);
    expect(new Set(wipe.bodies.slice(1).flatMap((body) => body.prefixes)).size).toBe(250);
    // The key reaches the request, but through a file, never the command line.
    expect(wipe.headers).toContain(`apikey: ${KEY}`);
    expect(wipe.calls.join('\n')).not.toContain(KEY);
    expectCleanLog(wipe.log);
  }, timeout);

  it('sends awkward file names to the Storage API unchanged', () => {
    const names = [
      'leaked photo (1).jpg',
      'leaked "quoted" \\ back.pdf',
      'leaked\ttab\nnewline.png',
      'leaked-été-\u{1F436}.png',
      "leaked $(id) `id` '; --.jpg",
      'sub/leaked],{.png',
    ];
    // One line per file, as psql prints bucket_id, a tab and to_jsonb(name).
    const wipe = runWipe({ files: names.map((name) => `uploads\t${JSON.stringify(name)}`) });
    expect(wipe.status).toBe(0);
    expect(wipe.bodies).toEqual([{ prefixes: names }]);
    expectCleanLog(wipe.log);
  }, timeout);
});

describe('restore wipe: failures', () => {
  it.each([
    ['users', 'auth.users|2'],
    ['audit log rows', 'auth.audit_log_entries|7'],
    ['pets', 'public.pets|1'],
    ['files', 'storage.objects|3'],
  ])('fails when %s are left behind', (_label, line) => {
    const [name, count] = line.split('|');
    const left = EMPTY.map((row) => (row.startsWith(`${name}|`) ? line : row));
    const wipe = runWipe({ left });
    expect(wipe.status).toBe(1);
    expect(wipe.stderr).toContain(`Left behind: ${name} has ${count} rows`);
    expect(wipe.log).not.toContain('Wipe complete');
    expectCleanLog(wipe.log);
  }, timeout);

  it.each([
    ['nothing', []],
    ['only auth tables', ['auth.users|0']],
    ['something that is not a count', [...EMPTY, 'owner.leak@example.com']],
  ])('fails when the check returns %s', (_label, left) => {
    const wipe = runWipe({ left });
    expect(wipe.status).toBe(1);
    expect(wipe.log).not.toContain('Wipe complete');
    expectCleanLog(wipe.log);
  }, timeout);

  it.each(['SCRATCH_SUPABASE_SECRET_KEY', 'SCRATCH_SUPABASE_URL'])(
    'fails when there are files and no %s, and still wipes the database',
    (name) => {
      const wipe = runWipe({ env: { [name]: '' }, files: fileLines(1) });
      expect(wipe.status).toBe(1);
      expect(wipe.stderr).toContain('are needed while files remain');
      expect(wipe.calls.filter((c) => c.startsWith('curl'))).toEqual([]);
      for (const step of WIPE_STEPS) expect(wipe.calls.join('\n')).toContain(step);
      expectCleanLog(wipe.log);
    },
    timeout,
  );

  it.each([
    ['Ending other database sessions', 'psql', 'pg_terminate_backend'],
    ['Unscheduling database jobs', 'psql', 'cron.unschedule'],
    ['Listing files', 'psql', 'to_jsonb'],
    ['Deleting files', 'curl', ''],
    ['Restoring a missing public schema', 'psql', 'CREATE SCHEMA'],
    ['Resetting public schema', 'psql', 'reset-public.sql'],
    ['Emptying auth tables', 'psql', 'DELETE FROM auth'],
    ['Checking nothing is left', 'psql', 'query_to_xml'],
  ])('carries on and exits non-zero when "%s" fails', (step, tool, match) => {
    const wipe = runWipe({
      env: { FAIL_TOOL: tool, FAIL_MATCH: match, FAIL_CODE: '3' },
      files: fileLines(1),
    });
    expect(wipe.status).toBe(1);
    expect(wipe.stderr).toContain(`FAILED: step="${step}" exit=3 class=`);
    for (const later of WIPE_STEPS) expect(wipe.calls.join('\n')).toContain(later);
    expectCleanLog(wipe.log);
  }, timeout);
});

describe('restore wipe: target guard', () => {
  it.each([
    ['another database', { RESTORE_TEST_DB_URL: DB_URL.replace(REF, 'otherrefabcdefghijkl') }],
    ['no allowed target', { RESTORE_TEST_ALLOW_TARGET: '' }],
    ['another project URL', { SCRATCH_SUPABASE_URL: 'https://otherrefabcdefghijkl.supabase.co' }],
    ['a lookalike URL', { SCRATCH_SUPABASE_URL: `${API_URL}.attacker.example` }],
    ['a database string as the project URL', { SCRATCH_SUPABASE_URL: DB_URL }],
  ])('refuses %s before running any tool', (_label, env) => {
    const wipe = runWipe({ env, files: fileLines(1) });
    expect(wipe.status).toBe(1);
    expect(wipe.calls).toEqual([]);
    expect(wipe.log).not.toContain('otherref');
    expect(wipe.log).not.toContain('attacker');
    expectCleanLog(wipe.log);
  }, timeout);

  it('never calls a tool outside quiet(), and never traces commands', () => {
    const script = fs.readFileSync(path.resolve(HERE, '../restore-wipe.sh'), 'utf8');
    expect(script).not.toMatch(/^\s*(psql|curl)\s/m);
    expect(script).not.toMatch(/\$\((psql|curl)\s/);
    expect(script).not.toMatch(/^\s*set -[a-z]*x/m);
  });
});
