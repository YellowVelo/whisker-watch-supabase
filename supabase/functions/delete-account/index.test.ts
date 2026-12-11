// Integration tests for the deployed delete-account Edge Function, run
// against wysker-watch-dev over HTTP (see _shared/testHelpers.ts for the
// required env vars).
//
// Two kinds of accounts are used here, deliberately:
//   - Throwaway scratch accounts (account_type='production') for the
//     happy-path deletion mechanics — these are meant to be destroyed by
//     the test, that's the point.
//   - The real, shared test2@wyskerwatch.com account, ONLY to prove the
//     account_type='test'/'demo' guard actually refuses the call and
//     leaves the account intact. This test must never let that account
//     actually get deleted — if the guard assertion ever starts failing,
//     stop and fix the guard before re-running against a real project.
//
// Run: deno test --allow-net --allow-env supabase/functions/delete-account/index.test.ts
//
// The retry test at the end (spec 0094 FR11) also forces a database error
// for state S0. That needs a direct database connection (SUPABASE_DB_URL),
// so S0 runs only on the throwaway backend and is skipped on a hosted one.

import { assert, assertEquals, assertExists } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import postgres from 'npm:postgres@3.4.7';
import {
  adminClient,
  buildRealisticHousehold,
  callFunction,
  cleanupHousehold,
  createScratchUser,
  deleteScratchUser,
  isLocalBackend,
  type RealisticHousehold,
  requireEnv,
  signIn,
  type ScratchUser,
} from '../_shared/testHelpers.ts';
import { listFolderPaths, removePaths } from '../_shared/storageFiles.ts';

async function createPet(owner: ScratchUser, name: string): Promise<string> {
  const { data, error } = await owner.client.from('pets').insert({ name, created_by: owner.userId }).select('id').single();
  if (error || !data) throw new Error(`Failed to create pet: ${error?.message}`);
  return data.id as string;
}

// A valid 1x1 PNG.
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='),
  (c) => c.charCodeAt(0),
);

async function upload(user: ScratchUser, name: string): Promise<string> {
  const path = `${user.userId}/${name}`;
  const { error } = await user.client.storage.from('uploads').upload(path, PNG, { contentType: 'image/png' });
  if (error) throw new Error(`upload ${name} failed: ${error.message}`);
  return path;
}

// One check-in and one vaccination entered by `user` on `petId`, through
// the user's own session (RLS applies, as in the app).
async function enterRecords(user: ScratchUser, petId: string, daysAgo: number): Promise<void> {
  const date = new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10);
  const { error: ciError } = await user.client.from('daily_check_ins')
    .insert({ pet_id: petId, check_in_date: date, status: 'great', created_by: user.userId });
  if (ciError) throw new Error(`check-in insert failed: ${ciError.message}`);
  const { error: vError } = await user.client.from('vaccinations')
    .insert({ pet_id: petId, vaccine_name: `Scratch Vaccine ${daysAgo}`, created_by: user.userId });
  if (vError) throw new Error(`vaccination insert failed: ${vError.message}`);
}

async function folderNames(userId: string): Promise<string[]> {
  const { data } = await adminClient().storage.from('uploads').list(userId, { limit: 1000 });
  return (data ?? []).map((f: { name: string }) => f.name);
}

async function linkCoOwner(owner: ScratchUser, coOwner: ScratchUser, petId: string): Promise<void> {
  const admin = adminClient();
  const { error } = await admin.from('pet_co_owners').insert({
    pet_id: petId,
    owner_id: owner.userId,
    created_by: owner.userId,
    co_owner_email: coOwner.email,
    co_owner_user_id: coOwner.userId,
  });
  if (error) throw new Error(`Failed to link co-owner: ${error.message}`);
}

Deno.test('delete-account: guard refuses for the test2@ account and leaves it intact', async () => {
  const test2 = await signIn(requireEnv('TEST2_EMAIL'), requireEnv('TEST2_PASSWORD'));

  const { status, json } = await callFunction('delete-account', test2.accessToken);

  assertEquals(status, 403);
  assertExists(json.error);

  // Confirm the account genuinely still exists and can still log in —
  // this is the whole point of the guard.
  const admin = adminClient();
  const { data: stillThere, error } = await admin.auth.admin.getUserById(test2.userId);
  assertEquals(error, null);
  assertExists(stillThere?.user);

  const reSignIn = await signIn(requireEnv('TEST2_EMAIL'), requireEnv('TEST2_PASSWORD'));
  assertEquals(reSignIn.userId, test2.userId);
});

Deno.test('delete-account: sole owner delete removes account, pets, and cascaded data', async () => {
  const owner = await createScratchUser('delacct-sole');
  let cleaned = false;
  try {
    const petId = await createPet(owner, 'Scratch Delacct Pet');

    const { status, json } = await callFunction('delete-account', owner.accessToken);

    assertEquals(status, 200);
    assertEquals(json.success, true);
    cleaned = true;

    const admin = adminClient();
    const { data: userAfter, error: userError } = await admin.auth.admin.getUserById(owner.userId);
    assertEquals(userAfter?.user ?? null, null);
    assertExists(userError);

    const { data: petAfter } = await admin.from('pets').select('id').eq('id', petId).maybeSingle();
    assertEquals(petAfter, null);
  } finally {
    if (!cleaned) await deleteScratchUser(owner.userId);
  }
});

Deno.test('delete-account: primary owner with a linked co-owner transfers ownership on deletion', async () => {
  const owner = await createScratchUser('delacct-transfer-owner');
  const coOwner = await createScratchUser('delacct-transfer-coowner');
  let ownerCleaned = false;
  try {
    const petId = await createPet(owner, 'Scratch Delacct Transfer Pet');
    await linkCoOwner(owner, coOwner, petId);

    const { status, json } = await callFunction('delete-account', owner.accessToken);
    assertEquals(status, 200);
    assertEquals(json.success, true);
    ownerCleaned = true;

    const admin = adminClient();
    const { data: petAfter } = await admin.from('pets').select('created_by').eq('id', petId).single();
    assertEquals(petAfter?.created_by, coOwner.userId);

    const { data: notif } = await admin
      .from('notifications')
      .select('id')
      .eq('user_id', coOwner.userId)
      .eq('type', 'ownership_transfer')
      .limit(1)
      .maybeSingle();
    assertExists(notif);
  } finally {
    if (!ownerCleaned) await deleteScratchUser(owner.userId);
    await deleteScratchUser(coOwner.userId);
  }
});

Deno.test('delete-account: co-owner deleting their own account leaves the pet with its primary owner', async () => {
  const owner = await createScratchUser('delacct-leave-owner');
  const coOwner = await createScratchUser('delacct-leave-coowner');
  let coOwnerCleaned = false;
  try {
    const petId = await createPet(owner, 'Scratch Delacct Leave Pet');
    await linkCoOwner(owner, coOwner, petId);

    const { status, json } = await callFunction('delete-account', coOwner.accessToken);
    assertEquals(status, 200);
    assertEquals(json.success, true);
    coOwnerCleaned = true;

    const admin = adminClient();
    const { data: petAfter } = await admin.from('pets').select('created_by').eq('id', petId).single();
    assertEquals(petAfter?.created_by, owner.userId);

    const { data: coOwnerRow } = await admin
      .from('pet_co_owners')
      .select('id')
      .eq('pet_id', petId)
      .eq('co_owner_user_id', coOwner.userId)
      .maybeSingle();
    assertEquals(coOwnerRow, null);

    const { data: notif } = await admin
      .from('notifications')
      .select('id')
      .eq('user_id', owner.userId)
      .eq('type', 'co_owner_removed')
      .limit(1)
      .maybeSingle();
    assertExists(notif);
  } finally {
    await deleteScratchUser(owner.userId);
    if (!coOwnerCleaned) await deleteScratchUser(coOwner.userId);
  }
});

Deno.test('delete-account: 3-person household keeps every record, every co-owner, the files and the sit (spec 0075)', async () => {
  const owner = await createScratchUser('delacct3-owner');
  const first = await createScratchUser('delacct3-first');
  const second = await createScratchUser('delacct3-second');
  const sitter = await createScratchUser('delacct3-sitter');
  const admin = adminClient();
  let ownerCleaned = false;
  try {
    const photoPath = await upload(owner, 'photo.png');
    const docPath = await upload(owner, 'scan.png');
    const { data: pet, error: petError } = await owner.client.from('pets')
      .insert({ name: 'Scratch Household Pet', created_by: owner.userId, photo_path: photoPath })
      .select('id').single();
    if (petError || !pet) throw new Error(`pet insert failed: ${petError?.message}`);
    const petId = pet.id as string;
    const { error: docError } = await owner.client.from('pet_documents')
      .insert({ pet_id: petId, storage_path: docPath, kind: 'vaccination' });
    if (docError) throw new Error(`document link failed: ${docError.message}`);

    await linkCoOwner(owner, first, petId);
    await linkCoOwner(owner, second, petId);
    await enterRecords(owner, petId, 1);
    await enterRecords(first, petId, 2);
    await enterRecords(second, petId, 3);

    const { data: sit, error: sitError } = await admin.from('pet_sits')
      .insert({ created_by: owner.userId, pet_ids: [petId], start_date: '2030-03-01', end_date: '2030-03-05' })
      .select('id').single();
    if (sitError || !sit) throw new Error(`sit insert failed: ${sitError?.message}`);
    const { error: psaError } = await admin.from('pet_sitter_access').insert({
      pet_sit_id: sit.id, owner_id: owner.userId, created_by: owner.userId,
      sitter_email: sitter.email, sitter_user_id: sitter.userId,
    });
    if (psaError) throw new Error(`sitter invite insert failed: ${psaError.message}`);

    // A previous attempt that got through the database step and then
    // failed: the retry must not transfer or notify twice (AC9).
    const { error: prepError } = await admin.rpc('prepare_account_deletion', {
      p_user_id: owner.userId, p_folder_paths: [],
    });
    if (prepError) throw new Error(`prepare_account_deletion failed: ${prepError.message}`);

    const { status, json } = await callFunction('delete-account', owner.accessToken);
    assertEquals(status, 200, JSON.stringify(json));
    ownerCleaned = true;

    const { data: petAfter } = await admin.from('pets').select('created_by').eq('id', petId).single();
    assertEquals(petAfter?.created_by, first.userId, 'the oldest co-owner becomes primary');

    const { data: checkIns } = await admin.from('daily_check_ins').select('created_by').eq('pet_id', petId);
    const { data: vaccines } = await admin.from('vaccinations').select('created_by').eq('pet_id', petId);
    assertEquals(checkIns?.length, 3, "every check-in survives, including the departed owner's");
    assertEquals(vaccines?.length, 3, "every vaccination survives, including the departed owner's");
    assertEquals(checkIns?.filter((r) => r.created_by === null).length, 1, "the departed owner's entry has no name");

    const { data: secondSees } = await second.client.from('pets').select('id').eq('id', petId);
    assertEquals(secondSees?.length, 1, 'the second co-owner keeps access');
    const { data: secondRecords } = await second.client.from('vaccinations').select('id').eq('pet_id', petId);
    assertEquals(secondRecords?.length, 3, 'the second co-owner sees all records');

    for (const viewer of [first, second]) {
      for (const path of [photoPath, docPath]) {
        const { data, error } = await viewer.client.storage.from('uploads').createSignedUrl(path, 60);
        assertEquals(error, null, `${viewer.email} can open ${path}`);
        assertExists(data?.signedUrl);
      }
    }

    const { data: sitAfter } = await admin.from('pet_sits').select('created_by').eq('id', sit.id).single();
    assertEquals(sitAfter?.created_by, first.userId, 'the sit passes to the new owner');
    const { data: psaAfter } = await admin.from('pet_sitter_access').select('owner_id').eq('pet_sit_id', sit.id);
    assertEquals(psaAfter?.[0]?.owner_id, first.userId, 'the sitter invite survives, under the new owner');

    const { data: transfers } = await admin.from('notifications').select('id')
      .eq('user_id', first.userId).eq('type', 'ownership_transfer');
    assertEquals(transfers?.length, 1, 'exactly one transfer notification, despite the retry');
  } finally {
    for (const u of [owner, first, second]) {
      const names = await folderNames(u.userId);
      if (names.length) await admin.storage.from('uploads').remove(names.map((n) => `${u.userId}/${n}`));
    }
    if (!ownerCleaned) await deleteScratchUser(owner.userId);
    await deleteScratchUser(first.userId);
    await deleteScratchUser(second.userId);
    await deleteScratchUser(sitter.userId);
  }
});

Deno.test("delete-account: a departing co-owner's records stay with the pet (spec 0075)", async () => {
  const owner = await createScratchUser('delacct-rec-owner');
  const coOwner = await createScratchUser('delacct-rec-coowner');
  const admin = adminClient();
  let coOwnerCleaned = false;
  try {
    const petId = await createPet(owner, 'Scratch Records Pet');
    await linkCoOwner(owner, coOwner, petId);
    await enterRecords(coOwner, petId, 1);

    const { status } = await callFunction('delete-account', coOwner.accessToken);
    assertEquals(status, 200);
    coOwnerCleaned = true;

    const { data: vaccines } = await admin.from('vaccinations').select('created_by').eq('pet_id', petId);
    assertEquals(vaccines?.length, 1, "the co-owner's vaccination survives");
    assertEquals(vaccines?.[0]?.created_by, null);
    const { data: checkIns } = await owner.client.from('daily_check_ins').select('id').eq('pet_id', petId);
    assertEquals(checkIns?.length, 1, "the owner still sees the co-owner's check-in");
  } finally {
    await deleteScratchUser(owner.userId);
    if (!coOwnerCleaned) await deleteScratchUser(coOwner.userId);
  }
});

Deno.test('delete-account: deletes a solo pet\'s files and every file in the folder, past 100 (spec 0075)', async () => {
  const owner = await createScratchUser('delacct-files');
  const admin = adminClient();
  let cleaned = false;
  try {
    const photoPath = await upload(owner, 'photo.png');
    const docPath = await upload(owner, 'scan.png');
    for (let i = 0; i < 101; i++) await upload(owner, `extra-${String(i).padStart(3, '0')}.png`);
    const { data: pet, error: petError } = await owner.client.from('pets')
      .insert({ name: 'Scratch Files Pet', created_by: owner.userId, photo_path: photoPath })
      .select('id').single();
    if (petError || !pet) throw new Error(`pet insert failed: ${petError?.message}`);
    await owner.client.from('pet_documents').insert({ pet_id: pet.id, storage_path: docPath, kind: 'bloodwork' });
    assertEquals((await folderNames(owner.userId)).length, 103);

    const { status } = await callFunction('delete-account', owner.accessToken);
    assertEquals(status, 200);
    cleaned = true;

    assertEquals(await folderNames(owner.userId), [], 'every file is gone');
    const { data: petAfter } = await admin.from('pets').select('id').eq('id', pet.id).maybeSingle();
    assertEquals(petAfter, null);
  } finally {
    const names = await folderNames(owner.userId);
    if (names.length) await admin.storage.from('uploads').remove(names.map((n) => `${owner.userId}/${n}`));
    if (!cleaned) await deleteScratchUser(owner.userId);
  }
});

Deno.test('delete-account: a sitter deleting their account removes their invite (spec 0075)', async () => {
  const owner = await createScratchUser('delacct-sit-owner');
  const sitter = await createScratchUser('delacct-sit-sitter');
  const admin = adminClient();
  let sitterCleaned = false;
  try {
    const petId = await createPet(owner, 'Scratch Sitter Pet');
    const { data: sit } = await admin.from('pet_sits')
      .insert({ created_by: owner.userId, pet_ids: [petId], start_date: '2030-04-01', end_date: '2030-04-02' })
      .select('id').single();
    await admin.from('pet_sitter_access').insert({
      pet_sit_id: sit!.id, owner_id: owner.userId, created_by: owner.userId,
      sitter_email: sitter.email, sitter_user_id: sitter.userId,
    });

    const { status } = await callFunction('delete-account', sitter.accessToken);
    assertEquals(status, 200);
    sitterCleaned = true;

    const { data: invites } = await admin.from('pet_sitter_access').select('id').eq('pet_sit_id', sit!.id);
    assertEquals(invites?.length, 0, 'the invite row is removed, not just unlinked');
  } finally {
    await deleteScratchUser(owner.userId);
    if (!sitterCleaned) await deleteScratchUser(sitter.userId);
  }
});

// ── Retrying a half-finished deletion (spec 0094 FR11, AC8) ───────────────
//
// For each state the first try's steps are done by hand (S0: a forced
// database error; S4: a whole real call), then the real function is called.
// "Fully deleted" is assertFullyDeleted() below.

const RETRY_ERROR = "We couldn't delete your account. Please try again. If it keeps failing, contact support.";
const EXTRA_FILES = 150; // S2: enough that more than 100 remain after a part-removal
const REMOVED_BEFORE_RETRY = 40;
const RECORD_TABLES = ['daily_check_ins', 'observations', 'vaccinations', 'medications', 'pet_documents'];

type Row = Record<string, unknown>;

interface Deletion extends RealisticHousehold {
  users: ScratchUser[];
  sharedWithAId: string; // owner's pet, co-owned by A only
  sharedWithBId: string; // owner's pet, co-owned by B only
  soloId: string; // owner's pet, no co-owner
  othersPetId: string; // B's pet, co-owned by the owner
  othersPhotoPath: string;
  cancelSitId: string; // covers sharedWithA + sharedWithB: no one else owns both
  soloSitId: string; // covers only the solo pet
  bystanderEmail: string; // a signup row that isn't the owner's
}

async function ok<T extends { error: { message: string } | null }>(label: string, query: PromiseLike<T>): Promise<T> {
  const result = await query;
  if (result.error) throw new Error(`${label} failed: ${result.error.message}`);
  return result;
}

async function rows(label: string, query: PromiseLike<{ data: unknown; error: { message: string } | null }>) {
  return ((await ok(label, query)).data ?? []) as Row[];
}

// A pet owned by `owner`, co-owned by `coOwners`, invited and claimed the
// way the app does it.
async function sharedPet(owner: ScratchUser, coOwners: ScratchUser[], fields: Row): Promise<string> {
  const { data } = await ok('pet insert', owner.client.from('pets')
    .insert({ ...fields, created_by: owner.userId }).select('id').single());
  const petId = data!.id as string;
  for (const coOwner of coOwners) {
    await ok('co-owner invite', owner.client.from('pet_co_owners').insert({
      pet_id: petId, owner_id: owner.userId, created_by: owner.userId, co_owner_email: coOwner.email,
    }));
    await ok('co-owner claim', coOwner.client.rpc('claim_pending_co_owner_invites'));
  }
  return petId;
}

async function ownerSit(owner: ScratchUser, sitter: ScratchUser, petIds: string[]): Promise<string> {
  const { data } = await ok('sit insert', owner.client.from('pet_sits')
    .insert({ created_by: owner.userId, pet_ids: petIds, start_date: '2030-03-01', end_date: '2030-03-05' })
    .select('id').single());
  await ok('sitter invite', owner.client.from('pet_sitter_access').insert({
    pet_sit_id: data!.id, owner_id: owner.userId, created_by: owner.userId, sitter_email: sitter.email,
  }));
  await ok('sitter claim', sitter.client.rpc('claim_pending_sitter_invites'));
  return data!.id as string;
}

async function addExtras(d: Deletion): Promise<void> {
  const soloPhoto = await upload(d.owner, 'solo-photo.png');
  const soloDoc = await upload(d.owner, 'solo-doc.png');
  d.soloId = await sharedPet(d.owner, [], { name: 'Scratch Solo Pet', photo_path: soloPhoto });
  await ok('solo document', d.owner.client.from('pet_documents')
    .insert({ pet_id: d.soloId, storage_path: soloDoc, kind: 'bloodwork' }));
  await enterRecords(d.owner, d.soloId, 1);

  d.sharedWithAId = await sharedPet(d.owner, [d.coOwnerA], { name: 'Scratch Shared A' });
  d.sharedWithBId = await sharedPet(d.owner, [d.coOwnerB], { name: 'Scratch Shared B' });
  await enterRecords(d.owner, d.sharedWithAId, 1);
  await enterRecords(d.owner, d.sharedWithBId, 1);
  await enterRecords(d.coOwnerA, d.petId, 2);

  d.othersPhotoPath = await upload(d.coOwnerB, `others-${crypto.randomUUID()}.png`);
  d.othersPetId = await sharedPet(d.coOwnerB, [d.owner], {
    name: 'Scratch Others Pet', photo_path: d.othersPhotoPath,
  });
  await enterRecords(d.owner, d.othersPetId, 1);
  await enterRecords(d.coOwnerB, d.othersPetId, 2);

  d.cancelSitId = await ownerSit(d.owner, d.sitter, [d.sharedWithAId, d.sharedWithBId]);
  d.soloSitId = await ownerSit(d.owner, d.sitter, [d.soloId]);

  const admin = adminClient();
  d.bystanderEmail = `ci-scratch-bystander-${crypto.randomUUID()}@wyskerwatch.com`;
  for (const email of [d.owner.email, d.bystanderEmail]) {
    await ok('beta signup', admin.from('beta_signups').insert({
      email, condition_status: 'x', tracking_method: 'x', frustration: 'x', beta_comfort: 'x',
    }));
    await ok('early adopter', admin.from('early_adopters').insert({
      first_name: 'Scratch', email, consented_at: new Date().toISOString(),
    }));
  }
  // Start every state with no notifications, so the counts below are exact.
  await ok('notification reset', admin.from('notifications').delete().in('user_id', userIds(d)));
}

function userIds(d: Deletion): string[] {
  return [d.owner, d.coOwnerA, d.coOwnerB, d.sitter, d.stranger].map((u) => u.userId);
}

function petIds(d: Deletion): string[] {
  return [d.petId, d.sharedWithAId, d.sharedWithBId, d.soloId, d.othersPetId].filter(Boolean);
}

async function folder(userId: string): Promise<string[]> {
  return (await listFolderPaths(adminClient(), userId)).sort();
}

// Everything the deletion could touch, in a stable order.
async function snapshot(d: Deletion) {
  const admin = adminClient();
  const emails = [d.owner.email, d.bystanderEmail];
  const table = (name: string, column: string, values: string[]) =>
    rows(`read ${name}`, admin.from(name).select('*').in(column, values).order('id'));
  const records: Record<string, Row[]> = {};
  for (const name of RECORD_TABLES) records[name] = await table(name, 'pet_id', petIds(d));
  const { data: login } = await admin.auth.admin.getUserById(d.owner.userId);
  return {
    loginId: login.user?.id ?? null,
    profiles: await table('profiles', 'id', userIds(d)),
    pets: await table('pets', 'id', petIds(d)),
    coOwners: await table('pet_co_owners', 'pet_id', petIds(d)),
    sits: await table('pet_sits', 'id', [d.sitId, d.cancelSitId, d.soloSitId]),
    sitters: await table('pet_sitter_access', 'pet_sit_id', [d.sitId, d.cancelSitId, d.soloSitId]),
    records,
    notifications: await table('notifications', 'user_id', userIds(d)),
    betaSignups: await table('beta_signups', 'email', emails),
    earlyAdopters: await table('early_adopters', 'email', emails),
    files: [await folder(d.owner.userId), await folder(d.coOwnerA.userId), await folder(d.coOwnerB.userId)],
  };
}

// A record with the leaving owner's name cleared, ignoring edit times.
function withoutOwner(list: Row[], ownerId: string): Row[] {
  return list.map((row) => {
    const copy = { ...row };
    delete copy.updated_at;
    for (const column of ['created_by', 'uploaded_by']) if (copy[column] === ownerId) copy[column] = null;
    return copy;
  });
}

async function assertFullyDeleted(d: Deletion, before: Awaited<ReturnType<typeof snapshot>>): Promise<void> {
  const admin = adminClient();
  const after = await snapshot(d);
  const gone = d.owner.userId;
  const a = d.coOwnerA.userId;
  const b = d.coOwnerB.userId;

  // No login, no profile.
  const { error: loginError } = await admin.auth.admin.getUserById(gone);
  assertEquals(loginError?.code, 'user_not_found');
  assertEquals(after.profiles.map((p) => p.id), before.profiles.map((p) => p.id).filter((id) => id !== gone));

  // The solo pet is gone with its records; shared pets are passed on.
  const owners = Object.fromEntries(after.pets.map((p) => [p.id, p.created_by]));
  assertEquals(owners, {
    [d.petId]: a, // the oldest co-owner
    [d.sharedWithAId]: a,
    [d.sharedWithBId]: b,
    [d.othersPetId]: b,
  });
  for (const name of RECORD_TABLES) {
    assertEquals(
      withoutOwner(after.records[name], gone),
      withoutOwner(before.records[name].filter((r) => r.pet_id !== d.soloId), gone),
      `${name}: every record of a surviving pet is kept, with only the owner's name cleared`,
    );
    assertEquals(after.records[name].filter((r) => r.created_by === gone || r.uploaded_by === gone), [], name);
  }
  // Only B is left as a co-owner, of the household pet, under the new owner.
  assertEquals(
    after.coOwners.map((c) => [c.pet_id, c.co_owner_user_id, c.owner_id, c.created_by]),
    [[d.petId, b, a, a]],
  );

  // The household sit is handed over; the other two are gone, invites too.
  assertEquals(after.sits.map((s) => [s.id, s.created_by, s.pet_ids]), [[d.sitId, a, [d.petId]]]);
  assertEquals(
    after.sitters.map((s) => [s.pet_sit_id, s.owner_id, s.created_by, s.sitter_user_id]),
    [[d.sitId, a, a, d.sitter.userId]],
  );

  // Each person is told once.
  const told: Record<string, string[]> = {};
  for (const n of after.notifications) (told[n.user_id as string] ??= []).push(n.type as string);
  for (const types of Object.values(told)) types.sort();
  assertEquals(told, {
    [a]: ['ownership_transfer', 'ownership_transfer', 'pet_sit_cancelled', 'pet_sit_transferred'],
    [b]: ['co_owner_removed', 'ownership_transfer', 'pet_sit_cancelled'],
  });

  // The owner's signup rows are gone; someone else's stay.
  assertEquals(after.betaSignups.map((r) => r.email), [d.bystanderEmail]);
  assertEquals(after.earlyAdopters.map((r) => r.email), [d.bystanderEmail]);

  // No file left but the ones a surviving pet uses; other folders untouched.
  assertEquals(after.files, [[d.docPath, d.photoPath].sort(), before.files[1], before.files[2]]);
  for (const viewer of [d.coOwnerA, d.coOwnerB]) {
    for (const path of [d.photoPath, d.docPath]) {
      const { data, error } = await viewer.client.storage.from('uploads').download(path);
      assertEquals(error, null, 'a remaining owner can still open the file');
      assertEquals(data?.size, PNG.length);
    }
  }
}

// A call that has no account behind it any more: exact refusal, no change.
async function assertSignedOut(d: Deletion): Promise<void> {
  const before = await snapshot(d);
  const { status, json } = await callFunction('delete-account', d.owner.accessToken);
  assertEquals(status, 401);
  assertEquals(json, { error: 'Unauthorized' });
  assertEquals(await snapshot(d), before);
}

async function retryAndAssert(d: Deletion, before: Awaited<ReturnType<typeof snapshot>>): Promise<void> {
  const { status, json } = await callFunction('delete-account', d.owner.accessToken);
  assertEquals(status, 200, JSON.stringify(json));
  assertEquals(json, { success: true });
  await assertFullyDeleted(d, before);
  await assertSignedOut(d); // a second retry changes nothing
}

// The function's own database step, as a first try would have run it.
async function runDatabaseStep(d: Deletion): Promise<string[]> {
  const { data } = await ok('prepare_account_deletion', adminClient().rpc('prepare_account_deletion', {
    p_user_id: d.owner.userId, p_folder_paths: await folder(d.owner.userId),
  }));
  return (data as { files_to_delete: string[] }).files_to_delete;
}

// Makes prepare_account_deletion() fail near its end (deleting the owner's
// beta signup, after the pets, links and sits), for this owner only. The
// trigger lives outside public and is removed whatever happens.
async function withDatabaseFault(email: string, run: () => Promise<void>): Promise<void> {
  const url = requireEnv('SUPABASE_DB_URL');
  assert(isLocalBackend(url), 'the fault is only ever forced on the throwaway backend');
  assert(/^[a-z0-9@.-]+$/.test(email), 'unexpected scratch address');
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql.unsafe(`
      create schema test_fault;
      create function test_fault.fail() returns trigger language plpgsql as
        $$ begin raise exception 'spec 0094 forced fault'; end $$;
      create trigger spec_0094_forced_fault before delete on public.beta_signups
        for each row when (old.email = '${email}') execute function test_fault.fail();
    `);
    await run();
  } finally {
    await sql.unsafe(`
      drop trigger if exists spec_0094_forced_fault on public.beta_signups;
      drop schema if exists test_fault cascade;
    `);
    await sql.end();
  }
}

// Never throws on a half-deleted household. The reused users are kept.
async function cleanupDeletion(d: Deletion): Promise<void> {
  const admin = adminClient();
  const warn = (step: string, error: { message: string } | null) => {
    if (error) console.warn(`cleanupDeletion: ${step} failed: ${error.message}`);
  };
  const pets = petIds(d);
  warn('sits', (await admin.from('pet_sits').delete().overlaps('pet_ids', pets)).error);
  warn('pets', (await admin.from('pets').delete().in('id', pets)).error);
  const emails = [d.owner.email, d.bystanderEmail].filter(Boolean);
  for (const name of ['beta_signups', 'early_adopters']) {
    warn(name, (await admin.from(name).delete().in('email', emails)).error);
  }
  for (const user of [d.owner, d.coOwnerB]) {
    const paths = await folder(user.userId);
    const message = await removePaths(admin, paths);
    warn('files', message ? { message } : null);
  }
  await cleanupHousehold({ ...d, users: [d.owner] });
}

Deno.test('delete-account: retrying from every half-finished state ends fully deleted (spec 0094 AC8)', async (t) => {
  // Signed in once, reused by every state; only the owner is new each time.
  const shared: Partial<Pick<RealisticHousehold, 'coOwnerA' | 'coOwnerB' | 'sitter' | 'stranger'>> = {};
  const created: ScratchUser[] = [];

  async function withDeletion(label: string, run: (d: Deletion) => Promise<void>): Promise<void> {
    const household = await buildRealisticHousehold(`retry-${label}`, shared) as Deletion;
    const { coOwnerA, coOwnerB, sitter, stranger } = household;
    Object.assign(shared, { coOwnerA, coOwnerB, sitter, stranger });
    created.push(...household.users.filter((u) => u !== household.owner));
    try {
      await addExtras(household);
      await run(household);
    } finally {
      await cleanupDeletion(household);
    }
  }

  try {
    await t.step({
      name: 'S0: the database step fails partway: nothing changed, the retry completes',
      ignore: !isLocalBackend(Deno.env.get('SUPABASE_URL') ?? ''),
      fn: () =>
        withDeletion('s0', async (d) => {
          const before = await snapshot(d);
          await withDatabaseFault(d.owner.email, async () => {
            // The fault itself, so the 500 below can't be some other failure.
            const direct = await adminClient().rpc('prepare_account_deletion', {
              p_user_id: d.owner.userId, p_folder_paths: [],
            });
            assertEquals(direct.error?.message, 'spec 0094 forced fault');
            for (let attempt = 1; attempt <= 2; attempt++) {
              const { status, json } = await callFunction('delete-account', d.owner.accessToken);
              assertEquals(status, 500);
              assertEquals(json, { error: RETRY_ERROR });
              assertEquals(await snapshot(d), before, `nothing changed (attempt ${attempt})`);
            }
          });
          await retryAndAssert(d, before);
        }),
    });

    await t.step('S1: stopped after the database step', () =>
      withDeletion('s1', async (d) => {
        const before = await snapshot(d);
        await runDatabaseStep(d);
        const partial = await snapshot(d);
        assertEquals(partial.loginId, d.owner.userId);
        assertEquals(partial.pets.filter((p) => p.created_by === d.owner.userId).map((p) => p.id), [d.soloId]);
        assertEquals(partial.files, before.files);
        await retryAndAssert(d, before);
      }));

    await t.step('S2: stopped after some of more than 100 files were removed', () =>
      withDeletion('s2', async (d) => {
        for (let i = 0; i < EXTRA_FILES; i += 10) {
          await Promise.all(
            Array.from({ length: 10 }, (_, j) => upload(d.owner, `extra-${String(i + j).padStart(3, '0')}.png`)),
          );
        }
        const before = await snapshot(d);
        const files = await runDatabaseStep(d);
        assertEquals(files.length, EXTRA_FILES + 2, 'the extras plus the solo photo and document');
        assertEquals(await removePaths(adminClient(), files.slice(0, REMOVED_BEFORE_RETRY)), null);
        // The two files a surviving pet uses are still there too.
        const left = (await folder(d.owner.userId)).length;
        assertEquals(left, before.files[0].length - REMOVED_BEFORE_RETRY);
        assert(left - 2 > 100, 'more than 100 files are still to be removed');
        await retryAndAssert(d, before);
      }));

    await t.step('S3: stopped after all files were removed, the login still there', () =>
      withDeletion('s3', async (d) => {
        const before = await snapshot(d);
        assertEquals(await removePaths(adminClient(), await runDatabaseStep(d)), null);
        assertEquals(await folder(d.owner.userId), [d.docPath, d.photoPath].sort());
        assertEquals((await snapshot(d)).loginId, d.owner.userId);
        await retryAndAssert(d, before);
      }));

    await t.step('S4: the login is gone but the reply never arrived: refused, nothing changes', () =>
      withDeletion('s4', async (d) => {
        const before = await snapshot(d);
        const first = await callFunction('delete-account', d.owner.accessToken);
        assertEquals(first.status, 200, JSON.stringify(first.json));
        await assertSignedOut(d);
        await assertFullyDeleted(d, before);
      }));
  } finally {
    for (const user of created) await deleteScratchUser(user.userId);
  }
});
