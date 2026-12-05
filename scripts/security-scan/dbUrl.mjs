// Spec 0091: the DEV_SUPABASE_DB_URL secret holds the dev database address
// with the RAW password (it may contain any symbol). The Supabase CLI's
// --db-url needs the password percent-encoded, or it fails with "failed to
// parse connection string". This rebuilds the address with the password
// encoded. It never tries to detect an already-encoded password: the secret
// must hold the raw password.
//
// CLI use (CI's "Security scanner (spec 0091)" step): the address comes in
// through the DB_URL environment variable (never a command-line argument),
// and the output is four NUL-terminated fields on stdout, for the step to
// mask and use:
//   1. the rebuilt address (password encoded)
//   2. the raw password
//   3. the encoded password
//   4. the password URL-decoded ("" if it doesn't decode or is unchanged)
// Exit 0 on success. On a value without the expected shape it prints
// nothing and exits 2.

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SCHEME = /^postgres(?:ql)?$/i;
// What may follow the password's "@": exactly HOST:PORT/DATABASE, the plain
// session-pooler address, with no query string or fragment. Because the
// password may contain any symbol, the split is at the last "@"; an "@" in
// a query string (e.g. "...?x=a@b") would be taken as part of the password.
// Requiring this strict shape refuses such a value instead of guessing.
const HOST_PART = /^[A-Za-z0-9.-]+:\d{1,5}\/[A-Za-z0-9_.-]+$/;

// Split `scheme://user:password@HOST:PORT/DATABASE` and encode the password.
// scheme: up to "://". userinfo: after "://", up to the LAST "@".
// user: userinfo up to the FIRST ":". password: the rest (may contain
// ":" "@" "/" "#" "?" "%" ...). host part: after the last "@", and must be
// exactly HOST:PORT/DATABASE (no query string; see HOST_PART).
// Returns null when the value doesn't have that shape (no "://", no "@",
// empty user, no or empty password, a host part that isn't
// HOST:PORT/DATABASE, a line break).
export function encodeDbUrlPassword(value) {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return null;
  const sep = value.indexOf('://');
  if (sep <= 0) return null;
  const scheme = value.slice(0, sep);
  if (!SCHEME.test(scheme)) return null;
  const afterScheme = value.slice(sep + 3);
  const at = afterScheme.lastIndexOf('@');
  if (at === -1) return null;
  const userinfo = afterScheme.slice(0, at);
  const hostPart = afterScheme.slice(at + 1);
  if (!HOST_PART.test(hostPart)) return null;
  const colon = userinfo.indexOf(':');
  if (colon <= 0) return null;
  const user = userinfo.slice(0, colon);
  const password = userinfo.slice(colon + 1);
  if (password === '') return null;
  const encodedPassword = encodeURIComponent(password);
  let decodedPassword = '';
  try {
    const d = decodeURIComponent(password);
    if (d !== password) decodedPassword = d;
  } catch {
    // not valid percent-encoding; nothing extra to hide
  }
  return {
    url: `${scheme}://${user}:${encodedPassword}@${hostPart}`,
    user,
    password,
    encodedPassword,
    decodedPassword,
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  const parts = encodeDbUrlPassword(process.env.DB_URL ?? '');
  if (!parts) {
    process.exitCode = 2;
  } else {
    process.stdout.write(
      [parts.url, parts.password, parts.encodedPassword, parts.decodedPassword].map((v) => `${v}\0`).join(''),
    );
  }
}
