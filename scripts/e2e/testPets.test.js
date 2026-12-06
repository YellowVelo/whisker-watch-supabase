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

describe('isDevSupabaseUrl', () => {
  it('accepts only the wysker-watch-dev project', () => {
    expect(isDevSupabaseUrl('https://rebvizgpchpzjpoohjrd.supabase.co')).toBe(true);
    expect(isDevSupabaseUrl('https://abcdefghijklmnopqrst.supabase.co')).toBe(false);
    expect(isDevSupabaseUrl('https://evil.example/rebvizgpchpzjpoohjrd')).toBe(false);
    expect(isDevSupabaseUrl('')).toBe(false);
    expect(isDevSupabaseUrl(undefined)).toBe(false);
  });
});
