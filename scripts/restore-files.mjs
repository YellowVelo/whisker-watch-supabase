// Private-file restore drill (spec 0094, FR7-FR10): copies test accounts' files
// from the photo backup in R2 into the scratch project's private "uploads"
// bucket, checks they are identical, and checks who can open them. Runs after
// scripts/restore-test.sh (it needs the restored accounts and access rules) and
// before scripts/restore-wipe.sh. Never point this at production.
//
// Required env vars: RESTORE_TEST_DB_URL, RESTORE_TEST_ALLOW_TARGET,
// SCRATCH_SUPABASE_URL (exactly https://<ref>.supabase.co),
// SCRATCH_SUPABASE_SECRET_KEY, SCRATCH_SUPABASE_PUBLISHABLE_KEY, R2_ACCOUNT_ID,
// R2_STORAGE_ACCESS_KEY_ID, R2_STORAGE_SECRET_ACCESS_KEY, R2_STORAGE_BUCKET_NAME
// Optional: FILE_DRILL_ALLOW_NO_DELETED=1 (scheduled runs: the backup keeps
// deleted files for 30 days only, so there may be none; report that and pass).
//
// Test accounts only (D5): R2 is only ever listed and read, and only under
// uploads/<test account id>/ and deleted/uploads/<test account id>/.
//
// The repo is public, so this log is too: only fixed phrases, counts, exit codes
// and HTTP status numbers are printed. Never print a path, ID, email, address,
// response body or error message.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BUCKET = 'uploads';
const GUARD = fileURLToPath(new URL('./restore/guard.sh', import.meta.url)).replace(/\\/g, '/');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUIRED_ENV = [
  'SCRATCH_SUPABASE_URL',
  'SCRATCH_SUPABASE_SECRET_KEY',
  'SCRATCH_SUPABASE_PUBLISHABLE_KEY',
  'R2_ACCOUNT_ID',
  'R2_STORAGE_ACCESS_KEY_ID',
  'R2_STORAGE_SECRET_ACCESS_KEY',
  'R2_STORAGE_BUCKET_NAME',
];

// Its message is printed, so it must only ever be built from fixed words and numbers.
class DrillError extends Error {}

function execTool(command, args, env) {
  const run = spawnSync(command, args, { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: run.error ? null : run.status, stdout: run.stdout ?? '' };
}

// The same rule the database script uses, from the same file.
function checkTarget(env, exec, bash) {
  const guard = exec(
    bash,
    ['-c', 'source "$1"; require_scratch_target "${RESTORE_TEST_DB_URL:-}" RESTORE_TEST_DB_URL', '_', GUARD],
    env,
  );
  if (guard.status !== 0) {
    throw new DrillError('the database connection string is not the scratch project (see scripts/restore/guard.sh)');
  }
  if (env.SCRATCH_SUPABASE_URL !== `https://${env.RESTORE_TEST_ALLOW_TARGET}.supabase.co`) {
    throw new DrillError('SCRATCH_SUPABASE_URL is not the scratch project address');
  }
}

function contentType(bytes, key, backupType) {
  const starts = (hex, at = 0) => bytes.subarray(at, at + hex.length / 2).toString('hex') === hex;
  if (starts('ffd8ff')) return 'image/jpeg';
  if (starts('89504e470d0a1a0a')) return 'image/png';
  if (starts('47494638')) return 'image/gif';
  if (starts('52494646') && starts('57454250', 8)) return 'image/webp';
  if (starts('25504446')) return 'application/pdf';
  if (/\.csv$/i.test(key)) return 'text/csv';
  if (/\.xlsx$/i.test(key)) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  return backupType || 'application/octet-stream';
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const urlPath = (filePath) => filePath.split('/').map(encodeURIComponent).join('/');

async function drill({ env, exec, fetchImpl, log, bash, workdir, at }) {
  at('Checking the target');
  checkTarget(env, exec, bash);
  const missing = REQUIRED_ENV.filter((name) => !env[name]);
  if (missing.length) throw new DrillError(`not set: ${missing.join(', ')}`);

  const api = env.SCRATCH_SUPABASE_URL;
  const secret = env.SCRATCH_SUPABASE_SECRET_KEY;
  const publishable = env.SCRATCH_SUPABASE_PUBLISHABLE_KEY;

  // `token` is who is asking: the Secret key, a signed-in session, or (logged
  // out) the Publishable key itself.
  const request = async (route, { token, method = 'GET', json, body, headers = {} }) => {
    const response = await fetchImpl(`${api}${route}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
      headers: {
        apikey: token === secret ? secret : publishable,
        Authorization: `Bearer ${token}`,
        ...(json ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: json ? JSON.stringify(json) : body,
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    let data = null;
    try {
      data = JSON.parse(bytes.toString('utf8'));
    } catch {
      // Not JSON: a file, or nothing.
    }
    return { status: response.status, bytes, data };
  };
  const expectOk = (response) => {
    if (response.status < 200 || response.status > 299) {
      throw new DrillError(`HTTP ${response.status}`);
    }
    return response;
  };

  // Every statement is a read.
  const query = (select) => {
    const run = exec(
      'psql',
      [env.RESTORE_TEST_DB_URL, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c',
        `select coalesce(json_agg(t.v), '[]'::json) from (${select}) as t(v);`],
      env,
    );
    if (run.status !== 0) throw new DrillError(`psql exit ${run.status ?? 'none'}`);
    return JSON.parse(run.stdout);
  };

  const r2Env = {
    ...env,
    AWS_ACCESS_KEY_ID: env.R2_STORAGE_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: env.R2_STORAGE_SECRET_ACCESS_KEY,
  };
  delete r2Env.AWS_SESSION_TOKEN;
  delete r2Env.AWS_PROFILE;
  // The only two R2 calls there are: list and get.
  const r2 = (operation, args) => {
    const run = exec(
      'aws',
      ['s3api', operation, '--bucket', env.R2_STORAGE_BUCKET_NAME, ...args,
        '--endpoint-url', `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        '--region', 'auto', '--output', 'json'],
      r2Env,
    );
    if (run.status !== 0) throw new DrillError(`aws ${operation} exit ${run.status ?? 'none'}`);
    return run.stdout.trim() ? JSON.parse(run.stdout) : {};
  };

  at('Checking the scratch bucket is private');
  const bucket = expectOk(await request(`/storage/v1/bucket/${BUCKET}`, { token: secret }));
  if (bucket.data?.public !== false) throw new DrillError('the uploads bucket is not private');

  at('Finding test accounts in the restored data');
  // account_type is set by classify_account_type() and only the server can
  // change it (migrations 0010, 0011).
  const accounts = query(
    `select json_build_object('id', p.id, 'email', u.email)
       from public.profiles p join auth.users u on u.id = p.id
      where p.account_type = 'test' order by p.id`,
  );
  log(`Test accounts: ${accounts.length}`);
  if (!accounts.length) throw new DrillError('the restored data has no test account');
  if (!accounts.every((a) => UUID.test(a.id) && a.email)) {
    throw new DrillError('a test account has an unexpected ID or no email');
  }
  const photoPaths = new Set(query('select photo_path from public.pets where photo_path is not null'));
  const documentPaths = new Set(query('select storage_path from public.pet_documents'));

  at('Listing the backup');
  // A "file" is { path: where it lives in the app, key: where it is in R2, owner }.
  const list = (root) =>
    accounts.flatMap((owner) => {
      const prefix = `${root}${owner.id}/`;
      return (r2('list-objects-v2', ['--prefix', prefix]).Contents ?? [])
        .filter((object) => !object.Key?.endsWith('/'))
        .map((object) => {
          const rest = object.Key?.startsWith(prefix) ? object.Key.slice(prefix.length) : '';
          if (!rest || rest.split('/').some((part) => part === '' || part === '.' || part === '..')) {
            throw new DrillError('the backup listing returned an unexpected name');
          }
          return { key: object.Key, path: `${owner.id}/${rest}`, owner, modified: String(object.LastModified) };
        });
    });
  const live = list('uploads/');
  const deleted = list('deleted/uploads/');
  log(`Backup files in test-account folders: ${live.length}`);
  log(`Deleted files in test-account folders: ${deleted.length}`);

  const photos = live.filter((file) => photoPaths.has(file.path)).length;
  const documents = live.filter((file) => documentPaths.has(file.path)).length;
  log(`Of those, pet photos: ${photos}, scanned documents: ${documents}`);
  if (!photos) throw new DrillError('no test-account pet photo is in the backup');
  if (!documents) throw new DrillError('no test-account scanned document is in the backup');

  // The newest deleted file whose path isn't also a live one.
  const livePaths = new Set(live.map((file) => file.path));
  const recovered = deleted
    .filter((file) => !livePaths.has(file.path))
    .sort((a, b) => b.modified.localeCompare(a.modified))
    .slice(0, 1);
  if (!recovered.length) {
    if (env.FILE_DRILL_ALLOW_NO_DELETED !== '1') {
      throw new DrillError('no deleted test-account file is in the backup');
    }
    log('Deleted-file recovery: none available');
  }
  const files = [...live, ...recovered];

  at('Copying files into the scratch project');
  let matching = 0;
  for (const [index, file] of files.entries()) {
    const local = path.join(workdir, `file-${index}`);
    const meta = r2('get-object', ['--key', file.key, local]);
    const original = fs.readFileSync(local);
    fs.rmSync(local);
    file.hash = sha256(original);
    expectOk(
      await request(`/storage/v1/object/${BUCKET}/${urlPath(file.path)}`, {
        token: secret,
        method: 'POST',
        body: original,
        headers: { 'Content-Type': contentType(original, file.path, meta.ContentType), 'x-upsert': 'true' },
      }),
    );
    const restored = expectOk(await request(`/storage/v1/object/${BUCKET}/${urlPath(file.path)}`, { token: secret }));
    if (sha256(restored.bytes) === file.hash) matching += 1;
  }
  log(`Files restored: ${files.length} (deleted files recovered: ${recovered.length})`);
  log(`Fingerprints match: ${matching} of ${files.length}`);
  if (matching !== files.length) throw new DrillError('a restored file differs from the backup copy');

  at('Signing in on the scratch project');
  // A one-time sign-in token made with the Secret key: no password, no email sent.
  const signIn = async (email) => {
    const link = expectOk(
      await request('/auth/v1/admin/generate_link', {
        token: secret,
        method: 'POST',
        json: { type: 'magiclink', email },
      }),
    );
    const session = expectOk(
      await request('/auth/v1/verify', {
        token: publishable,
        method: 'POST',
        json: { type: link.data?.verification_type ?? 'magiclink', token_hash: link.data?.hashed_token },
      }),
    );
    if (!session.data?.access_token) throw new DrillError('no session came back');
    return session.data.access_token;
  };

  const sign = (token, file) =>
    request(`/storage/v1/object/sign/${BUCKET}/${urlPath(file.path)}`, {
      token,
      method: 'POST',
      json: { expiresIn: 60 },
    });
  // Storage's refusal for a file the caller may not read, the same answer it
  // gives for a missing one (supabase/tests/realistic_household.test.ts). That
  // the file does exist is shown by the owner opening it.
  const refused = (response) =>
    response.status === 400 &&
    response.data?.statusCode === '404' &&
    response.data?.message === 'Object not found';

  const sessions = new Map();
  for (const { owner } of files) {
    if (!sessions.has(owner.id)) sessions.set(owner.id, await signIn(owner.email));
  }

  const email = `restore-drill-stranger-${randomBytes(12).toString('hex')}@example.com`;
  const created = expectOk(
    await request('/auth/v1/admin/users', {
      token: secret,
      method: 'POST',
      json: { email, email_confirm: true },
    }),
  );
  const strangerId = created.data?.id;
  if (!UUID.test(strangerId ?? '')) throw new DrillError('the stranger account has no usable ID');

  let opened = 0;
  let strangerRefused = 0;
  let loggedOutRefused = 0;
  try {
    const stranger = await signIn(email);
    at('Checking who can open the restored files');
    for (const file of files) {
      const signed = await sign(sessions.get(file.owner.id), file);
      const link = signed.data?.signedURL;
      if (signed.status === 200 && typeof link === 'string' && link.startsWith('/object/sign/')) {
        const response = await request(`/storage/v1${link}`, { token: publishable });
        if (response.status === 200 && sha256(response.bytes) === file.hash) opened += 1;
      }
      if (refused(await sign(stranger, file))) strangerRefused += 1;
      if (refused(await sign(publishable, file))) loggedOutRefused += 1;
    }
  } finally {
    const removal = await request(`/auth/v1/admin/users/${strangerId}`, { token: secret, method: 'DELETE' });
    if (removal.status !== 200) {
      at('Removing the stranger account');
      throw new DrillError(`the throwaway stranger account was not removed (HTTP ${removal.status})`);
    }
  }
  log(`Owner can open: ${opened} of ${files.length}`);
  log(`Signed-in stranger refused: ${strangerRefused} of ${files.length}`);
  log(`Logged-out visitor refused: ${loggedOutRefused} of ${files.length}`);
  if ([opened, strangerRefused, loggedOutRefused].some((count) => count !== files.length)) {
    throw new DrillError('the access check failed');
  }
}

/** Runs the drill and returns the exit code. Never throws, never prints private data. */
export async function runFileDrill({
  env = process.env,
  exec = execTool,
  fetchImpl = globalThis.fetch,
  log = (line) => console.log(line),
  bash = 'bash',
} = {}) {
  let step = 'Starting';
  let workdir;
  try {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-files-'));
    await drill({ env, exec, fetchImpl, log, bash, workdir, at: (name) => (step = name) });
    log('== File restore drill passed ==');
    return 0;
  } catch (error) {
    // Anything but our own errors may quote a path, an address or a response.
    const reason = error instanceof DrillError ? error.message : 'unexpected error';
    log(`FAILED: step="${step}" ${reason}`);
    return 1;
  } finally {
    if (workdir) fs.rmSync(workdir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  // Node would print the error itself, with whatever it quotes.
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    process.on(event, () => {
      console.log('FAILED: step="Running" unexpected error');
      process.exit(1);
    });
  }
  process.exitCode = await runFileDrill();
}
