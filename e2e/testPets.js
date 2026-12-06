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
