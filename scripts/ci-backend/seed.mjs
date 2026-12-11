#!/usr/bin/env node
// Puts into the throwaway Supabase (replay.mjs) what the backend tests expect
// to find, and writes the settings they run with (spec 0093, FR4/FR5).
//
//   node scripts/ci-backend/seed.mjs seed  <workdir>  seed, write test.env
//   node scripts/ci-backend/seed.mjs check <workdir>  fail if mail was "sent"
//
// test.env is for `deno test --env-file`. Its keys and password exist only
// for this run. The repo is public: nothing here prints a key, a password, a
// response body or a row.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = 'supabase@2.109.1';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LEGAL_VERSIONS = path.resolve(SCRIPT_DIR, '../../supabase/functions/_shared/legalVersions.ts');

// The allowlisted fixture account the account-guard test signs in as.
const TEST2_EMAIL = 'test2@wyskerwatch.com';
// The stock demo photo any signed-in person may open (migration 0054).
const SHARED_PHOTO = 'shared/maple.jpg';
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

// `supabase status -o env` prints KEY="value" lines.
export function parseStatusEnv(output) {
  const values = {};
  for (const match of output.matchAll(/^([A-Z0-9_]+)="?([^"\r\n]*)"?\r?$/gm)) values[match[1]] = match[2];
  return values;
}

// Seeding uses the all-powerful key, so it only ever talks to this computer.
export function assertLocalUrl(url) {
  const host = url ? new URL(url).hostname : '';
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error('seed.mjs only runs against a local throwaway Supabase.');
  }
}

export function legalVersions(source) {
  const read = (name) => {
    const value = source.match(new RegExp(`${name} = '([^']+)'`))?.[1];
    if (!value) throw new Error(`${name} not found in legalVersions.ts`);
    return value;
  };
  return { terms_version: read('TOS_VERSION'), privacy_version: read('PRIVACY_VERSION') };
}

function localStack(workdir) {
  const result = spawnSync('npx', ['--yes', CLI, 'status', '-o', 'env', '--workdir', workdir], {
    encoding: 'utf8',
    env: { ...process.env, DO_NOT_TRACK: '1' },
  });
  if (result.status !== 0) throw new Error(`supabase status failed (exit ${result.status}).`);
  const { API_URL, ANON_KEY, SERVICE_ROLE_KEY, DB_URL } = parseStatusEnv(result.stdout);
  assertLocalUrl(API_URL);
  assertLocalUrl(DB_URL);
  if (!ANON_KEY || !SERVICE_ROLE_KEY) throw new Error('supabase status did not report both keys.');
  return { url: API_URL, anonKey: ANON_KEY, serviceKey: SERVICE_ROLE_KEY, dbUrl: DB_URL };
}

async function request(stack, step, route, { method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(`${stack.url}${route}`, {
    method,
    headers: { apikey: stack.serviceKey, Authorization: `Bearer ${stack.serviceKey}`, ...headers },
    body,
  });
  if (!response.ok) throw new Error(`${step} failed: HTTP ${response.status}`);
  return response;
}

async function seed(workdir) {
  const stack = localStack(workdir);
  const functionEnv = fs.readFileSync(path.join(workdir, 'supabase', 'functions', '.env'), 'utf8');
  const webhookSecret = functionEnv.match(/^RESEND_WEBHOOK_SECRET=(.+)$/m)?.[1];
  if (!webhookSecret) throw new Error('RESEND_WEBHOOK_SECRET is missing from the function settings.');

  // test2@ is classified 'test' by the sign-up trigger. Fixture accounts must
  // have consent on record (spec 0086).
  const password = randomBytes(24).toString('base64url');
  const json = { 'Content-Type': 'application/json' };
  const created = await request(stack, 'creating test2', '/auth/v1/admin/users', {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ email: TEST2_EMAIL, password, email_confirm: true }),
  });
  const { id } = await created.json();
  const consent = { terms_accepted_at: new Date().toISOString(), ...legalVersions(fs.readFileSync(LEGAL_VERSIONS, 'utf8')) };
  const updated = await request(stack, 'recording consent for test2', `/rest/v1/profiles?id=eq.${id}&select=account_type`, {
    method: 'PATCH',
    headers: { ...json, Prefer: 'return=representation' },
    body: JSON.stringify(consent),
  });
  const rows = await updated.json();
  if (rows.length !== 1 || rows[0].account_type !== 'test') throw new Error('test2 has no test profile.');

  await request(stack, 'uploading the shared demo photo', `/storage/v1/object/uploads/${SHARED_PHOTO}`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: TINY_JPEG,
  });

  fs.writeFileSync(
    path.join(workdir, 'test.env'),
    [
      `SUPABASE_URL=${stack.url}`,
      `SUPABASE_ANON_KEY=${stack.anonKey}`,
      `SUPABASE_SERVICE_ROLE_KEY=${stack.serviceKey}`,
      // Direct database access, for the one test that forces a fault.
      `SUPABASE_DB_URL=${stack.dbUrl}`,
      `TEST2_EMAIL=${TEST2_EMAIL}`,
      `TEST2_PASSWORD=${password}`,
      `RESEND_WEBHOOK_SECRET=${webhookSecret}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  console.log('OK: test account and demo photo created; test settings written.');
}

// There is no email key, so no send can succeed. This confirms it after the
// tests: a 'sent' row left in email_logs would mean something got through.
// (The resend-webhook tests write their own 'sent' rows and remove them.)
async function check(workdir) {
  const stack = localStack(workdir);
  const response = await request(stack, 'counting sent email', '/rest/v1/email_logs?status=eq.sent&select=id', {
    headers: { Prefer: 'count=exact', Range: '0-0' },
  });
  const sent = Number(response.headers.get('content-range')?.split('/')[1]);
  console.log(`email_logs rows with status "sent": ${sent}`);
  if (sent !== 0) throw new Error('Expected no sent email.');
}

async function main([command, dir]) {
  if (!['seed', 'check'].includes(command) || !dir) throw new Error('Usage: seed.mjs seed|check <workdir>');
  const workdir = path.resolve(dir);
  await (command === 'seed' ? seed(workdir) : check(workdir));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
}
