// Spec 0092 (PA-48, found 2026-12-06 in QA): the date Home saves a same-day
// check-in on. daily-checkin.spec.js used to clean up the UTC date, but Home
// saves on the owner's own calendar (test1@ has America/New_York saved on
// dev), so between 00:00 and 05:00 UTC its clean-up missed the row and each
// run left a check-in behind. This mirrors Home.jsx exactly:
// `user?.timezone || detectTimezone() || 'UTC'`, then todayInTimezone(),
// which treats a zone that isn't a real IANA name as UTC. Uses the app's own
// helper so the two can't drift. Pure, so scripts/e2e/checkInDate.test.js can
// check it at a forced time of day.
import { dateStrForInstant } from '../src/lib/timezone.js';

export function appCheckInDate(savedTimezone, browserTimezone, now = new Date()) {
  return dateStrForInstant(now, savedTimezone || browserTimezone || 'UTC');
}
