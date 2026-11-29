// Integration tests for spec 0090 (punch list PA-19/PA-30/PA-41/PA-42):
// Supabase Auth dashboard settings that live outside the repo.
//
// AC1 reads the project's public settings (GET /auth/v1/settings with the
// Publishable key). Read-only, creates nothing, so it can be run one-off
// against staging or prod with only that project's SUPABASE_URL and
// SUPABASE_ANON_KEY (Publishable key) set:
//   deno test --allow-net --allow-env --node-modules-dir=none \
//     --filter AC1 supabase/tests/auth_settings.test.ts
//
// AC2 runs on dev only (it creates a scratch account) and needs dev's
// Supabase dashboard settings: Authentication -> minimum password length 8
// and leaked-password protection switched on. If AC2 fails, those settings
// are off. The 'password123' check also relies on Supabase reaching the
// breach database (HaveIBeenPwned) at that moment.
//
// AC2 uses one scratch user and one recovery-link redemption (no password
// sign-in), per the sign-in rate-limit rule in CLAUDE.md.
//
// Run: deno test --allow-net --allow-env --node-modules-dir=none supabase/tests/auth_settings.test.ts

import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { createClient, isAuthWeakPasswordError, type SupabaseClient } from 'jsr:@supabase/supabase-js@2.119.2';
import { adminClient, deleteScratchUser, requireEnv } from '../functions/_shared/testHelpers.ts';

const DEV_PROJECT_REF = 'rebvizgpchpzjpoohjrd';
const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '');
const ON_DEV = SUPABASE_URL.includes(DEV_PROJECT_REF);
const HAS_SECRET_KEY = !!Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

Deno.test('AC1: sign-up is switched off and email confirmation is required', async () => {
  const res = await fetch(`${requireEnv('SUPABASE_URL').replace(/\/$/, '')}/auth/v1/settings`, {
    headers: { apikey: requireEnv('SUPABASE_ANON_KEY') },
  });
  assertEquals(res.status, 200, `GET /auth/v1/settings answered HTTP ${res.status}`);
  const settings = await res.json() as { disable_signup?: unknown; mailer_autoconfirm?: unknown };
  assertEquals(
    settings.disable_signup,
    true,
    'disable_signup is not true: turn off "Allow new users to sign up" in this project\'s Supabase dashboard',
  );
  assertEquals(
    settings.mailer_autoconfirm,
    false,
    'mailer_autoconfirm is not false: turn on "Confirm email" in this project\'s Supabase dashboard',
  );
});

// Random printable ASCII, so it is never on a breach list.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_=+';
function randomPassword(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

function ac2SkipReason(): string | null {
  if (!ON_DEV) {
    return `AC2 skipped: SUPABASE_URL is not wysker-watch-dev (${DEV_PROJECT_REF}); it creates an account, so it runs on dev only.`;
  }
  if (!HAS_SECRET_KEY) return 'AC2 skipped: SUPABASE_SERVICE_ROLE_KEY (dev Secret key) is not set.';
  return null;
}
const AC2_SKIP = ac2SkipReason();
if (AC2_SKIP) console.log(AC2_SKIP);

Deno.test({
  name: 'AC2: a reset-link password change refuses breached, 7- and 73-character passwords and accepts 8 and 72',
  ignore: AC2_SKIP !== null,
  fn: async () => {
    const admin = adminClient();
    const email = `ci-scratch-${Date.now()}-auth-settings@wyskerwatch.com`;
    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email,
      password: randomPassword(40),
      email_confirm: true,
    });
    if (createError || !created?.user) {
      throw new Error(`Failed to create scratch user: ${createError?.message}`);
    }
    const userId = created.user.id;

    try {
      const { data: link, error: linkError } = await admin.auth.admin.generateLink({ type: 'recovery', email });
      if (linkError || !link?.properties?.hashed_token) {
        throw new Error(`Failed to generate recovery link: ${linkError?.message}`);
      }
      // Redeem the link the way /reset-password does; the client keeps the session.
      const client: SupabaseClient = createClient(SUPABASE_URL, requireEnv('SUPABASE_ANON_KEY'), {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: redeemed, error: redeemError } = await client.auth.verifyOtp({
        token_hash: link.properties.hashed_token,
        type: 'recovery',
      });
      if (redeemError || !redeemed?.session) {
        throw new Error(`Failed to redeem recovery link: ${redeemError?.message}`);
      }

      const failures: string[] = [];

      async function expectWeak(label: string, password: string, reason: string) {
        const { error } = await client.auth.updateUser({ password });
        if (!error) {
          failures.push(`${label}: was accepted, expected weak_password (${reason})`);
          return;
        }
        if (error.code !== 'weak_password') {
          failures.push(`${label}: refused with code "${error.code}" (${error.message}), expected weak_password`);
          return;
        }
        const reasons = isAuthWeakPasswordError(error) ? error.reasons : [];
        if (!reasons.includes(reason as (typeof reasons)[number])) {
          failures.push(`${label}: weak_password reasons [${reasons.join(', ')}] do not include "${reason}"`);
        }
      }

      await expectWeak("'password123'", 'password123', 'pwned');
      await expectWeak('7-character password', randomPassword(7), 'length');

      {
        const { error } = await client.auth.updateUser({ password: randomPassword(73) });
        if (!error) failures.push('73-character password: was accepted, expected a refusal');
      }

      for (const length of [8, 72]) {
        const { error } = await client.auth.updateUser({ password: randomPassword(length) });
        if (error) {
          failures.push(`${length}-character password: refused with code "${error.code}" (${error.message})`);
        }
      }

      assert(
        failures.length === 0,
        `Auth password settings are not as spec 0090 requires (minimum length 8, leaked-password ` +
          `protection on):\n  - ${failures.join('\n  - ')}`,
      );
    } finally {
      await deleteScratchUser(userId);
    }
  },
});
