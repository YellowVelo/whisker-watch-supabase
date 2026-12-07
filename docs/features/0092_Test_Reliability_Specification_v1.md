# 0092_Test_Reliability_Specification_v1

**Status:** Built and reviewed 2026-12-07 (final review PASS, QA PASS). Approved by Lynn 2026-12-04, as written, with three later decisions: stricter sweep rule (2026-12-04), screenshot-only failure uploads because the repo is public (2026-12-06), and the daily check-in date fix added during QA (FR7a).
**Date:** 2026-12-04
**Punch list:** PA-46, PA-48, PA-49, PA-56, PA-64, PA-75, PA-88 (bundle B07, "Test reliability"). PA-79 was already done.
**Branch:** `claude/spec-0092-b07-test-reliability`
**Migration:** none
**Process:** `/ship-feature`. Type: **NORMAL.** Only test code, test settings and the CI file change. No app code, database or access rules. One step runs the app's own Delete Pet function on test pets in dev (FR6), which is test clean-up, not a change to how deletion works.
**Related files:** `.github/workflows/ci.yml`, `eslint.config.js`, `vitest.config.js`, `e2e/fixtures.js`, `e2e/testPets.js`, `e2e/global-setup.js`, `e2e/invite-sitter.spec.js`, `e2e/pet-sitter.spec.js`, `e2e/toast-visibility.spec.js`, `e2e/beta-signup.spec.js`, `e2e/catch-up-flow.spec.js`, plus the 10 other e2e files that clean up pets (listed under FR5), `src/lib/bloodworkSpreadsheet.test.js`, `src/lib/errorMonitoring.test.js`, `docs/testing/QA_Test_Plan.md`, `CLAUDE.md`, `docs/planning/Wysker_Watch_Launch_Plan.xlsx`

## Lynn — what I need from you

1. ~~Review and approve this spec.~~ Approved 2026-12-04.
2. Nothing else until the end. After it merges, I'll track the e2e results until there are **10 passing runs in a row** (your choice), then ask you one yes/no question: make e2e required? (PA-49). If yes, that's a GitHub setting I'll walk you through, one step at a time.

## Before You Approve This

1. **E2e fails far more often than we thought.** CLAUDE.md and my notes say "mostly green since 2026-11-21". That's wrong. Of the last 60 CI runs (2026-11-24 to 2026-12-05), the e2e job **failed 28 times**, passed 22 and was cancelled 10 times. It never blocked anything because it isn't required, so it got easy to ignore.
2. **One test causes almost all of it.** I read the failure log of 25 of those failed runs. The Share-with-Sitter "Remove button is at least 44px" check (PA-64) failed in **20 of the 25**, every time measuring 43.4–43.9px. The button really is 44px. The test measures it while the dialog is still zooming open (it grows from 95% to 100% size over 0.2 seconds). Fixing just this test should get e2e mostly green.
3. **The other failures come from leftover test pets.** test1@'s dev account still holds **12 "E2E Sitter Test Pet" pets** (from 2026-11-14 and 2026-11-21) plus one onboarding test pet. These made the Catch-Up test fail on 2026-12-02 to 12-04. They were left behind because **11 test files throw away the answer from Delete Pet**, so a failed clean-up says nothing. CLAUDE.md already says tests should use the shared `deleteTestPet` helper, which reports failures. Only some do.
4. **New: an automatic sweep before every e2e run.** Besides deleting today's 13 leftovers (your choice), I'm adding a step at the start of each run that deletes test1@'s pets whose name starts with "E2E " and that are **over 2 hours old**. That way a run killed partway (for example by the time limit) can't leave pets behind for the next run. It only touches test1@'s own pets with that exact name prefix on dev. test1@'s 3 real fixture pets don't start with "E2E", so they're never touched. The 2-hour wait protects a run that's still going on someone's machine.
5. **The time limit is too tight now.** The suite has grown from 7 minutes (2026-08) to about **15.6 minutes** of tests. The job's limit is 20 minutes, so one slow install (it once took 17 minutes, PA-46) still gets the job killed. I'm raising the limit to 30 minutes **and** removing the slow install entirely (FR3).
6. **PA-46 needs more than a browser cache.** The slow part both times was downloading Ubuntu system packages, not the browsers, and a browser cache doesn't skip those. So instead the job runs inside Playwright's official ready-made container (a packaged computer image with the browsers and system packages already installed). Small catch: the container's version must match the Playwright version in `package-lock.json`. If someone upgrades Playwright without updating the container, a new CI check fails straight away with a plain message saying to update both.
7. **PA-56 is already fixed.** The flaky unit test (`markSkipped…`) got a fix in spec 0081 (it now loads its code once up front, with a longer time limit). I ran it again today: it passes. Two other unit-test files use the same risky loading pattern. The builder applies the same fix there if they have it, and runs the full unit suite 10 times to prove nothing flakes.
8. **PA-88 (login test) and the old 08-19 flakes can't be reproduced.** None of them failed in the last 60 runs. And there's a gap: the Playwright settings keep a "trace" (a step-by-step recording) of each failure, but **CI throws it away** when the job ends, so PA-88's plan ("pull the trace from the next failing CI run") could never have worked. This spec saves failure recordings on the CI run for 14 days. **Changed 2026-12-06 (Lynn: "save safe parts only"):** the repo is public, so anyone on GitHub can download these files, and a trace holds typed passwords and login tokens. So CI saves only a screenshot of each failure, never the trace. The error notes file was meant to stay too, but a test with a dummy password showed it lists what was typed into every box, passwords included, so it's left out as well. The same error details are in the CI log, where GitHub hides secret values. Then PA-88 and the old flakes close as "not reproduced, and now recorded if they come back".
9. **Self-review:** nothing duplicates an existing feature. No locked decision is broken. No app screens change, so the Design System doesn't apply. The sweep (item 4) is the one new thing that deletes data. It's limited to test1@ on dev, by name prefix and age, and every deletion is logged. New debt: the container version has to be updated by hand alongside Playwright (item 6). The CI check catches it if it isn't.

## Functional Requirements

**Measuring tap sizes and positions after animations finish (PA-64, PA-48)**
- **FR1.** Every e2e check that measures an element's size or position inside something that animates open (dialogs, alert dialogs, toasts) waits until the animation has finished before measuring. One shared helper does the waiting, so the next test that measures doesn't repeat the mistake. That covers the Share-with-Sitter Remove button, the New Pet Sit calendar buttons and date boxes, and the toast position check (which once measured 1px off-screen mid-slide, 2026-11-23).

**CI e2e job that doesn't time out or lose evidence (PA-46, PA-88)**
- **FR2.** The e2e job gets a 30-minute limit (now 20).
- **FR3.** The e2e job no longer downloads browsers or system packages on each run. It runs in Playwright's official container for the exact Playwright version the app uses. If the two versions ever differ, the job fails immediately with a message naming both versions and saying to update the container tag.
- **FR4.** When e2e fails in CI, a screenshot of each failure is saved on the run for 14 days, and the error details are in the job's log. Nothing else is saved: no traces, videos, network logs or error notes file, because the repo is public and those can hold typed passwords and login tokens (Lynn, 2026-12-06, "save safe parts only"). CI doesn't make traces at all; local runs still do.

**Tests that clean up after themselves (PA-48)**
- **FR5.** Every e2e test that deletes a throwaway pet uses the shared `deleteTestPet` helper, which says in the log when a delete fails. No test calls Delete Pet directly and ignores the answer. Files: `add-pet`, `bloodwork-spreadsheet`, `catch-up-flow`, `check-in-history`, `onboarding-scan-limits`, `onboarding`, `pet-edit-conditions`, `pet-sitter`, `private-storage`, `vaccination-scan-review`, `weight-log`.
- **FR6.** The 13 leftover test pets on test1@'s dev account are deleted once, through the app's own Delete Pet function, signed in as test1@ (Lynn's choice). The 48 leftover test vaccinations stay with B08 (PA-47).
- **FR7.** Before each e2e run, a sweep deletes test1@'s own pets whose name starts with "E2E " and that are more than 2 hours old, using `deleteTestPet`. **Stricter rule (Lynn, 2026-12-04):** when the pet's name ends in a time stamp (most test pets do, e.g. "E2E CatchUp Pet 1733…"), that time stamp must also be over 2 hours old. Some tests backdate their pet's creation date, so the date alone can't tell whether a run is still using the pet. It logs each pet it removes. If the sweep itself fails, the run carries on and the log says so. A clean-up problem shouldn't hide real test results.
- **FR7a (added during QA, found 2026-12-06).** `daily-checkin.spec.js` cleans up the check-in on the date the app actually saved it on (test1@'s saved time zone, else the browser's, else UTC, the same rule as Home), deleting it by id, not on the UTC date. Before this, every run between 00:00 and 05:00 UTC left a check-in behind until no pet had a "Start" prompt left. The dev-project check used by the sweep also now requires the exact host `rebvizgpchpzjpoohjrd.supabase.co`.
- **FR8.** If the Catch-Up test finds Home opened Catch-Up for a pet other than its own, it fails with a plain message naming the cause ("another pet on test1@ has missed days: …"), not "expected 3, received 2".

**Unit tests and tooling (PA-56, PA-75)**
- **FR9.** `npm run lint` and `npm run test` ignore everything under `.claude/` (other sessions' worktrees), so they pass in the main checkout while other sessions are open.
- **FR10.** No unit test fails just because it was the first to load its code on a busy machine. The two other files that reload modules per test (`bloodworkSpreadsheet.test.js`, `errorMonitoring.test.js`) get the same "load once up front" fix as `checkinClient.persistence.test.js` if they need it.

**Deciding on "required" (PA-49)**
- **FR11.** After this merges, the e2e job's results are tracked until it has 10 passing runs in a row (main and PRs together; cancelled runs don't count and don't break the streak). A failure caused by a real app bug doesn't reset the count, but it's reported to Lynn. Then Lynn is asked yes or no. Making it required is a later, separate change (removing `continue-on-error` and a branch-protection setting). It's **not** part of this spec.
- **FR12.** The out-of-date comment in `ci.yml` about the "3-week trial through 2026-09-03" is replaced with the real status and a pointer to PA-49.

## Acceptance Criteria

- **AC1 (FR1).** Given the Share-with-Sitter dialog with one invited sitter, when the test measures the Remove button, then it does so only after every finite running animation on the button's own dialog (and its ancestors) has finished, and the button measures at least 44×44. Animations that repeat forever (spinners) are ignored, so the wait can't hang; it gives up after a set time (5 seconds by default) with an error naming the animations still running.
- **AC2 (FR1).** The same wait is used before every size/position measurement inside `pet-sitter.spec.js`'s New Pet Sit dialog tests (0088 AC5, AC7 and QA) and `toast-visibility.spec.js`'s viewport check. `beta-signup.spec.js` uses the shared helper in place of its own copy.
- **AC3 (FR1).** Given the wait is removed temporarily, when AC10 runs 20 times in a row locally (`--repeat-each=20`), then at least one run measures under 44px. With the wait back, all 20 pass. This proves the fix fixes the real cause, not luck. *Result (2026-12-05/06):* not reproduced at normal speed locally (the list loads after the zoom ends, so it measured 44px even without the wait, 20/20 and 10/10). With animations slowed 10× to stand in for a slow CI runner, it failed 20/20 without the wait (about 42px) and passed 20/20 with it. `e2e/wait-for-animations.spec.js` also tests the helper on a test page made for it.
- **AC4 (FR2, FR3).** Given a CI run, then the e2e job has no "install browsers" step, its limit is 30 minutes, and it starts tests within 3 minutes of the job starting.
- **AC5 (FR3).** Given the container tag and `package-lock.json`'s Playwright version differ, then the job fails before running tests, and the message names both versions.
- **AC6 (FR4).** Given an e2e test fails in CI, then the run's page has a downloadable "playwright-report" item with that test's screenshot, and no trace or error notes file. A dummy value typed into a password box in that failing test appears in none of the item's files. Given every test passes, nothing is uploaded.
- **AC7 (FR5).** No file in `e2e/` other than `testPets.js` (home of `deleteTestPet`, re-exported from `fixtures.js`) calls `functions.invoke('delete-pet'` directly. Checked by a grep in the build's review.
- **AC8 (FR6).** After the one-time clean-up, test1@ on dev owns no pets whose name starts with "E2E ". Its 3 fixture pets are still there.
- **AC9 (FR7).** Given a test1@ pet named "E2E Sweep Check" created more than 2 hours ago, plus one created just now, when the e2e run starts, then the old one is deleted and named in the log, and the new one stays.
- **AC10 (FR7).** Given a pet test1@ owns whose name doesn't start with "E2E ", when the sweep runs, then it's untouched, whatever its age.
- **AC11 (FR8).** Given another test1@ pet with missed days, when the Catch-Up test runs, then it fails with a message naming that pet. With no such pet, it passes.
- **AC12 (FR9).** Given a worktree under `.claude/worktrees/` holding a deliberately failing test and a lint error, when `npm run lint` and `npm run test` run in the main checkout, then both pass.
- **AC13 (FR10).** `npm run test` passes 10 times in a row on a fresh checkout, with no failures.
- **AC14 (FR11).** The Launch Plan's PA-49 row says what's being counted and where the streak stands.

## Test Plan

- AC1, AC2 → the existing Playwright tests themselves (`invite-sitter.spec.js`, `pet-sitter.spec.js`, `toast-visibility.spec.js`, `beta-signup.spec.js`), changed to use the new helper.
- AC3 → a local repeat run (`npx playwright test e2e/invite-sitter.spec.js -g AC10 --repeat-each=20`), with and without the wait, results pasted into the PR. Not a permanent test: it proves a negative, once.
- AC4, AC5, AC6 → checked on this PR's own CI runs. AC5 by temporarily pushing a mismatched tag, then reverting it. AC6 by temporarily pushing a deliberately failing test, then reverting it. Both recorded in the PR. Not Playwright: they're about CI itself, not the app.
- AC7 → a grep, run by the reviewer. Not Playwright: not app behavior.
- AC8 → a query as test1@ after the clean-up, result in the PR.
- AC9, AC10 → a local run of global setup against dev, with seeded pets. Seeding needs an old `created_at`, which test1@ can set on its own pet insert (the same way `catch-up-flow.spec.js` already backdates its pet). The check pets are removed afterwards.
- AC11 → a local run with a temporary extra pet that has missed days, then without it.
- AC12 → a local check with a throwaway folder under `.claude/worktrees/`, deleted afterwards.
- AC13 → `for i in 1..10: npm run test`, results in the PR.
- AC14 → Launch Plan edit, checked by Lynn.
- **Seeding/access constraints:** none beyond a normal test1@ session. Everything here is test1@'s own pets on dev. No Secret key is used.
- **Order safety:** the sweep only removes pets over 2 hours old, so it never removes a pet a test in the same run just made. The Catch-Up test's own pet is deleted in its `afterEach`, as now.

## Visual Reference

None. No screens change.

## Technical Spec

- **Schema:** none. **Migration:** none.
- **`e2e/fixtures.js`:** add `waitForAnimations(page, locator?, { timeout })`. It waits until no finite running animation from `document.getAnimations()` can still move or resize the measured element: ones on the element or its ancestors, or inside its nearest dialog, alert dialog or toast (the whole page if it has none, or if no locator is given). Infinite animations (spinners, pulses) and paused ones are ignored, so it can't hang; it times out (5 seconds by default) with an error naming the animations still running. This replaces the copy already used once in `beta-signup.spec.js:153`. Use it in `invite-sitter.spec.js:77`, `pet-sitter.spec.js` (~589, ~605–608, ~971–972), `toast-visibility.spec.js:51`, and replace `beta-signup.spec.js:153`'s copy. Radix's dialog zooms in over 200ms (`zoom-in-95`, `src/components/ui/dialog.jsx:37`). The toast slides in (`slide-in-from-bottom-full`, `src/components/ui/toast.jsx:32`).
- **`e2e/global-setup.js`:** after the existing sign-ins, and only when `VITE_SUPABASE_URL` is wysker-watch-dev (`isDevSupabaseUrl()`, using the same dev project ref `account-setup.spec.js` checks, now shared from `e2e/testPets.js`; on any other project it logs that the sweep was skipped and carries on), sign in as test1@ with the Publishable key, select its own pets (`created_by = me`) with `name like 'E2E %'` (case-sensitive) and `created_at < now − 2h`, then drop any whose name ends in a millisecond time stamp (12+ digits, optionally followed by a `-<number>` suffix, e.g. `weight-log.spec.js`'s `E2E Weight Pet <stamp>-<n>`) less than 2 hours old (FR7's stricter rule), and call `deleteTestPet` for each. The decision is the pure `isStaleTestPet()` in `e2e/testPets.js`, unit-tested in `scripts/e2e/testPets.test.js` (outside `e2e/`, which vitest skips and where Playwright would run any `*.test.js`). Wrapped in try/catch: log, never throw. `deleteTestPet` moves to its own small module, `e2e/testPets.js`, re-exported from `fixtures.js` so existing imports keep working; this avoids a circular import, since `fixtures.js` imports `AUTH_FILE` from `global-setup.js`.
- **11 e2e files:** replace direct `functions.invoke('delete-pet', …)` with `deleteTestPet(client, id)` from `fixtures.js` (it also removes co-owner rows first, so the pet is really deleted and not handed to a co-owner).
- **`e2e/catch-up-flow.spec.js`:** in `openCatchUpToExceptions`, after the dialog opens, check it's for `PET_NAME`. If it isn't, fail with a message listing test1@'s other pets that have missed days. (The builder confirms where the overlay shows the pet's name. If it doesn't show it, the check uses the day count plus a query of test1@'s other pets with no recent check-in.)
- **One-time clean-up (FR6):** a scratch script (not committed) signs in as test1@ and calls `delete-pet` for the 13 pets listed in this spec's investigation. Before/after counts go in the PR.
- **`.github/workflows/ci.yml` (e2e job only):** `timeout-minutes: 30`. Add `container: mcr.microsoft.com/playwright:v1.62.1-noble`. Remove the `playwright install` step. Add a first step that compares the container tag with `package-lock.json`'s `node_modules/@playwright/test` version and fails with both versions named. Add `actions/upload-artifact@v4` with `if: failure()`, path `test-results/**/*.png` (only .png screenshots are uploaded, allow-list; no trace, video, network-log or `error-context.md` file), `if-no-files-found: ignore`, `retention-days: 14`. `playwright.config.js`: in CI, `trace: 'off'` and `screenshot: 'only-on-failure'` (local runs keep `trace: 'retain-on-failure'`). Rewrite the trial comment (FR12). The builder checks the job still gets its secrets and Node 22 inside the container, and sets `HOME=/root` if Playwright asks for it.
- **`eslint.config.js`:** add a first config object `{ ignores: ['.claude/**'] }` (a global ignore in ESLint 9's format). **`vitest.config.js`:** add `'.claude/**'` to `exclude`. `jsconfig.json`'s `include` already only lists `src/…`, so typecheck needs no change.
- **Unit tests (FR10):** check whether the first test in `bloodworkSpreadsheet.test.js` and `errorMonitoring.test.js` does a cold dynamic import after `vi.resetModules()`. If it does, add the same `beforeAll` warm-up as `checkinClient.persistence.test.js:24`. Also, `scripts/security-scan/ciScanStep.test.js` runs the CI scanner step under bash in each test (up to ~4s each on a busy machine, against vitest's 5s default), the likely cause of an intermittent unit-suite failure; its `describe` gets a 20-second timeout.
- **Docs:** `QA_Test_Plan.md` line ~320 loses its "flaky until PA-64" note, and a row is added for the sweep (AC9/AC10). CLAUDE.md's e2e bullet: correct the "mostly green" claim, remove the "twelve leftover E2E Sitter Test Pet pets" note, add the sweep and the failure recordings. The Launch Plan's PA rows are updated.
- **Design System compliance:** no UI changes. Checked: nothing in `src/` changes.
- **Constraints from CLAUDE.md / locked decisions:** test pets are deleted only through `delete-pet` via `deleteTestPet` (spec 0083), never directly. e2e stays on `wysker-watch-dev`, serialized by the `e2e-shared-dev-accounts` group. No Secret key in e2e. e2e stays non-blocking until Lynn decides PA-49.

## Repo Findings & Risks

- **Duplicate/overlapping functionality:** the "wait for animations" check already exists once, in `beta-signup.spec.js`. This spec moves it into the shared helpers file instead of copying it. `deleteTestPet` already exists. This spec makes the 11 holdout files use it.
- **Technical debt nearby:** (1) 11 e2e files ignore Delete Pet's answer (FR5). (2) The CI comment still describes a trial that ended in September (FR12). (3) Playwright's version range is `^1.62.1`, so a lockfile refresh could move it. The FR3 check catches that. (4) The suite takes ~16 minutes because every test shares one account and runs one at a time. Splitting it across accounts would make it faster, but that's a bigger change and not in this spec.
- **Orphaned features nearby:** none found. (`symptom-timeline.spec.js`, which failed on 2026-11-25, has since been removed with its feature in spec 0081.)
- **Punch list / known issues in this area:** PA-47 (48 leftover vaccinations) and PA-59 (the weekly sandbox reset) are B08 and stay there. CLAUDE.md's "Known open" e2e notes are updated by this spec.

## Non-Goals

- Making e2e a required check (PA-49's decision comes after the 10-run streak).
- Leftover test vaccinations and notifications on dev (B08: PA-47, PA-59).
- Making the suite faster with parallel test accounts.
- Any change to app code, the database, Edge Functions or access rules.

## Open Questions

None. Both decisions were answered (delete the leftover pets in B07; 10 passing runs in a row for PA-49).
