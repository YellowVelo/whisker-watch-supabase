// Spec 0093 (AC5): every backend test file is run by some group, and the
// seeding script's small helpers. No Docker, Deno or network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GROUPS } from './run-tests.mjs';
import { assertLocalUrl, legalVersions, parseStatusEnv } from './seed.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const onDisk = fs
  .readdirSync(path.join(REPO, 'supabase'), { recursive: true })
  .map((f) => `supabase/${f.split(path.sep).join('/')}`)
  .filter((f) => /\.test\.[jt]s$/.test(f) && !f.includes('node_modules'))
  .sort();

describe('backend test groups', () => {
  it('list every test file under supabase/ exactly once', () => {
    expect(Object.values(GROUPS).flatMap((g) => g.files).sort()).toEqual(onDisk);
  });

  it('run the three sign-up files against the throwaway backend', () => {
    for (const name of ['sign-up', 'beta-signup', 'early-adopter-signup']) {
      expect(GROUPS.backend.files).toContain(`supabase/functions/${name}/index.test.ts`);
    }
  });

  it('keep only the two hosted-settings checks on dev', () => {
    expect(GROUPS.dev.files).toEqual([
      'supabase/tests/password_reset_redirect.test.ts',
      'supabase/tests/auth_settings.test.ts',
    ]);
  });
});

describe('seeding helpers', () => {
  it('reads the CLI status lines', () => {
    expect(parseStatusEnv('noise\nAPI_URL="http://127.0.0.1:54321"\r\nANON_KEY="a.b.c"\n')).toEqual({
      API_URL: 'http://127.0.0.1:54321',
      ANON_KEY: 'a.b.c',
    });
  });

  it('refuses anything but this computer', () => {
    expect(() => assertLocalUrl('http://127.0.0.1:54321')).not.toThrow();
    expect(() => assertLocalUrl('https://example.supabase.co')).toThrow(/local throwaway/);
    expect(() => assertLocalUrl('http://127.0.0.1.example.com')).toThrow(/local throwaway/);
    expect(() => assertLocalUrl(undefined)).toThrow(/local throwaway/);
  });

  it('records the live legal versions for the fixture account', () => {
    const source = fs.readFileSync(path.join(REPO, 'supabase/functions/_shared/legalVersions.ts'), 'utf8');
    const versions = legalVersions(source);
    expect(versions.terms_version).toBeTruthy();
    expect(versions.privacy_version).toBeTruthy();
  });
});
