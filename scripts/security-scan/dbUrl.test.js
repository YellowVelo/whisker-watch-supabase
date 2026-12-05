// Spec 0091: the DEV_SUPABASE_DB_URL secret holds the raw password; CI
// rebuilds the address with it percent-encoded before the Supabase CLI sees it.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { encodeDbUrlPassword } from './dbUrl.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST = 'aws-1-us-west-2.pooler.supabase.com:5432/postgres';
const USER = 'postgres.abcdefref';
const url = (pw) => `postgresql://${USER}:${pw}@${HOST}`;

describe('encodeDbUrlPassword', () => {
  const symbols = {
    '@': '%40',
    ':': '%3A',
    '/': '%2F',
    '#': '%23',
    '?': '%3F',
    '%': '%25',
    '&': '%26',
    '+': '%2B',
    ' ': '%20',
    '!': '!',
    $: '%24',
    '[': '%5B',
    ']': '%5D',
  };
  for (const [sym, enc] of Object.entries(symbols)) {
    it(`encodes a password containing ${JSON.stringify(sym)}`, () => {
      const pw = `ab${sym}cd`;
      const parts = encodeDbUrlPassword(url(pw));
      expect(parts).not.toBeNull();
      expect(parts.user).toBe(USER);
      expect(parts.password).toBe(pw);
      expect(parts.encodedPassword).toBe(`ab${enc}cd`);
      expect(parts.url).toBe(url(`ab${enc}cd`));
      // The rebuilt address parses, and gives back the raw password.
      const parsed = new URL(parts.url);
      expect(decodeURIComponent(parsed.password)).toBe(pw);
      expect(parsed.username).toBe(USER);
      expect(parsed.host).toBe('aws-1-us-west-2.pooler.supabase.com:5432');
    });
  }

  it('a password containing both "@" and ":" splits at the last "@" and the first ":"', () => {
    const pw = 'p@ss:w/rd#?%!';
    const parts = encodeDbUrlPassword(url(pw));
    expect(parts.user).toBe(USER);
    expect(parts.password).toBe(pw);
    expect(parts.encodedPassword).toBe('p%40ss%3Aw%2Frd%23%3F%25!');
    expect(parts.url).toBe(`postgresql://${USER}:p%40ss%3Aw%2Frd%23%3F%25!@${HOST}`);
  });

  it('a letters-only password is unchanged', () => {
    const parts = encodeDbUrlPassword(url('SECRETPW'));
    expect(parts.url).toBe(url('SECRETPW'));
    expect(parts.decodedPassword).toBe('');
  });

  it('treats the password as raw: an already-encoded-looking one is encoded again', () => {
    const parts = encodeDbUrlPassword(url('a%40b'));
    expect(parts.encodedPassword).toBe('a%2540b');
    // Its decoded form is reported so CI can hide it too.
    expect(parts.decodedPassword).toBe('a@b');
  });

  it('accepts postgres:// as well as postgresql://', () => {
    expect(encodeDbUrlPassword(`postgres://u:p@ss@${HOST}`).url).toBe(`postgres://u:p%40ss@${HOST}`);
  });

  it('refuses a query string, so an "@" in it is never taken as part of the password', () => {
    // Split at the last "@" here would give password "pw@HOST/postgres?x=a"
    // and host "b"; the strict HOST:PORT/DATABASE check refuses it instead.
    expect(encodeDbUrlPassword(`postgresql://${USER}:pw@${HOST}?x=a@b`)).toBeNull();
    expect(encodeDbUrlPassword(`postgresql://${USER}:pw@${HOST}?sslmode=require`)).toBeNull();
    expect(encodeDbUrlPassword(`postgresql://${USER}:pw@${HOST}#frag`)).toBeNull();
    expect(encodeDbUrlPassword(`postgresql://${USER}:pw@aws-1-us-west-2.pooler.supabase.com/postgres`)).toBeNull(); // no port
    expect(encodeDbUrlPassword(`postgresql://${USER}:pw@aws-1-us-west-2.pooler.supabase.com:5432`)).toBeNull(); // no database
    // A password that itself contains "@HOST:PORT/DB?..." text still splits at the real last "@".
    const pw = 'a@x.y:1/z?q=1#f';
    expect(encodeDbUrlPassword(url(pw)).password).toBe(pw);
  });

  it('refuses an address with no password', () => {
    expect(encodeDbUrlPassword(`postgresql://${USER}@${HOST}`)).toBeNull();
    expect(encodeDbUrlPassword(`postgresql://${USER}:@${HOST}`)).toBeNull();
  });

  it('refuses malformed values', () => {
    for (const bad of [
      '',
      'not a url',
      `${USER}:pw@${HOST}`, // no scheme
      `postgresql:/${USER}:pw@${HOST}`, // no "://"
      `postgresql://${USER}:pw`, // no "@"
      `postgresql://${USER}:pw@`, // no host part
      `postgresql://:pw@${HOST}`, // no user
      `https://${USER}:pw@${HOST}`, // not a database address
      `postgresql://${USER}:p\nw@${HOST}`, // line break
      undefined,
      null,
    ]) {
      expect(encodeDbUrlPassword(bad)).toBeNull();
    }
  });
});

describe('dbUrl.mjs command line', () => {
  const run = (dbUrl) =>
    spawnSync(process.execPath, [path.join(HERE, 'dbUrl.mjs')], {
      env: { ...process.env, DB_URL: dbUrl },
      encoding: 'utf8',
    });

  it('prints the four NUL-terminated fields', () => {
    const r = run(url('p@ss:w/rd#?%!'));
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout.split('\0')).toEqual([
      `postgresql://${USER}:p%40ss%3Aw%2Frd%23%3F%25!@${HOST}`,
      'p@ss:w/rd#?%!',
      'p%40ss%3Aw%2Frd%23%3F%25!',
      '',
      '',
    ]);
  });

  it('a malformed value: exit 2, prints nothing', () => {
    const r = run('postgresql://user-without-password-SECRETPW-host');
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });
});
