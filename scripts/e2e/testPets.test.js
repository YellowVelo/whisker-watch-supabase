// Spec 0092 (FR7, AC9/AC10): which leftover test pets global-setup.js's
// pre-run sweep deletes. Lives here, not in e2e/, because vitest skips e2e/
// and Playwright would run any *.test.js under e2e/ as a browser test.
import { describe, expect, it } from 'vitest';
import { isDevSupabaseUrl, isStaleTestPet, SWEEP_MAX_AGE_MS } from '../../e2e/testPets.js';

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const OLD = NOW - SWEEP_MAX_AGE_MS - 60_000; // just over 2 hours ago
const FRESH = NOW - 60_000; // a minute ago
const iso = (ms) => new Date(ms).toISOString();

describe('isStaleTestPet', () => {
  it('deletes an old "E2E " pet with no stamp in its name', () => {
    expect(isStaleTestPet({ name: 'E2E Sitter Test Pet A', created_at: iso(OLD) }, NOW)).toBe(true);
  });

  it('keeps a new "E2E " pet', () => {
    expect(isStaleTestPet({ name: 'E2E Sitter Test Pet A', created_at: iso(FRESH) }, NOW)).toBe(false);
  });

  it('keeps a pet whose name does not start with "E2E "', () => {
    expect(isStaleTestPet({ name: 'Biscuit', created_at: iso(OLD) }, NOW)).toBe(false);
  });

  it('is case-sensitive: keeps a lowercase "e2e " pet', () => {
    expect(isStaleTestPet({ name: 'e2e Test Pet', created_at: iso(OLD) }, NOW)).toBe(false);
  });

  it('needs the space: keeps an "E2Ex" pet', () => {
    expect(isStaleTestPet({ name: 'E2Ex Test Pet', created_at: iso(OLD) }, NOW)).toBe(false);
  });

  it('keeps a backdated pet whose name stamp is under 2 hours old', () => {
    expect(isStaleTestPet({ name: `E2E CatchUp Pet ${FRESH}`, created_at: iso(OLD) }, NOW)).toBe(false);
  });

  it('deletes a pet whose name stamp and created_at are both over 2 hours old', () => {
    expect(isStaleTestPet({ name: `E2E CatchUp Pet ${OLD}`, created_at: iso(OLD) }, NOW)).toBe(true);
  });

  it('reads a stamp followed by a "-<n>" suffix: keeps a fresh one', () => {
    expect(isStaleTestPet({ name: `E2E Weight Pet ${FRESH}-1`, created_at: iso(OLD) }, NOW)).toBe(false);
  });

  it('reads a stamp followed by a "-<n>" suffix: deletes an old one', () => {
    expect(isStaleTestPet({ name: `E2E Weight Pet ${OLD}-1`, created_at: iso(OLD) }, NOW)).toBe(true);
  });
});

// QA (spec 0092): edge cases beyond the builder's happy paths. The sweep must
// keep a pet whenever it can't be sure the pet is stale.
describe('isStaleTestPet edge cases (QA)', () => {
  it('keeps a pet with a missing, empty or null name, or no pet at all', () => {
    expect(isStaleTestPet({ created_at: iso(OLD) }, NOW)).toBe(false);
    expect(isStaleTestPet({ name: '', created_at: iso(OLD) }, NOW)).toBe(false);
    expect(isStaleTestPet({ name: null, created_at: iso(OLD) }, NOW)).toBe(false);
    expect(isStaleTestPet(null, NOW)).toBe(false);
    expect(isStaleTestPet(undefined, NOW)).toBe(false);
  });

  it('keeps an "E2E " pet whose created_at is missing or malformed', () => {
    expect(isStaleTestPet({ name: 'E2E Sitter Test Pet A' }, NOW)).toBe(false);
    expect(isStaleTestPet({ name: 'E2E Sitter Test Pet A', created_at: 'not a date' }, NOW)).toBe(false);
  });

  it('keeps a pet exactly 2 hours old (the cutoff is strictly "over 2 hours")', () => {
    const exact = NOW - SWEEP_MAX_AGE_MS;
    expect(isStaleTestPet({ name: 'E2E Boundary Pet', created_at: iso(exact) }, NOW)).toBe(false);
    expect(isStaleTestPet({ name: `E2E Boundary Pet ${exact}`, created_at: iso(OLD) }, NOW)).toBe(false);
    expect(isStaleTestPet({ name: 'E2E Boundary Pet', created_at: iso(exact - 1) }, NOW)).toBe(true);
  });

  it('keeps a pet whose created_at or name stamp is in the future', () => {
    expect(isStaleTestPet({ name: 'E2E Future Pet', created_at: iso(NOW + 60_000) }, NOW)).toBe(false);
    expect(isStaleTestPet({ name: `E2E Future Pet ${NOW + 60_000}`, created_at: iso(OLD) }, NOW)).toBe(false);
  });

  it('treats a short number (e.g. a 10-digit seconds value) as no stamp, relying on created_at', () => {
    const freshSeconds = Math.floor(FRESH / 1000); // 10 digits, not a millisecond stamp
    expect(isStaleTestPet({ name: `E2E Seconds Pet ${freshSeconds}`, created_at: iso(OLD) }, NOW)).toBe(true);
    expect(isStaleTestPet({ name: 'E2E Sitter Test Pet 2', created_at: iso(OLD) }, NOW)).toBe(true);
  });

  it('only reads a stamp at the end of the name', () => {
    // A fresh stamp mid-name is ignored, so created_at decides.
    expect(isStaleTestPet({ name: `E2E Pet ${FRESH} copy`, created_at: iso(OLD) }, NOW)).toBe(true);
    // Stamp glued to the word (no space) isn't a stamp either.
    expect(isStaleTestPet({ name: `E2E Pet${FRESH}`, created_at: iso(OLD) }, NOW)).toBe(true);
  });

  it('a stamp alone never makes a recent pet stale', () => {
    expect(isStaleTestPet({ name: `E2E CatchUp Pet ${OLD}`, created_at: iso(FRESH) }, NOW)).toBe(false);
  });

  it('defaults "now" to the real clock', () => {
    const realOld = Date.now() - SWEEP_MAX_AGE_MS - 60_000;
    expect(isStaleTestPet({ name: `E2E Clock Pet ${realOld}`, created_at: iso(realOld) })).toBe(true);
    expect(isStaleTestPet({ name: `E2E Clock Pet ${Date.now()}`, created_at: iso(realOld) })).toBe(false);
  });
});

describe('isDevSupabaseUrl', () => {
  it('accepts only the wysker-watch-dev project', () => {
    expect(isDevSupabaseUrl('https://rebvizgpchpzjpoohjrd.supabase.co')).toBe(true);
    expect(isDevSupabaseUrl('https://abcdefghijklmnopqrst.supabase.co')).toBe(false);
    expect(isDevSupabaseUrl('https://evil.example/rebvizgpchpzjpoohjrd')).toBe(false);
    expect(isDevSupabaseUrl('https://rebvizgpchpzjpoohjrd.evil.example')).toBe(false);
    expect(isDevSupabaseUrl('https://rebvizgpchpzjpoohjrd.supabase.co.evil.example')).toBe(false);
    expect(isDevSupabaseUrl('https://rebvizgpchpzjpoohjrd.supabase.co:443/rest/v1/')).toBe(true);
    expect(isDevSupabaseUrl('https://REBVIZGPCHPZJPOOHJRD.supabase.co')).toBe(true);
    expect(isDevSupabaseUrl('')).toBe(false);
    expect(isDevSupabaseUrl(undefined)).toBe(false);
  });
});
