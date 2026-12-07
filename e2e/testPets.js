// Spec 0083: signed-in users can't delete a `pets` row directly (migration
// 0062), so test cleanups delete a throwaway pet the way the app does. The
// primary owner first removes the pet's co-owner rows (allowed by 0056), so
// delete-pet sees a pet with no co-owners and deletes it for good (scenario
// S3) instead of handing it to a co-owner. `client` must be the primary
// owner's own signed-in client. Best-effort: a failed cleanup is logged,
// never thrown, so it can't hide the test's own result.
//
// Spec 0092: lives in its own module (re-exported from fixtures.js) so
// global-setup.js can use it for the pre-run sweep without a circular
// import (fixtures.js imports AUTH_FILE from global-setup.js). Returns true
// only when the pet was actually deleted.
export async function deleteTestPet(client, petId) {
  if (!petId) return false;
  try {
    const { error: coOwnerError } = await client.from('pet_co_owners').delete().eq('pet_id', petId);
    if (coOwnerError) console.warn(`cleanup: could not remove co-owners of pet ${petId}: ${coOwnerError.message}`);
    const { data, error } = await client.functions.invoke('delete-pet', { body: { pet_id: petId } });
    if (error) {
      console.warn(`cleanup: delete-pet failed for pet ${petId}: ${error.message}`);
      return false;
    }
    if (data?.mode !== 'deleted') {
      console.warn(`cleanup: delete-pet did not delete pet ${petId} (mode: ${data?.mode ?? 'none'}); it may have been handed to a co-owner`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`cleanup: could not delete pet ${petId}: ${err?.message ?? err}`);
    return false;
  }
}

// Spec 0092: the dev project's ref. account-setup.spec.js's seeded tests and
// global-setup.js's pre-run sweep both refuse to touch any other project.
// The whole host must match (any port or path is fine), so a look-alike such
// as `rebvizgpchpzjpoohjrd.evil.example` is refused (spec 0092 QA).
export const DEV_PROJECT_REF = 'rebvizgpchpzjpoohjrd';
const DEV_HOST = `${DEV_PROJECT_REF}.supabase.co`;

export function isDevSupabaseUrl(url) {
  try {
    return new URL(url).hostname === DEV_HOST;
  } catch {
    return false;
  }
}

// Spec 0092 (FR7): which of test1@'s pets the pre-run sweep deletes. Only
// names starting with exactly "E2E " (case-sensitive) and created over 2
// hours ago. Stricter rule (Lynn, 2026-12-04): some tests backdate
// created_at, so when the name ends in a millisecond time stamp (optionally
// followed by a "-<number>" suffix, e.g. weight-log.spec.js's
// `E2E Weight Pet ${Date.now()}-${n}`), that stamp must also be over 2 hours
// old; a name with no trailing stamp relies on created_at alone. Pure, so the
// unit tests in scripts/e2e/testPets.test.js can check it.
export const SWEEP_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const TRAILING_TIMESTAMP = /\s(\d{12,})(?:-\d+)?$/;

export function isStaleTestPet(pet, now = Date.now()) {
  const cutoff = now - SWEEP_MAX_AGE_MS;
  const name = pet?.name ?? '';
  if (!/^E2E /.test(name)) return false;
  if (!(new Date(pet.created_at).getTime() < cutoff)) return false;
  const stamp = name.match(TRAILING_TIMESTAMP);
  if (stamp && !(Number(stamp[1]) < cutoff)) return false;
  return true;
}
