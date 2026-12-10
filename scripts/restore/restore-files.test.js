// @vitest-environment node
// Spec 0094 (FR7-FR10; AC1, AC5-AC7): runs scripts/restore-files.mjs with
// stand-in psql, aws and Supabase. Only the target guard (guard.sh) is real.
// No database, R2 or network.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runFileDrill } from '../restore-files.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, '../restore-files.mjs');

// On Windows a plain "bash" can be WSL's; use the one that comes with Git.
const BASH =
  process.platform === 'win32'
    ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../..', 'bin/bash.exe')
    : 'bash';

const REF = 'scratchrefabcdefghij';
const API = `https://${REF}.supabase.co`;
const DB_URL = `postgresql://postgres.${REF}:hunter2@aws-0-example.pooler.supabase.com:5432/postgres`;
const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER_TEST = '22222222-2222-4222-8222-222222222222';
const REAL_USER = '99999999-9999-4999-8999-999999999999';
const STRANGER = '33333333-3333-4333-8333-333333333333';
const SECRET = 'sb_secret_do-not-print';
const PUBLISHABLE = 'sb_publishable_do-not-print';

const ENV = {
  RESTORE_TEST_DB_URL: DB_URL,
  RESTORE_TEST_ALLOW_TARGET: REF,
  SCRATCH_SUPABASE_URL: API,
  SCRATCH_SUPABASE_SECRET_KEY: SECRET,
  SCRATCH_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
  R2_ACCOUNT_ID: 'r2accountid',
  R2_STORAGE_ACCESS_KEY_ID: 'r2-key-id',
  R2_STORAGE_SECRET_ACCESS_KEY: 'r2-secret-key',
  R2_STORAGE_BUCKET_NAME: 'private-bucket-name',
  // libpq's own variables, cleared so the machine running the tests can't matter.
  PGHOST: '',
  PGHOSTADDR: '',
  PGPORT: '',
  PGUSER: '',
  PGDATABASE: '',
  PGSERVICE: '',
  PGSERVICEFILE: '',
};

const PHOTO = `uploads/${OWNER}/leaked-photo.jpg`;
const DOCUMENT = `uploads/${OWNER}/leaked scan.pdf`;
const EXTRA = `uploads/${OTHER_TEST}/leaked-labs.csv`;
const DELETED = `deleted/uploads/${OWNER}/leaked-old.png`;
const BACKUP = {
  [PHOTO]: Buffer.from('ffd8ff00aa', 'hex'),
  [DOCUMENT]: Buffer.from('%PDF-1.4 private'),
  [EXTRA]: Buffer.from('bun,12'),
  [DELETED]: Buffer.from('89504e470d0a1a0a11', 'hex'),
  // A real person's files and the shared demo photos: never to be touched.
  [`uploads/${REAL_USER}/real.jpg`]: Buffer.from('real'),
  [`deleted/uploads/${REAL_USER}/real-old.jpg`]: Buffer.from('real'),
  'uploads/shared/maple.jpg': Buffer.from('shared'),
};

// Everything that must never reach the log.
const LEAKS = [
  OWNER, OTHER_TEST, REAL_USER, STRANGER, 'leaked', 'owner.leak', 'other.leak', '@example.com',
  REF, 'supabase.co', 'postgresql://', 'hunter2', SECRET, PUBLISHABLE, 'sb_', 'r2accountid',
  'r2-key-id', 'r2-secret-key', 'private-bucket-name', 'token-', 'PRIVATE',
];

const expectNoLeaks = (log) => {
  for (const secret of LEAKS) expect(log).not.toContain(secret);
};

// A stand-in for the whole outside world. `options` change one thing each.
async function run({ env = {}, backup = BACKUP, ...options } = {}) {
  const commands = [];
  const requests = [];
  const lines = [];
  const stored = new Map();
  const users = new Map();

  const rows = {
    accounts: options.accounts ?? [
      { id: OWNER, email: 'owner.leak@example.com' },
      { id: OTHER_TEST, email: 'other.leak@example.com' },
    ],
    photos: options.photos ?? [PHOTO.slice('uploads/'.length), `${REAL_USER}/real.jpg`],
    documents: options.documents ?? [DOCUMENT.slice('uploads/'.length)],
  };

  const exec = (command, args, childEnv) => {
    if (command === BASH) {
      const real = spawnSync(command, args, { env: { ...process.env, ...childEnv }, encoding: 'utf8' });
      return { status: real.status, stdout: real.stdout };
    }
    commands.push({ command, args, env: childEnv });
    if (options.failTool === command || options.failTool === args[1]) {
      return { status: 3, stdout: 'PRIVATE owner.leak@example.com' };
    }
    if (command === 'psql') {
      const sql = args.at(-1);
      const answer = sql.includes('account_type') ? rows.accounts
        : sql.includes('photo_path') ? rows.photos : rows.documents;
      return { status: 0, stdout: `${JSON.stringify(answer)}\n` };
    }
    const flag = (name) => args[args.indexOf(name) + 1];
    if (args[1] === 'list-objects-v2') {
      const keys = options.listing?.(flag('--prefix'))
        ?? Object.keys(backup).filter((key) => key.startsWith(flag('--prefix')));
      const contents = keys.map((key) => ({ Key: key, LastModified: '2026-12-01T00:00:00Z' }));
      // aws prints nothing at all for an empty listing.
      return { status: 0, stdout: contents.length ? JSON.stringify({ Contents: contents }) : '' };
    }
    const key = flag('--key');
    fs.writeFileSync(args[args.indexOf('--key') + 2], backup[key]);
    return { status: 0, stdout: JSON.stringify({ ContentType: 'binary/octet-stream' }) };
  };

  const reply = (status, body) =>
    new Response(Buffer.isBuffer(body) ? body : JSON.stringify(body), { status });
  const notFound = () => reply(400, { statusCode: '404', error: 'not_found', message: 'Object not found' });

  const fetchImpl = async (url, init) => {
    expect(url.startsWith(`${API}/`)).toBe(true);
    const route = url.slice(API.length);
    const token = init.headers.Authorization.replace('Bearer ', '');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    requests.push({ method: init.method, route, token, headers: init.headers });
    if (options.throwOn && route.includes(options.throwOn)) {
      throw new TypeError(`PRIVATE fetch failed ${url} owner.leak@example.com ${token}`);
    }
    if (options.status?.[0] && route.includes(options.status[0])) {
      return reply(options.status[1], { message: `PRIVATE ${route}` });
    }
    if (route === '/storage/v1/bucket/uploads') return reply(200, { public: options.publicBucket ?? false });
    if (route === '/auth/v1/admin/generate_link') {
      return reply(200, { hashed_token: `hash:${body.email}`, verification_type: 'magiclink' });
    }
    if (route === '/auth/v1/verify') {
      const email = body.token_hash.slice('hash:'.length);
      const known = [...rows.accounts, ...[...users].map(([id, e]) => ({ id, email: e }))];
      const account = known.find((a) => a.email === email);
      return reply(200, { access_token: `token-${account.id}` });
    }
    if (route === '/auth/v1/admin/users') {
      users.set(STRANGER, body.email);
      return reply(200, { id: STRANGER });
    }
    if (route.startsWith('/auth/v1/admin/users/')) {
      users.delete(route.split('/').pop());
      return reply(200, {});
    }
    if (route.startsWith('/storage/v1/object/sign/uploads/')) {
      if (init.method === 'GET') {
        const file = route.slice('/storage/v1/object/sign/uploads/'.length).split('?')[0];
        return reply(200, stored.get(decodeURIComponent(file)));
      }
      const file = decodeURIComponent(route.slice('/storage/v1/object/sign/uploads/'.length));
      const who = token === PUBLISHABLE ? 'loggedOut' : token === `token-${STRANGER}` ? 'stranger' : 'owner';
      const allowed = options.allows?.(who, file) ?? token === `token-${file.split('/')[0]}`;
      if (!allowed) return options.refusal?.(who) ?? notFound();
      return reply(200, { signedURL: `/object/sign/uploads/${route.split('/uploads/')[1]}?token=PRIVATE` });
    }
    const file = decodeURIComponent(route.slice('/storage/v1/object/uploads/'.length));
    expect(token).toBe(SECRET);
    if (init.method === 'POST') {
      stored.set(file, Buffer.from(body));
      return reply(200, { Key: file });
    }
    return reply(200, options.corrupt === file ? Buffer.from('changed') : stored.get(file));
  };

  const status = await runFileDrill({
    env: { ...ENV, ...env },
    exec,
    fetchImpl,
    log: (line) => lines.push(line),
    bash: BASH,
  });
  const aws = commands.filter((c) => c.command === 'aws');
  return { status, log: lines.join('\n'), commands, aws, requests, stored, users };
}

const timeout = 60_000;
const flag = (call, name) => call.args[call.args.indexOf(name) + 1];

describe('file restore drill: a passing run', () => {
  it('restores test-account files at their paths and reports counts only', async () => {
    const drill = await run();
    expect(drill.log).toBe(
      [
        'Test accounts: 2',
        'Backup files in test-account folders: 3',
        'Deleted files in test-account folders: 1',
        'Of those, pet photos: 1, scanned documents: 1',
        'Files restored: 4 (deleted files recovered: 1)',
        'Fingerprints match: 4 of 4',
        'Owner can open: 4 of 4',
        'Signed-in stranger refused: 4 of 4',
        'Logged-out visitor refused: 4 of 4',
        '== File restore drill passed ==',
      ].join('\n'),
    );
    expect(drill.status).toBe(0);
    expect([...drill.stored.keys()].sort()).toEqual(
      [PHOTO, DOCUMENT, EXTRA, DELETED].map((key) => key.replace(/^(deleted\/)?uploads\//, '')).sort(),
    );
    expect(drill.stored.get(`${OWNER}/leaked-old.png`)).toEqual(BACKUP[DELETED]);
    expectNoLeaks(drill.log);
    // The throwaway stranger is gone afterwards, and had no password.
    expect(drill.users.size).toBe(0);
  }, timeout);

  it('lists and downloads only test-account folders, and never writes to R2 (D5)', async () => {
    const drill = await run();
    expect(new Set(drill.aws.map((c) => c.args.slice(0, 2).join(' ')))).toEqual(
      new Set(['s3api list-objects-v2', 's3api get-object']),
    );
    const prefixes = drill.aws.filter((c) => c.args[1] === 'list-objects-v2').map((c) => flag(c, '--prefix'));
    expect(prefixes.sort()).toEqual(
      [OWNER, OTHER_TEST].flatMap((id) => [`uploads/${id}/`, `deleted/uploads/${id}/`]).sort(),
    );
    const got = drill.aws.filter((c) => c.args[1] === 'get-object').map((c) => flag(c, '--key'));
    expect(got.sort()).toEqual([PHOTO, DOCUMENT, EXTRA, DELETED].sort());
    for (const call of drill.aws) {
      expect(call.env.AWS_ACCESS_KEY_ID).toBe('r2-key-id');
      expect(call.env.AWS_SECRET_ACCESS_KEY).toBe('r2-secret-key');
    }
    // Every database statement is a read.
    for (const call of drill.commands.filter((c) => c.command === 'psql')) {
      expect(call.args.at(-1)).toMatch(/^select /);
      expect(call.args.at(-1)).not.toMatch(/\b(insert|update|delete|truncate|drop|alter)\b/i);
    }
  }, timeout);

  it('uploads with a type the bucket accepts', async () => {
    const drill = await run();
    const types = drill.requests
      .filter((r) => r.method === 'POST' && r.route.startsWith('/storage/v1/object/uploads/'))
      .map((r) => r.headers['Content-Type'])
      .sort();
    expect(types).toEqual(['application/pdf', 'image/jpeg', 'image/png', 'text/csv']);
  }, timeout);

  it('restores awkward file names to exactly the same paths', async () => {
    const names = [
      'leaked photo (1).jpg',
      'leaked#2?v=1.jpg',
      'leaked 100%25 %2e%2e.pdf',
      "leaked o'brien & \"co\".pdf",
      'leaked-été-\u{1F436}.png',
      'sub/leaked+nested;=,.png',
    ];
    const extra = Object.fromEntries(names.map((name) => [`uploads/${OWNER}/${name}`, Buffer.from(name)]));
    const drill = await run({ backup: { ...BACKUP, ...extra } });
    expect(drill.status).toBe(0);
    expect(drill.log).toContain('Fingerprints match: 10 of 10\n');
    expect(drill.log).toContain('Owner can open: 10 of 10\n');
    for (const name of names) {
      expect(drill.stored.get(`${OWNER}/${name}`)).toEqual(Buffer.from(name));
    }
    expectNoLeaks(drill.log);
  }, timeout);

  it('does not count a deleted copy of a file that is still there as a recovery', async () => {
    const backup = Object.fromEntries(Object.entries(BACKUP).filter(([key]) => key !== DELETED));
    const drill = await run({ backup: { ...backup, [`deleted/${PHOTO}`]: Buffer.from('older copy') } });
    expect(drill.status).toBe(1);
    expect(drill.log).toContain('no deleted test-account file is in the backup');
    expect(drill.stored.size).toBe(0);
    expectNoLeaks(drill.log);
  }, timeout);

  it('asks to open each file as its owner, a stranger and a logged-out visitor', async () => {
    const drill = await run();
    const asked = drill.requests.filter(
      (r) => r.method === 'POST' && r.route.endsWith('/leaked-photo.jpg') && r.route.includes('/object/sign/'),
    );
    expect(asked.map((r) => r.token)).toEqual([`token-${OWNER}`, `token-${STRANGER}`, PUBLISHABLE]);
    expect(asked.map((r) => r.headers.apikey)).toEqual([PUBLISHABLE, PUBLISHABLE, PUBLISHABLE]);
  }, timeout);

  it('passes with "none available" only when a scheduled run allows it (FR9)', async () => {
    const backup = Object.fromEntries(Object.entries(BACKUP).filter(([key]) => key !== DELETED));
    const allowed = await run({ backup, env: { FILE_DRILL_ALLOW_NO_DELETED: '1' } });
    expect(allowed.status).toBe(0);
    expect(allowed.log).toContain('Deleted-file recovery: none available\n');
    expect(allowed.log).toContain('Files restored: 3 (deleted files recovered: 0)');

    const required = await run({ backup });
    expect(required.status).toBe(1);
    expect(required.log).toContain('no deleted test-account file is in the backup');
    expect(required.stored.size).toBe(0);
    expectNoLeaks(required.log);
  }, timeout);
});

describe('file restore drill: failures', () => {
  const without = (key) => Object.fromEntries(Object.entries(BACKUP).filter(([k]) => k !== key));

  it.each([
    ['there is no test account', { accounts: [] }, 'no test account'],
    ['a test account ID is not a UUID', { accounts: [{ id: 'shared', email: 'owner.leak@example.com' }] }, 'unexpected ID'],
    ['no photo is referenced', { photos: [] }, 'no test-account pet photo'],
    ['the referenced photo is not in the backup', { backup: without(PHOTO) }, 'no test-account pet photo'],
    ['no document is referenced', { documents: [] }, 'no test-account scanned document'],
    ['the referenced document is not in the backup', { backup: without(DOCUMENT) }, 'no test-account scanned document'],
    ['a listing returns another folder', { listing: () => [`uploads/${REAL_USER}/real.jpg`] }, 'unexpected name'],
    ['a listing returns a path that climbs', { listing: (prefix) => [`${prefix}../${REAL_USER}/real.jpg`] }, 'unexpected name'],
    ['the bucket is public', { publicBucket: true }, 'not private'],
  ])('copies nothing when %s', async (_label, options, message) => {
    const drill = await run(options);
    expect(drill.status).toBe(1);
    expect(drill.log).toContain(message);
    expect(drill.aws.filter((c) => c.args[1] === 'get-object')).toEqual([]);
    expect(drill.stored.size).toBe(0);
    expectNoLeaks(drill.log);
  }, timeout);

  const only = (who) => (asked, file) => asked === who || (asked === 'owner' && Boolean(file));
  const emptyRefusal = (who) => (asked) =>
    asked === who ? new Response('{"statusCode":"500","message":"PRIVATE"}', { status: 500 }) : null;

  it.each([
    ['a restored copy differs', { corrupt: `${OWNER}/leaked-photo.jpg` }, 'differs from the backup copy'],
    ['the owner is refused', { allows: () => false }, 'Owner can open: 0 of 4'],
    ['a stranger can open', { allows: only('stranger') }, 'Signed-in stranger refused: 0 of 4'],
    ['a logged-out visitor can open', { allows: only('loggedOut') }, 'Logged-out visitor refused: 0 of 4'],
    ['a stranger gets some other error', { refusal: emptyRefusal('stranger') }, 'Signed-in stranger refused: 0 of 4'],
    ['a visitor gets some other error', { refusal: emptyRefusal('loggedOut') }, 'Logged-out visitor refused: 0 of 4'],
  ])('fails when %s', async (_label, options, message) => {
    const drill = await run(options);
    expect(drill.status).toBe(1);
    expect(drill.log).toContain(message);
    expect(drill.log).not.toContain('drill passed');
    expect(drill.users.size).toBe(0);
    expectNoLeaks(drill.log);
  }, timeout);

  it.each([
    ['psql fails', { failTool: 'psql' }, 'psql exit 3'],
    ['listing fails', { failTool: 'list-objects-v2' }, 'aws list-objects-v2 exit 3'],
    ['a download fails', { failTool: 'get-object' }, 'aws get-object exit 3'],
    ['an upload is rejected', { status: ['/storage/v1/object/uploads/', 400] }, 'HTTP 400'],
    ['sign-in is rejected', { status: ['/auth/v1/verify', 403] }, 'HTTP 403'],
    ['the stranger cannot be removed', { status: [`/auth/v1/admin/users/${STRANGER}`, 500] }, 'was not removed (HTTP 500)'],
    ['a request throws', { throwOn: '/storage/v1/object/uploads/' }, 'unexpected error'],
    ['a request throws during the access check', { throwOn: '/storage/v1/object/sign/' }, 'unexpected error'],
  ])('prints nothing private when %s', async (_label, options, message) => {
    const drill = await run(options);
    expect(drill.status).toBe(1);
    expect(drill.log).toContain(message);
    expect(drill.log).toMatch(/FAILED: /);
    expectNoLeaks(drill.log);
  }, timeout);

  it('removes the stranger even when the access check throws', async () => {
    const drill = await run({ throwOn: '/storage/v1/object/sign/' });
    expect(drill.users.size).toBe(0);
  }, timeout);
});

describe('file restore drill: target guard', () => {
  it.each([
    ['another database', { RESTORE_TEST_DB_URL: DB_URL.replace(REF, 'otherrefabcdefghijkl') }],
    ['a host override', { RESTORE_TEST_DB_URL: `${DB_URL}?host=attacker.example` }],
    ['no allowed target', { RESTORE_TEST_ALLOW_TARGET: '' }],
    ['PGHOST set', { PGHOST: 'attacker.example' }],
    ['another project URL', { SCRATCH_SUPABASE_URL: 'https://otherrefabcdefghijkl.supabase.co' }],
    ['a lookalike URL', { SCRATCH_SUPABASE_URL: `${API}.attacker.example` }],
    ['a trailing slash', { SCRATCH_SUPABASE_URL: `${API}/` }],
    ['an http URL', { SCRATCH_SUPABASE_URL: API.replace('https', 'http') }],
    ['no URL', { SCRATCH_SUPABASE_URL: '' }],
    ['no Secret key', { SCRATCH_SUPABASE_SECRET_KEY: '' }],
    ['no R2 bucket', { R2_STORAGE_BUCKET_NAME: '' }],
  ])('refuses %s before touching anything', async (_label, env) => {
    const drill = await run({ env });
    expect(drill.status).toBe(1);
    expect(drill.commands).toEqual([]);
    expect(drill.requests).toEqual([]);
    expect(drill.log).toContain('FAILED: step="Checking the target"');
    expect(drill.log).not.toContain('attacker');
    expect(drill.log).not.toContain('otherref');
    expectNoLeaks(drill.log);
  }, timeout);

  it('run as a script, refuses a wrong target and prints nothing private', () => {
    const child = spawnSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      env: { ...process.env, ...ENV, RESTORE_TEST_ALLOW_TARGET: 'otherrefabcdefghijkl' },
    });
    expect(child.status).toBe(1);
    expect(child.stdout).toContain('FAILED: step="Checking the target"');
    expectNoLeaks(`${child.stdout}\n${child.stderr}`);
  }, timeout);
});
