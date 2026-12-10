// Shared helpers for Deno tests that exercise deployed Edge Functions
// over HTTP against a real (non-production) Supabase project.
//
// These tests are integration tests, not unit tests: they call the
// already-deployed function via `fetch`, the same way the real frontend
// does, rather than importing and invoking the handler in-process. This
// is deliberate — the whole point is to catch auth/RLS/deploy-config
// problems a pure in-process unit test would miss.
//
// Required environment variables (TEST2_* live in .env.playwright — see
// .env.playwright.example — and
// docs/features/requirements-database-backups.md for the sibling
// pattern of scoping secrets to a specific project):
//   SUPABASE_URL              - the target backend's URL: CI's throwaway
//                                one (scripts/ci-backend/seed.mjs, spec 0093)
//                                or wysker-watch-dev, never production
//   SUPABASE_ANON_KEY          - that project's anon/publishable key
//   SUPABASE_SERVICE_ROLE_KEY  - that project's service-role key, used
//                                only to create/inspect/clean up scratch
//                                test data, never to bypass the guard
//                                behavior under test
//   TEST2_EMAIL / TEST2_PASSWORD - login for the allowlisted test2@
//                                account, used only to exercise the
//                                account_type='test' guard path

import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2.119.2';

export function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    throw new Error(
      `Missing required env var ${name}. These tests need SUPABASE_URL, ` +
        `SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, TEST2_EMAIL, and ` +
        `TEST2_PASSWORD set for wysker-watch-dev — see supabase/functions/_shared/testHelpers.ts.`,
    );
  }
  return value;
}

export function functionsUrl(functionName: string): string {
  return `${requireEnv('SUPABASE_URL')}/functions/v1/${functionName}`;
}

export function adminClient(): SupabaseClient {
  return createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'));
}

// A signed-in scratch user, plus the tools to act as them and clean them
// up afterward. `client` is scoped to this user's own session (RLS
// applies), matching how a real browser session behaves.
export interface ScratchUser {
  userId: string;
  email: string;
  accessToken: string;
  client: SupabaseClient;
}

let scratchCounter = 0;

// Creates a throwaway, pre-confirmed auth user with a random password and
// signs in as them. Email is deliberately outside the test1@/test2@/demo1@
// allowlist (classify_account_type) so it gets account_type='production' —
// these are synthetic accounts, not a fifth account type.
export async function createScratchUser(label: string): Promise<ScratchUser> {
  const admin = adminClient();
  scratchCounter += 1;
  const email = `ci-scratch-${Date.now()}-${scratchCounter}-${label}@wyskerwatch.com`;
  const password = crypto.randomUUID();

  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (createError || !created?.user) {
    throw new Error(`Failed to create scratch user ${email}: ${createError?.message}`);
  }

  const anon = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_ANON_KEY'));
  const { data: signedIn, error: signInError } = await anon.auth.signInWithPassword({ email, password });
  if (signInError || !signedIn?.session) {
    throw new Error(`Failed to sign in scratch user ${email}: ${signInError?.message}`);
  }

  return {
    userId: created.user.id,
    email,
    accessToken: signedIn.session.access_token,
    client: anon,
  };
}

// Best-effort cleanup — a scratch user that a test already deleted via
// delete-account will 404 here, which is expected, not a failure.
export async function deleteScratchUser(userId: string): Promise<void> {
  const admin = adminClient();
  await admin.auth.admin.deleteUser(userId).catch(() => {});
}

export async function signIn(email: string, password: string): Promise<ScratchUser> {
  const anon = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_ANON_KEY'));
  const { data, error } = await anon.auth.signInWithPassword({ email, password });
  if (error || !data?.session || !data.user) {
    throw new Error(`Failed to sign in ${email}: ${error?.message}`);
  }
  return {
    userId: data.user.id,
    email,
    accessToken: data.session.access_token,
    client: anon,
  };
}

// With no accessToken (a logged-out caller of a public function), the
// Publishable key is sent as the bearer token, as the app's own client does;
// the functions' JWT check refuses an empty one.
export async function callFunction(
  functionName: string,
  accessToken: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(functionsUrl(functionName), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken || requireEnv('SUPABASE_ANON_KEY')}`,
      apikey: requireEnv('SUPABASE_ANON_KEY'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body ?? {}),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// ── Public sign-up functions (spec 0093) ──────────────────────────────────

// Puts a scratch address on the suppression list, so sendEmail() records the
// attempt as 'suppressed' and never calls the email provider. Works with no
// provider key (CI's throwaway backend) and sends nothing from dev either.
export async function suppressEmail(email: string): Promise<void> {
  const { error } = await adminClient().from('email_suppressions').insert({ email, reason: 'bounced' });
  if (error) throw new Error(`email suppression failed: ${error.message}`);
}

// Removes what a scratch address left behind: its send log and suppression.
export async function forgetScratchEmail(email: string): Promise<void> {
  const admin = adminClient();
  await admin.from('email_logs').delete().eq('recipient_email', email);
  await admin.from('email_suppressions').delete().eq('email', email);
}

// Is this the throwaway backend on this computer? The whole hostname has to
// match, so a look-alike such as 127.0.0.1.example.com doesn't count.
export function isLocalBackend(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === '127.0.0.1' || hostname === 'localhost';
  } catch {
    return false;
  }
}

// The public sign-up functions allow 20 requests an hour per network address,
// which every test shares. Clears their counters so one test's requests don't
// count against the next. Throwaway backend only: on a hosted project these
// rows are other people's live abuse protection (and other runs' counters), so
// nothing is deleted there.
export async function clearSignupRateLimits(): Promise<void> {
  if (!isLocalBackend(requireEnv('SUPABASE_URL'))) return;
  for (const prefix of ['signup', 'beta-signup', 'early-adopter-signup']) {
    const { error } = await adminClient().from('rate_limit_hits').delete().like('rate_key', `${prefix}:%`);
    if (error) throw new Error(`rate limit cleanup failed: ${error.message}`);
  }
}

// ── Realistic test household (spec 0091, FR6) ─────────────────────────────
//
// One shared household for new security tests: a primary owner, two
// co-owners, a sitter on a sit that covers today, and a stranger, each a
// scratch user signed in exactly once (Supabase Auth limits sign-ins per
// IP). Everything is built the legitimate way, as the owner:
//   - the pet is created by the owner;
//   - co-owners are invited by email and linked only by their own
//     claim_pending_co_owner_invites() call;
//   - the sit covers today on the owner's calendar (scratch users have no
//     profiles.timezone, so UTC applies) and the sitter is invited by email
//     and linked only by their own claim_pending_sitter_invites() call;
//   - a daily check-in, a weight, a vaccination and a medication are
//     written through the owner's own client;
//   - two small files go into the owner's own folder in `uploads`: one is
//     the pet photo (pets.photo_path), the other is linked in pet_documents.
// The Secret-key admin client is used only to look up the weight
// observation type and, in cleanupHousehold(), to remove everything.

// A valid 1x1 PNG.
const HOUSEHOLD_PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='),
  (c) => c.charCodeAt(0),
);

export interface RealisticHousehold {
  owner: ScratchUser;
  coOwnerA: ScratchUser;
  coOwnerB: ScratchUser;
  sitter: ScratchUser;
  stranger: ScratchUser;
  petId: string;
  sitId: string;
  checkInId: string;
  weightId: string;
  vaccinationId: string;
  medicationId: string;
  documentId: string;
  photoPath: string;
  docPath: string;
}

type PartialHousehold = Partial<RealisticHousehold> & { users: ScratchUser[] };

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function must<T>(label: string, result: { data: T; error: { message: string } | null }): NonNullable<T> {
  if (result.error || result.data === null || result.data === undefined) {
    throw new Error(`${label} failed: ${result.error?.message ?? 'no row returned'}`);
  }
  return result.data as NonNullable<T>;
}

// `existing` reuses already signed-in users for those roles (a test that
// deletes the owner and rebuilds, spec 0094). The result's `users`, which
// cleanupHousehold() deletes, then holds only the users created here.
export async function buildRealisticHousehold(
  label = 'household',
  existing: Partial<Pick<RealisticHousehold, 'coOwnerA' | 'coOwnerB' | 'sitter' | 'stranger'>> = {},
): Promise<RealisticHousehold> {
  const partial: PartialHousehold = { users: [] };
  try {
    // allSettled, so a failed sign-in still lets the others be deleted.
    const roles = [
      ['owner', undefined],
      ['coowner-a', existing.coOwnerA],
      ['coowner-b', existing.coOwnerB],
      ['sitter', existing.sitter],
      ['stranger', existing.stranger],
    ] as const;
    const settled = await Promise.allSettled(
      roles.map(([role, user]) => user ? Promise.resolve(user) : createScratchUser(`${label}-${role}`)),
    );
    partial.users = settled.flatMap((s, i) => (s.status === 'fulfilled' && !roles[i][1] ? [s.value] : []));
    const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (failed) throw failed.reason;
    const [owner, coOwnerA, coOwnerB, sitter, stranger] = settled.map((s) => (s as PromiseFulfilledResult<ScratchUser>).value);
    Object.assign(partial, { owner, coOwnerA, coOwnerB, sitter, stranger });
    const o = owner.client;
    const today = utcToday();
    const tag = crypto.randomUUID();

    // Two files in the owner's own folder.
    const photoPath = `${owner.userId}/household-photo-${tag}.png`;
    const docPath = `${owner.userId}/household-doc-${tag}.png`;
    for (const path of [photoPath, docPath]) {
      const { error } = await o.storage.from('uploads').upload(path, HOUSEHOLD_PNG, { contentType: 'image/png' });
      if (error) throw new Error(`upload of ${path} failed: ${error.message}`);
    }
    partial.photoPath = photoPath;
    partial.docPath = docPath;

    const pet = must('pet insert', await o
      .from('pets')
      .insert({ name: 'Scratch Household Pet', created_by: owner.userId, photo_path: photoPath })
      .select('id')
      .single());
    partial.petId = pet.id;

    const doc = must('document link', await o
      .from('pet_documents')
      .insert({ pet_id: pet.id, storage_path: docPath, kind: 'vaccination' })
      .select('id')
      .single());
    partial.documentId = doc.id;

    // Co-owners: invited by email only, linked only by their own claim.
    for (const coOwner of [coOwnerA, coOwnerB]) {
      const { error: inviteError } = await o.from('pet_co_owners').insert({
        pet_id: pet.id, owner_id: owner.userId, created_by: owner.userId, co_owner_email: coOwner.email,
      });
      if (inviteError) throw new Error(`co-owner invite failed: ${inviteError.message}`);
      const { error: claimError } = await coOwner.client.rpc('claim_pending_co_owner_invites');
      if (claimError) throw new Error(`co-owner claim failed: ${claimError.message}`);
    }

    // A sit covering today (owner's calendar: UTC, no timezone saved).
    const sit = must('sit insert', await o
      .from('pet_sits')
      .insert({ created_by: owner.userId, pet_ids: [pet.id], start_date: today, end_date: today, sitter_name: 'Scratch Household Sitter' })
      .select('id')
      .single());
    partial.sitId = sit.id;
    const { error: sitInviteError } = await o.from('pet_sitter_access').insert({
      pet_sit_id: sit.id, owner_id: owner.userId, created_by: owner.userId, sitter_email: sitter.email,
    });
    if (sitInviteError) throw new Error(`sitter invite failed: ${sitInviteError.message}`);
    const { error: sitClaimError } = await sitter.client.rpc('claim_pending_sitter_invites');
    if (sitClaimError) throw new Error(`sitter claim failed: ${sitClaimError.message}`);

    // Records, written as the owner.
    const checkIn = must('check-in insert', await o
      .from('daily_check_ins')
      .insert({ pet_id: pet.id, created_by: owner.userId, check_in_date: today, status: 'great' })
      .select('id')
      .single());
    partial.checkInId = checkIn.id;

    const weightType = must('weight type lookup', await adminClient()
      .from('observation_types')
      .select('id')
      .eq('code', 'weight')
      .single());
    // A standalone weight, dated the way the Log weight sheet does (noon UTC).
    const weight = must('weight insert', await o
      .from('observations')
      .insert({
        pet_id: pet.id,
        created_by: owner.userId,
        daily_check_in_id: null,
        observation_type_id: weightType.id,
        numeric_value: 12.5,
        observed_at: `${today}T12:00:00.000Z`,
      })
      .select('id')
      .single());
    partial.weightId = weight.id;

    const vaccination = must('vaccination insert', await o
      .from('vaccinations')
      .insert({ pet_id: pet.id, created_by: owner.userId, vaccine_name: 'Scratch Rabies' })
      .select('id')
      .single());
    partial.vaccinationId = vaccination.id;

    const medication = must('medication insert', await o
      .from('medications')
      .insert({ pet_id: pet.id, created_by: owner.userId, name: 'Scratch Household Med', active: true })
      .select('id')
      .single());
    partial.medicationId = medication.id;

    return partial as RealisticHousehold;
  } catch (err) {
    await cleanupHousehold(partial);
    throw err;
  }
}

// Removes the household with the Secret-key admin client, the same way the
// other tests do: the sit, then the pet (its co-owner rows, records and
// pet_documents rows cascade), then the owner's files, then all five users.
// Safe on a half-built household and on null.
export async function cleanupHousehold(
  h: (Partial<RealisticHousehold> & { users?: ScratchUser[] }) | null,
): Promise<void> {
  if (!h) return;
  const admin = adminClient();
  // Cleanup never throws (it runs in finally blocks), but a failed delete is
  // logged so leftover test data on dev doesn't go unnoticed.
  const warn = (step: string, error: { message: string } | null) => {
    if (error) console.warn(`cleanupHousehold: ${step} failed: ${error.message}`);
  };
  if (h.petId) {
    warn('delete pet_sits', (await admin.from('pet_sits').delete().contains('pet_ids', [h.petId])).error);
    warn('delete pet', (await admin.from('pets').delete().eq('id', h.petId)).error);
  }
  if (h.owner) {
    const folder = h.owner.userId;
    const { data: files, error: listError } = await admin.storage.from('uploads').list(folder, { limit: 100 });
    warn('list owner files', listError);
    if (files?.length) {
      const { error } = await admin.storage.from('uploads').remove(
        files.map((f: { name: string }) => `${folder}/${f.name}`),
      );
      warn('remove owner files', error);
    }
  }
  const users = h.users ?? [h.owner, h.coOwnerA, h.coOwnerB, h.sitter, h.stranger];
  for (const user of users) if (user) await deleteScratchUser(user.userId);
}
