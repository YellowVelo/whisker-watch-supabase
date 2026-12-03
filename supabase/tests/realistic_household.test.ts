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

// One yes/no per item in the household, as this client sees it.
async function whatClientSees(c: SupabaseClient, h: RealisticHousehold): Promise<Seen> {
  const found = async (q: PromiseLike<{ data: unknown[] | null }>) => ((await q).data?.length ?? 0) > 0;
  const opens = async (path: string) => {
    const { data, error } = await c.storage.from('uploads').createSignedUrl(path, 60);
    return !error && !!data?.signedUrl;
  };
  return {
    pet: await found(c.from('pets').select('id').eq('id', h.petId)),
    checkIn: await found(c.from('daily_check_ins').select('id').eq('id', h.checkInId)),
    weight: await found(c.from('observations').select('id').eq('id', h.weightId)),
    vaccination: await found(c.from('vaccinations').select('id').eq('id', h.vaccinationId)),
    medication: await found(c.from('medications').select('id').eq('id', h.medicationId)),
    documentRow: await found(c.from('pet_documents').select('id').eq('id', h.documentId)),
    photoFile: await opens(h.photoPath),
    documentFile: await opens(h.docPath),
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
  } finally {
    await cleanupHousehold(h);
  }
});
