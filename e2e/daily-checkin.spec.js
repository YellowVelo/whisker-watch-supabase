// Home auto-launches whatever's most pending for test1@'s real pets —
// depending on how many real days have passed since this fixture
// account was last seeded, that may be the multi-day Catch-Up flow
// rather than a plain check-in (a fact about the live account, not
// something this test controls). dismissAnyOpenSheet() closes whatever
// auto-opened so this test can drive its own, specific trigger: the
// "Start ...'s Daily Check-In" prompt nested under a pet's card, which
// only appears for a pet with no check-in recorded yet today.
import { test, expect, dismissAnyOpenSheet } from './fixtures.js';
import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import { appCheckInDate } from './checkInDate.js';

dotenv.config({ path: '.env.playwright' });

// Set by the test, read by the clean-up: the pet it checked in, the date
// Home saved that check-in on (test1@'s own calendar, not UTC; see
// checkInDate.js), and when the test started.
let checkInPetId;
let checkInDate;
let testStartedAt;

async function signInTest1() {
  const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_ANON_KEY);
  const { data, error } = await supabase.auth.signInWithPassword({
    email: process.env.PLAYWRIGHT_TEST1_EMAIL,
    password: process.env.PLAYWRIGHT_TEST1_PASSWORD,
  });
  if (error) throw new Error(`could not sign in as test1@: ${error.message}`);
  return { supabase, userId: data.user.id };
}

test.afterEach(async () => {
  if (!checkInPetId) return;
  const petId = checkInPetId;
  checkInPetId = undefined;
  try {
    const { supabase } = await signInTest1();
    // The app has no UI to undo a saved check-in (confirmed while writing
    // this test — the only "reopen regardless of status" trigger left in
    // PetProfileContent.jsx is unreachable dead code now that the
    // standalone /pet/:petId page just redirects, see PetProfile.jsx).
    // Deleting the row here restores this pet's pre-test "not yet
    // checked in today" state, so re-running this suite the same day
    // doesn't permanently exhaust every real pet's pending slot.
    //
    // Spec 0092 (PA-48): finds the row two ways and deletes it by id: the
    // date Home saved it on, and any row for this pet created since the
    // test started (covers a run that crosses midnight on test1@'s
    // calendar). The "Start" button only shows for a pet with no check-in
    // that day, so either match is a row this test made.
    const byDate = await supabase.from('daily_check_ins').select('id')
      .eq('pet_id', petId).eq('check_in_date', checkInDate);
    const byTime = await supabase.from('daily_check_ins').select('id')
      .eq('pet_id', petId).gte('created_at', testStartedAt);
    if (byDate.error || byTime.error) throw new Error((byDate.error || byTime.error).message);
    const ids = [...new Set([...byDate.data, ...byTime.data].map((row) => row.id))];
    if (ids.length === 0) {
      console.warn(`cleanup: found no check-in to delete for pet ${petId} on ${checkInDate}`);
      return;
    }
    const { data: deleted, error } = await supabase.from('daily_check_ins').delete().in('id', ids).select('id');
    if (error) throw new Error(error.message);
    if (deleted.length !== ids.length) {
      console.warn(`cleanup: deleted ${deleted.length} of ${ids.length} check-ins for pet ${petId}`);
    }
  } catch (err) {
    // Best-effort, like deleteTestPet: say so, never hide the test's result.
    console.warn(`cleanup: could not delete the check-in for pet ${petId}: ${err?.message ?? err}`);
  }
});

test('a logged-in owner can complete a same-day check-in and see it reflected', async ({ page }) => {
  testStartedAt = new Date().toISOString();
  await page.goto('/');
  await dismissAnyOpenSheet(page);

  // The date Home will save on: test1@'s saved zone, else the browser's.
  const { supabase, userId } = await signInTest1();
  const { data: profile } = await supabase.from('profiles').select('timezone').eq('id', userId).maybeSingle();
  const browserTimezone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);

  const startButton = page.getByRole('button', { name: /Start .+'s Daily Check-In/ }).first();
  const petName = (await startButton.textContent()).match(/Start (.+)'s Daily Check-In/)[1];
  const petLink = page.getByRole('link', { name: `${petName}. View profile.` });
  checkInPetId = await petLink.getAttribute('data-pet-id');
  checkInDate = appCheckInDate(profile?.timezone, browserTimezone);

  await startButton.click();

  const greatDayButton = page.getByRole('button', { name: 'Great Day' });
  await expect(greatDayButton).toBeVisible();
  await greatDayButton.click();

  // Spec 0026 replaced this row's old per-Vibe "{name} had a Great Day"
  // text with a reachable edit path: once checked in, the row becomes a
  // button that reopens today's check-in instead of navigating to Trends,
  // labeled "Edit {name}'s Daily Check-In" regardless of which Vibe was
  // picked. Scoped to this specific pet — other pets from previous runs
  // of this same-day test may already show the identical label.
  await expect(page.getByRole('button', { name: `Edit ${petName}'s Daily Check-In` })).toBeVisible();
});
