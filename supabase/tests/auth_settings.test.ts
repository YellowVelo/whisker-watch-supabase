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
// sign-in), per the sign-in rate-limit rule in CLAUDE.md. The QA tests
// after it (byte-counted 72 limit, same-password refusal) reuse that same
// session and don't depend on the dashboard settings; the last test
// deletes the user.
//
// Run: deno test --allow-net --allow-env --node-modules-dir=none supabase/tests/auth_settings.test.ts

import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { createClient, isAuthWeakPasswordError, type SupabaseClient } from 'jsr:@supabase/supabase-js@2.119.2';
import { adminClient, deleteScratchUser, requireEnv } from '../functions/_shared/testHelpers.ts';
import { MAX_PASSWORD_LENGTH, passwordLengthError } from '../functions/_shared/passwordPolicy.ts';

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

// One scratch user and one recovery-link redemption for the whole file,
// made on first use and deleted by the last test.
let scratchUserId: string | null = null;
let recoveryClient: Promise<SupabaseClient> | null = null;

function recoverySession(): Promise<SupabaseClient> {
  recoveryClient ??= (async () => {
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
    scratchUserId = created.user.id;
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
    return client;
  })();
  return recoveryClient;
}

Deno.test({
  name: 'AC2: a reset-link password change refuses breached, 7- and 73-character passwords and accepts 8 and 72',
  ignore: AC2_SKIP !== null,
  fn: async () => {
    {
      const client = await recoverySession();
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
    }
  },
});

// QA (spec 0090, reviewer's Unverified list): Supabase counts its 72 limit
// in UTF-8 bytes, and the app's rule (passwordPolicy.ts, mirrored by
// src/lib/accountSetup.js) must agree with it exactly at the top edge, or a
// password would pass our check and then fail at Supabase with Supabase's
// own wording. Independent of the dashboard settings (the 72-byte cap is
// Supabase's, not a setting), so this passes before and after Lynn's change.
Deno.test({
  name: 'QA: the reset-link 72 limit counts UTF-8 bytes, exactly as passwordLengthError() does',
  ignore: AC2_SKIP !== null,
  fn: async () => {
    const client = await recoverySession();
    const tail = (n: number) => randomPassword(n);
    // Random 2-byte letters (é, ü, ñ, ...), so the password is never on a breach list.
    const accented = (n: number) =>
      Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'éüñçàøåö'[b % 8]).join('');
    const probes: Array<[string, string]> = [
      ['36 accented letters (36 letters, 72 bytes)', accented(36)],
      ['30 accented letters + a paw emoji + 8 ASCII (72 bytes)', accented(30) + '🐾' + tail(8)],
      ['36 accented letters + 1 ASCII (37 letters, 73 bytes)', accented(36) + tail(1)],
      ["17 paw emoji + 5 ASCII (39 UTF-16 units, 73 bytes)", '🐾'.repeat(17) + tail(5)],
      ['72 ASCII', tail(72)],
      ['73 ASCII', tail(73)],
    ];
    const failures: string[] = [];
    for (const [label, password] of probes) {
      const bytes = new TextEncoder().encode(password).length;
      const appAccepts = passwordLengthError(password) === null;
      assertEquals(appAccepts, bytes <= MAX_PASSWORD_LENGTH, `${label}: app rule disagrees with its own byte count`);
      const { error } = await client.auth.updateUser({ password });
      const supabaseAccepts = !error;
      if (supabaseAccepts !== appAccepts) {
        failures.push(
          `${label} (${bytes} bytes): app ${appAccepts ? 'accepts' : 'refuses'}, Supabase ` +
            `${supabaseAccepts ? 'accepts' : `refuses (${error?.code}: ${error?.message})`}`,
        );
      }
    }
    assert(failures.length === 0, `App and Supabase disagree on the 72 limit:\n  - ${failures.join('\n  - ')}`);
  },
});

// QA: what Supabase answers when the new password equals the current one.
// setNewPassword() (src/lib/accountSetup.js) shows GENERIC_ERROR for any code
// other than weak_password and reports it to Sentry, so this is what a person
// who re-types their current password on the reset page sees (spec 0090 AC8
// "any other error"). Recorded here so a change in Supabase's code is noticed.
Deno.test({
  name: 'QA: re-saving the current password on a reset link is refused with code same_password',
  ignore: AC2_SKIP !== null,
  fn: async () => {
    const client = await recoverySession();
    const password = randomPassword(20);
    const first = await client.auth.updateUser({ password });
    assertEquals(first.error, null, `first save refused: ${first.error?.message}`);
    const again = await client.auth.updateUser({ password });
    assert(again.error, 'saving the same password twice was accepted');
    assertEquals(again.error.code, 'same_password', `unexpected code ${again.error.code}: ${again.error.message}`);
  },
});

Deno.test({
  name: 'cleanup: delete the scratch user',
  ignore: AC2_SKIP !== null,
  fn: async () => {
    if (scratchUserId) await deleteScratchUser(scratchUserId);
  },
});
