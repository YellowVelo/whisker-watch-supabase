// Spec 0092 (PA-48, found 2026-12-06 in QA): daily-checkin.spec.js's clean-up
// must delete the check-in on the date Home saved it on, which is the
// owner's own calendar, not UTC. Lives here, not in e2e/, because vitest
// skips e2e/.
import { describe, expect, it } from 'vitest';
import { appCheckInDate } from '../../e2e/checkInDate.js';

// 03:30 UTC on 6 Dec is still 5 Dec in New York: the window that leaked.
const EARLY_UTC = new Date(Date.UTC(2026, 11, 6, 3, 30, 0));
const MIDDAY_UTC = new Date(Date.UTC(2026, 11, 6, 12, 0, 0));

describe('appCheckInDate', () => {
  it('uses the saved zone between 00:00 and 05:00 UTC, not the UTC date', () => {
    expect(appCheckInDate('America/New_York', 'Europe/London', EARLY_UTC)).toBe('2026-12-05');
    expect(EARLY_UTC.toISOString().slice(0, 10)).toBe('2026-12-06');
  });

  it('agrees with UTC when both calendars are on the same day', () => {
    expect(appCheckInDate('America/New_York', 'UTC', MIDDAY_UTC)).toBe('2026-12-06');
  });

  it("falls back to the browser's zone when none is saved", () => {
    expect(appCheckInDate(null, 'America/Los_Angeles', EARLY_UTC)).toBe('2026-12-05');
    expect(appCheckInDate('', 'Asia/Tokyo', MIDDAY_UTC)).toBe('2026-12-06');
  });

  it('falls back to UTC when neither zone is known', () => {
    expect(appCheckInDate(null, undefined, EARLY_UTC)).toBe('2026-12-06');
  });

  it('treats a saved zone that is not a real IANA name as UTC, like Home', () => {
    expect(appCheckInDate('Not/AZone', 'America/New_York', EARLY_UTC)).toBe('2026-12-06');
  });
});
