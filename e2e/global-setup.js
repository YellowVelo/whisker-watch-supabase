// Runs once before the whole Playwright suite. Signs in as
// test1@wyskerwatch.com directly via signInWithPassword (the anon key +
// the account's real password — no admin/secret key needed, since
// test1@ is already email-confirmed and password sign-in never
// requires the confirmation click-through), then saves that session as
// Playwright's storageState so every other test starts already logged
// in. The Login test (e2e/login.spec.js) deliberately does NOT use this
// — it's the one test that drives the real login form.
import { chromium } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { deleteTestPet } from './testPets.js';

dotenv.config({ path: '.env.playwright' });

export const AUTH_FILE = path.join(process.cwd(), 'e2e/.auth/test1.json');

export default async function globalSetup(config) {
  const { baseURL } = config.projects[0].use;

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseAnonKey = process.env.VITE_SUPABASE_ANON_KEY;
  const email = process.env.PLAYWRIGHT_TEST1_EMAIL;
  const password = process.env.PLAYWRIGHT_TEST1_PASSWORD;

  if (!supabaseUrl || !supabaseAnonKey || !email || !password) {
    throw new Error(
      'Missing Playwright env vars. Copy .env.playwright.example to ' +
      '.env.playwright and fill in real wysker-watch-dev values.'
    );
  }

  const supabase = createClient(supabaseUrl, supabaseAnonKey);
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error || !data.session) {
    throw new Error(`global-setup: could not sign in as ${email}: ${error?.message}`);
  }

  // supabase-js's default localStorage key format: sb-<project-ref>-auth-token.
  const projectRef = new URL(supabaseUrl).hostname.split('.')[0];
  const storageKey = `sb-${projectRef}-auth-token`;

  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(baseURL);
  await page.evaluate(
    ([key, session]) => window.localStorage.setItem(key, JSON.stringify(session)),
    [storageKey, data.session]
  );
  // Reload so the app itself picks up the session (confirms it's a
  // real, usable session, not just a localStorage write that nothing reads).
  await page.reload();
  await page.waitForLoadState('networkidle');

  fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
  await page.context().storageState({ path: AUTH_FILE });
  await browser.close();

  await sweepStaleTestPets(supabase, data.session.user.id);
}

// Spec 0092 (FR7): leftover "E2E ..." pets from crashed or interrupted runs
// pile up on test1@ and break later tests (e.g. Catch-Up counting missed
// days for the wrong pet). Before each run, delete test1@'s own pets named
// "E2E ..." that are over 2 hours old. Stricter rule (Lynn, 2026-12-04):
// some tests backdate created_at, so when the name ends in a millisecond
// time stamp, that stamp must also be over 2 hours old; a name with no
// trailing stamp relies on created_at alone. Uses the signed-in test1@
// client (Publishable key), so it can only ever see and delete test1@'s
// own pets. Never throws: a clean-up problem must not stop the run.
export const SWEEP_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const TRAILING_TIMESTAMP = /\s(\d{12,})$/;

export function isStaleTestPet(pet, now = Date.now()) {
  const cutoff = now - SWEEP_MAX_AGE_MS;
  if (!/^E2E /i.test(pet?.name ?? '')) return false;
  if (!(new Date(pet.created_at).getTime() < cutoff)) return false;
  const stamp = pet.name.match(TRAILING_TIMESTAMP);
  if (stamp && !(Number(stamp[1]) < cutoff)) return false;
  return true;
}

async function sweepStaleTestPets(client, userId) {
  try {
    const cutoffIso = new Date(Date.now() - SWEEP_MAX_AGE_MS).toISOString();
    const { data: pets, error } = await client
      .from('pets')
      .select('id, name, created_at')
      .eq('created_by', userId)
      .ilike('name', 'E2E %')
      .lt('created_at', cutoffIso);
    if (error) throw error;

    const stale = (pets ?? []).filter((pet) => isStaleTestPet(pet));
    let removed = 0;
    for (const pet of stale) {
      if (await deleteTestPet(client, pet.id)) {
        removed += 1;
        console.log(`global-setup sweep: removed stale test pet "${pet.name}" (${pet.id})`);
      }
    }
    console.log(
      `global-setup sweep: removed ${removed} of ${stale.length} stale E2E pet(s) ` +
      `(${(pets ?? []).length - stale.length} skipped: time stamp in name under 2 hours old)`
    );
  } catch (err) {
    console.warn(`global-setup sweep: failed, continuing the run anyway: ${err?.message ?? err}`);
  }
}
