#!/usr/bin/env node
// Builds a throwaway local Supabase from this commit alone (spec 0093, FR3).
// Needs Docker, so it runs on GitHub Actions.
//
//   node scripts/ci-backend/replay.mjs build <workdir>  copy, start, apply all
//   node scripts/ci-backend/replay.mjs apply <workdir>  apply pending migrations
//   node scripts/ci-backend/replay.mjs stop  <workdir>  destroy it
//
// <workdir> is a temporary folder. The repo's migrations and config.toml are
// only ever copied, never edited.
//
// An empty database can't take the migrations in one go: some load data for
// accounts that must already exist, and some refuse to run until a deploy
// marker is set. So they're applied in stages (STAGES below), with CI-only
// stand-in accounts and markers in between. Each stage goes through the
// Supabase CLI, so the migration history is recorded.
//
// The repo is public and old migrations hold real personal data, so CLI and
// database output is never printed as is: see summarizeFailure().

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = 'supabase@2.109.1';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_SUPABASE = path.resolve(SCRIPT_DIR, '../../supabase');
// The local stack's fixed, public default address. Never a hosted project.
const DB_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

// Services nothing here calls.
const EXCLUDED_SERVICES = [
  'realtime',
  'imgproxy',
  'inbucket',
  'meta',
  'studio',
  'analytics',
  'vector',
];

// The user ids written into 0003, 0007 and 0027.
const FIRST_ACCOUNT = 'faa3b477-0406-4b8c-9821-c40388c59712';
const SECOND_ACCOUNT = 'fa875b03-2788-47cf-b0a7-75bc86783a21';

// Migrations whose own text is personal data: only the error code is shown.
const DATA_MIGRATIONS = ['0003', '0007', '0027'];

function createStandIn(id, n) {
  return `insert into auth.users (id, aud, role, email)
    values ('${id}', 'authenticated', 'authenticated', 'ci-stand-in-${n}@example.invalid');`;
}

function deleteStandIn(id) {
  return `delete from auth.users where id = '${id}';`;
}

// Same snippet as the gated migrations' headers.
function setMarker(key) {
  return `create schema if not exists private;
    create table if not exists private.deploy_markers (key text primary key, created_at timestamptz not null default now());
    revoke all on schema private from anon, authenticated;
    revoke all on private.deploy_markers from anon, authenticated;
    insert into private.deploy_markers (key) values ('${key}') on conflict do nothing;`;
}

// Apply every migration numbered up to `through`, then run `then`.
export const STAGES = [
  { through: '0002', then: createStandIn(FIRST_ACCOUNT, 1) },
  // The first account was really deleted before 0007 re-inserted its pets
  // (same ids) under a new one.
  { through: '0006', then: deleteStandIn(FIRST_ACCOUNT) + createStandIn(SECOND_ACCOUNT, 2) },
  // Without this, 0055 refuses: 0007's pets hold old photo links.
  { through: '0027', then: deleteStandIn(SECOND_ACCOUNT) },
  { through: '0054', then: setMarker('spec_0071_frontend_live') }, // 0055
  { through: '0060', then: setMarker('spec_0081_frontend_live') }, // 0061
  { through: '0062', then: setMarker('spec_0085_frontend_live') }, // 0063
  { through: '0063', then: setMarker('spec_0086_frontend_live') }, // 0064
  { through: null, then: null },
];

export function migrationNumber(file) {
  return file.split('_')[0];
}

// Splits the migration file names into one list per stage.
export function planStages(files, stages = STAGES) {
  let rest = [...files].sort();
  return stages.map((stage) => {
    const mine = rest.filter(
      (f) => stage.through === null || migrationNumber(f) <= stage.through,
    );
    rest = rest.filter((f) => !mine.includes(f));
    return { ...stage, files: mine };
  });
}

// While 0003..0027 run, the database holds personal data, so a quoted value
// is kept only if it looks like a table or column name.
function redactValues(line) {
  return line.replace(/(["'])(.*?)\1/g, (match, quote, inner) =>
    /^[a-z_][a-z0-9_.]*$/.test(inner) ? match : `${quote}[hidden]${quote}`,
  );
}

// The last migration the CLI said it was applying.
export function failedMigration(cliOutput) {
  return [...cliOutput.matchAll(/Applying migration (\S+?\.sql)/g)].at(-1)?.[1];
}

// What may be said about a failed run: which migration, and the database's
// one-line error. CLI 2.109.1 reports only "Failed to execute statement" and
// the statement itself, so nothing from its output is printed except the file
// name. The error comes from replayFailure()'s psql output, and only its
// ERROR line: never the statement, DETAIL or CONTEXT (all can hold rows).
export function summarizeFailure(cliOutput, stageFiles = [], psqlOutput = '') {
  const failed = failedMigration(cliOutput);
  const lines = [`Failed migration: ${failed ?? 'not identified'}`];
  const suspects = failed ? [failed] : stageFiles;
  const isData = suspects.some((f) => DATA_MIGRATIONS.includes(migrationNumber(f)));
  const holdsData = suspects.some((f) => {
    const n = migrationNumber(f);
    return n >= '0003' && n <= '0027';
  });

  const found = psqlOutput.match(/^(?:psql:.*?:\d+: )?(ERROR: +([0-9A-Z]{5}): [^\r\n]*)/m);
  if (isData) {
    const constraint = found?.[1].match(/constraint "([a-z0-9_]+)"/)?.[1];
    lines.push(`SQLSTATE: ${found?.[2] ?? 'unknown'}`);
    if (constraint) lines.push(`Constraint: ${constraint}`);
  } else if (found) {
    lines.push((holdsData ? redactValues(found[1]) : found[1]).trim().slice(0, 300));
  } else {
    lines.push('No database error line found.');
  }
  return lines.join('\n');
}

function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, DO_NOT_TRACK: '1' },
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  return { ok: result.status === 0, status: result.status, output, stdout: result.stdout ?? '' };
}

function supabase(workdir, args) {
  return run('npx', ['--yes', CLI, ...args, '--workdir', workdir]);
}

function sql(statement) {
  const result = run('psql', [DB_URL, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', statement]);
  if (!result.ok) {
    const error = result.output.split(/\r?\n/).find((l) => /ERROR:/.test(l));
    throw new Error(`A CI setup statement failed: ${error ? redactValues(error) : `psql exit ${result.status}`}`);
  }
  return result.stdout.trim();
}

function migrationFiles(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
}

// The temporary copy: functions, CI config, dummy settings, no migrations yet.
function prepare(workdir) {
  const target = path.join(workdir, 'supabase');
  fs.rmSync(workdir, { recursive: true, force: true });
  fs.mkdirSync(path.join(target, 'migrations'), { recursive: true });
  fs.cpSync(path.join(REPO_SUPABASE, 'functions'), path.join(target, 'functions'), {
    recursive: true,
    filter: (source) => !path.basename(source).startsWith('.env'),
  });
  const template = fs.readFileSync(path.join(SCRIPT_DIR, 'config.template.toml'), 'utf8');
  const repoConfig = fs.readFileSync(path.join(REPO_SUPABASE, 'config.toml'), 'utf8');
  fs.writeFileSync(path.join(target, 'config.toml'), `${template}\n${repoConfig}`);
  // Dummies only. No Resend, Anthropic or Sentry keys. The Turnstile value is
  // Cloudflare's published "always passes" test secret.
  fs.writeFileSync(
    path.join(target, 'functions', '.env'),
    [
      'TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA',
      `RESEND_WEBHOOK_SECRET=whsec_${randomBytes(24).toString('base64')}`,
      'APP_URL=http://localhost:5173',
      'CORS_ALLOWED_ORIGINS=http://localhost:5173',
      '',
    ].join('\n'),
  );
}

function copyMigrations(workdir, files) {
  for (const file of files) {
    fs.copyFileSync(
      path.join(REPO_SUPABASE, 'migrations', file),
      path.join(workdir, 'supabase', 'migrations', file),
    );
  }
}

// Runs the failed migration again through psql, only to learn the database's
// error, then rolls it back. The output goes to summarizeFailure(), never
// straight to the log.
function replayFailure(workdir, file) {
  const migration = path.join(workdir, 'supabase', 'migrations', file);
  return run('psql', [
    DB_URL, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
    '-c', 'begin', '-f', migration, '-c', 'rollback',
  ]).output;
}

// Applies whatever is pending in the temporary copy.
function apply(workdir, files = []) {
  const result = supabase(workdir, ['migration', 'up', '--local']);
  if (result.ok) return;
  const failed = failedMigration(result.output);
  const psqlOutput = failed ? replayFailure(workdir, failed) : '';
  throw new Error(summarizeFailure(result.output, files, psqlOutput));
}

function build(workdir) {
  prepare(workdir);
  const plan = planStages(migrationFiles(path.join(REPO_SUPABASE, 'migrations')));

  const [first, ...later] = plan;
  copyMigrations(workdir, first.files);
  console.log(`Starting Supabase with ${first.files.length} migrations...`);
  const started = supabase(workdir, ['start', '-x', EXCLUDED_SERVICES.join(',')]);
  if (!started.ok) {
    // Only schema migrations have run at this point, so the end of the log
    // holds no personal data.
    const tail = started.output.trim().split(/\r?\n/).slice(-30).join('\n');
    throw new Error(`supabase start failed:\n${tail}`);
  }
  sql(first.then);

  for (const stage of later) {
    copyMigrations(workdir, stage.files);
    if (stage.files.length > 0) {
      console.log(`Applying ${stage.files[0]} .. ${stage.files.at(-1)}`);
      apply(workdir, stage.files);
    }
    if (stage.then) sql(stage.then);
  }

  sql("notify pgrst, 'reload schema';");

  const total = plan.reduce((n, stage) => n + stage.files.length, 0);
  const recorded = Number(sql('select count(*) from supabase_migrations.schema_migrations;'));
  const leftover = Number(
    sql('select (select count(*) from auth.users) + (select count(*) from public.pets);'),
  );
  console.log(`Migrations recorded: ${recorded} of ${total}`);
  if (recorded !== total) throw new Error('The migration history is incomplete.');
  if (leftover !== 0) throw new Error('Accounts or pets are left in the throwaway database.');
  console.log('OK: every migration applied; no accounts or pets left.');
}

function main([command, dir]) {
  if (!['build', 'apply', 'stop'].includes(command) || !dir) {
    throw new Error('Usage: replay.mjs build|apply|stop <workdir>');
  }
  const workdir = path.resolve(dir);
  const relative = path.relative(path.resolve(REPO_SUPABASE, '..'), workdir);
  // build deletes <workdir> first, so it must be outside the repo and not a
  // folder holding it.
  if (!relative.startsWith('..') || /^\.\.([\\/]\.\.)*$/.test(relative)) {
    throw new Error('<workdir> must be a temporary folder outside the repo.');
  }
  if (command === 'build') build(workdir);
  if (command === 'apply') {
    apply(workdir);
    console.log('OK: pending migrations applied.');
  }
  if (command === 'stop') {
    if (!supabase(workdir, ['stop', '--no-backup']).ok) throw new Error('supabase stop failed.');
    console.log('Throwaway backend destroyed.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}
