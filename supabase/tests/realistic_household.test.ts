// Integration test for spec 0091 (FR6, AC8): the shared realistic household
// (_shared/testHelpers.ts buildRealisticHousehold) and who can see what in
// it. Run against wysker-watch-dev.
//
// The household is built once: a primary owner, two co-owners, a sitter on a
// sit covering today, and a stranger, each a scratch user signed in exactly
// once (Supabase Auth limits sign-ins per IP). Every "allowed" and "refused"
// check reads through that person's own signed-in client (or a logged-out
// client with only the Publishable key), the way someone using or going
// around the app would. The Secret-key admin client only builds and cleans
// up the household.
//
// Run (dev): deno test --allow-net --allow-env --node-modules-dir=none supabase/tests/realistic_household.test.ts

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2.119.2';
import {
  adminClient,
  buildRealisticHousehold,
  cleanupHousehold,
  type RealisticHousehold,
  requireEnv,
} from '../functions/_shared/testHelpers.ts';

type Seen = {
  pet: boolean;
  checkIn: boolean;
  weight: boolean;
  vaccination: boolean;
  medication: boolean;
  documentRow: boolean;
  photoFile: boolean;
  documentFile: boolean;
};

type RowResult = {
  data: unknown[] | null;
  error: { code?: string; message: string } | null;
  status: number;
};

// One yes/no per item in the household, as this client sees it. Only the
// exact refusal shapes seen on wysker-watch-dev count as "can't see it"; any
// other error (network drop, timeout, an unexpected server error) fails the
// test, so a transient failure can never pass as a refusal.
//   Rows: a signed-in caller the rules hide the row from gets 200 with no
//     rows and no error. A logged-out caller gets 401 with Postgres code
//     42501 ("permission denied for function is_pet_owner"), because the
//     access-rule helpers aren't granted to anon (spec 0077).
//   Files: createSignedUrl on an object the caller can't access answers
//     exactly as for a missing object: StorageApiError, statusCode "404",
//     "Object not found" (HTTP 400).
async function whatClientSees(c: SupabaseClient, h: RealisticHousehold): Promise<Seen> {
  const found = async (label: string, q: PromiseLike<RowResult>) => {
    const { data, error, status } = await q;
    if (!error) {
      if (!Array.isArray(data)) throw new Error(`${label}: no error but no row list (status ${status})`);
      return data.length > 0;
    }
    if (error.code === '42501' && status === 401) return false;
    throw new Error(`${label}: unexpected error, not a refusal (status ${status}, code ${error.code}): ${error.message}`);
  };
  const opens = async (label: string, path: string) => {
    const { data, error } = await c.storage.from('uploads').createSignedUrl(path, 60);
    if (!error) {
      if (!data?.signedUrl) throw new Error(`${label}: no error but no signed link`);
      return true;
    }
    const e = error as { name?: string; statusCode?: string; message: string };
    if (e.name === 'StorageApiError' && e.statusCode === '404' && e.message === 'Object not found') return false;
    throw new Error(`${label}: unexpected storage error, not a refusal (${e.name}, statusCode ${e.statusCode}): ${e.message}`);
  };
  return {
    pet: await found('pets', c.from('pets').select('id').eq('id', h.petId)),
    checkIn: await found('daily_check_ins', c.from('daily_check_ins').select('id').eq('id', h.checkInId)),
    weight: await found('observations', c.from('observations').select('id').eq('id', h.weightId)),
    vaccination: await found('vaccinations', c.from('vaccinations').select('id').eq('id', h.vaccinationId)),
    medication: await found('medications', c.from('medications').select('id').eq('id', h.medicationId)),
    documentRow: await found('pet_documents', c.from('pet_documents').select('id').eq('id', h.documentId)),
    photoFile: await opens('photo file', h.photoPath),
    documentFile: await opens('document file', h.docPath),
  };
}

const ALL: Seen = {
  pet: true, checkIn: true, weight: true, vaccination: true, medication: true,
  documentRow: true, photoFile: true, documentFile: true,
};
const NONE: Seen = {
  pet: false, checkIn: false, weight: false, vaccination: false, medication: false,
  documentRow: false, photoFile: false, documentFile: false,
};

Deno.test('realistic household: each role sees exactly its share (spec 0091 AC8)', async (t) => {
  let h: RealisticHousehold | null = null;
  try {
    h = await buildRealisticHousehold('rh');
    const household = h;

    await t.step('the owner sees everything (the household was built)', async () => {
      assertEquals(await whatClientSees(household.owner.client, household), ALL);
    });

    await t.step('the stranger sees none of the pet, its records or its files', async () => {
      assertEquals(await whatClientSees(household.stranger.client, household), NONE);
    });

    await t.step('a logged-out visitor sees none of the pet, its records or its files', async () => {
      const loggedOut = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_ANON_KEY'));
      assertEquals(await whatClientSees(loggedOut, household), NONE);
    });

    await t.step('each co-owner sees everything', async () => {
      assertEquals(await whatClientSees(household.coOwnerA.client, household), ALL, 'co-owner A');
      assertEquals(await whatClientSees(household.coOwnerB.client, household), ALL, 'co-owner B');
    });

    await t.step('the sitter, during the open sit, sees the pet, check-ins and photo, not medications or the document', async () => {
      const seen = await whatClientSees(household.sitter.client, household);
      assertEquals(
        {
          pet: seen.pet,
          checkIn: seen.checkIn,
          photoFile: seen.photoFile,
          medication: seen.medication,
          documentRow: seen.documentRow,
          documentFile: seen.documentFile,
        },
        { pet: true, checkIn: true, photoFile: true, medication: false, documentRow: false, documentFile: false },
      );
    });

    // QA (spec 0091 FR5): refusals for writes too, not only reads. No extra
    // sign-ins: reuses the household's clients. Each attempt must answer
    // with the exact refusal shape seen on wysker-watch-dev (any other
    // error fails, so a network drop or server error can't pass as a
    // refusal):
    //   Signed-in update/delete the rules hide the row from: 204, no error,
    //     0 rows changed.
    //   Signed-in insert: 403, code 42501, "new row violates row-level
    //     security policy for table "<table>"".
    //   Logged-out, any write: 401, code 42501, "permission denied for
    //     function is_pet_owner" (helpers aren't granted to anon, spec 0077).
    // Then the Secret-key client confirms nothing actually changed.
    await t.step('the stranger, a logged-out visitor and the sitter cannot change the pet or add records', async () => {
      const admin = adminClient();
      const loggedOut = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_ANON_KEY'));
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const outsiders: [string, SupabaseClient, boolean][] = [
        ['stranger', household.stranger.client, true],
        ['logged-out', loggedOut, false],
        ['sitter', household.sitter.client, true],
      ];
      type WriteResult = { error: { code?: string; message: string } | null; status: number; count: number | null };
      const refused = (label: string, signedIn: boolean, op: 'insert' | 'change', table: string, r: WriteResult) => {
        const { error, status, count } = r;
        if (!signedIn) {
          if (status === 401 && error?.code === '42501' && error.message === 'permission denied for function is_pet_owner') return;
        } else if (op === 'change') {
          if (status === 204 && error === null && count === 0) return;
        } else if (
          status === 403 && error?.code === '42501' &&
          error.message === `new row violates row-level security policy for table "${table}"`
        ) return;
        throw new Error(
          `${label}: not the expected refusal (status ${status}, count ${count}, code ${error?.code}): ${error?.message ?? 'no error'}`,
        );
      };
      for (const [who, c, signedIn] of outsiders) {
        refused(`${who} renames the pet`, signedIn, 'change', 'pets',
          await c.from('pets').update({ name: `Renamed by ${who}` }, { count: 'exact' }).eq('id', household.petId));
        refused(`${who} adds a medication`, signedIn, 'insert', 'medications',
          await c.from('medications').insert({ pet_id: household.petId, name: `QA ${who} med`, active: true }));
        refused(`${who} adds a check-in`, signedIn, 'insert', 'daily_check_ins',
          await c.from('daily_check_ins').insert({ pet_id: household.petId, check_in_date: tomorrow, status: 'tough' }));
        refused(`${who} deletes the medication`, signedIn, 'change', 'medications',
          await c.from('medications').delete({ count: 'exact' }).eq('id', household.medicationId));
      }
      const { data: pet } = await admin.from('pets').select('name').eq('id', household.petId).single();
      assertEquals(pet?.name, 'Scratch Household Pet', 'pet name unchanged');
      const { data: meds } = await admin.from('medications').select('id').eq('pet_id', household.petId);
      assertEquals(meds?.map((m: { id: string }) => m.id), [household.medicationId], 'no medication added or deleted');
      const { data: tomorrowCheckIns } = await admin
        .from('daily_check_ins').select('id').eq('pet_id', household.petId).eq('check_in_date', tomorrow);
      assertEquals(tomorrowCheckIns, [], 'no check-in added');
    });

    // Storage on wysker-watch-dev refuses an upload the storage rules deny
    // with StorageApiError, statusCode "403", "new row violates row-level
    // security policy" (HTTP 400). Anything else (network drop, server
    // error) fails, and the Secret-key client confirms no file was written.
    await t.step('the stranger cannot upload into the owner\'s folder', async () => {
      const name = `qa-stranger-${crypto.randomUUID()}.png`;
      const path = `${household.owner.userId}/${name}`;
      const { error } = await household.stranger.client.storage
        .from('uploads').upload(path, new Uint8Array([1, 2, 3]), { contentType: 'image/png' });
      const e = error as { name?: string; statusCode?: string; message: string } | null;
      if (
        !(e?.name === 'StorageApiError' && e.statusCode === '403' &&
          e.message === 'new row violates row-level security policy')
      ) {
        throw new Error(
          `upload into someone else's folder: not the expected refusal (${e?.name}, statusCode ${e?.statusCode}): ${e?.message ?? 'no error, upload succeeded'}`,
        );
      }
      const { data: files, error: listError } = await adminClient().storage
        .from('uploads').list(household.owner.userId, { search: name });
      assertEquals(listError, null);
      assertEquals(files ?? [], [], 'no file written');
    });
  } finally {
    await cleanupHousehold(h);
  }

  // QA (spec 0091, reviewer T5): cleanup really removed the household,
  // including the owner's uploaded files. Only reached when the build and
  // every step passed.
  const done = h as RealisticHousehold;
  const admin = adminClient();
  const { data: petLeft } = await admin.from('pets').select('id').eq('id', done.petId);
  assertEquals(petLeft, [], 'pet removed');
  const { data: sitLeft } = await admin.from('pet_sits').select('id').eq('id', done.sitId);
  assertEquals(sitLeft, [], 'sit removed');
  const { data: medLeft } = await admin.from('medications').select('id').eq('id', done.medicationId);
  assertEquals(medLeft, [], 'records removed with the pet');
  const { data: docLeft } = await admin.from('pet_documents').select('id').eq('id', done.documentId);
  assertEquals(docLeft, [], 'document row removed with the pet');
  const { data: files, error: listError } = await admin.storage.from('uploads').list(done.owner.userId, { limit: 100 });
  assertEquals(listError, null);
  assertEquals(files ?? [], [], "owner's uploaded files removed");
  for (const u of [done.owner, done.coOwnerA, done.coOwnerB, done.sitter, done.stranger]) {
    const { data } = await admin.auth.admin.getUserById(u.userId);
    assertEquals(data?.user ?? null, null, `scratch user ${u.email} removed`);
  }
});
