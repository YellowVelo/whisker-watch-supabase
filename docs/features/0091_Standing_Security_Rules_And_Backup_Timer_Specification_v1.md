# 0091_Standing_Security_Rules_And_Backup_Timer_Specification_v1

**Status:** Shipped. Merged 2026-12-05 with Lynn's OK (PR #80, after final review PASS, QA PASS and green CI; the CI scanner passed on the real dev secret). Timer `wysker-watch-backup-timer` deployed 2026-12-05 by Claude (all 3 cron triggers accepted on the Free plan) with Lynn's `GITHUB_DISPATCH_TOKEN`; its first run started `function-health` at 02:07:36 UTC (passed). First timer-started backups due 08:00/08:15 UTC 2026-12-05. Launch Plan PA-22/40/63 and B10 marked Complete (PR #81). Approved by Lynn 2026-12-02, as written, with her answers to both Open Questions: Sentry has **not** been emailing her (cause found, FR11), and the timer **also starts the hourly function check** (FR10).
**Date:** 2026-12-02
**Punch list:** PA-22, PA-40, PA-63 (bundle B10, "Process, docs and backup timing")
**Branch:** `claude/spec-0091-b10-security-rules-backup-timer`
**Migration:** none
**Process:** `/ship-feature`. Type: **PROTECTED.** The bundle was listed as NORMAL, but two parts add secrets (a GitHub key for the backup timer, a dev database address for CI), and secrets are a PROTECTED area in `0011`. Merge waits for Lynn's OK.
**Related files:** `.github/workflows/{db-backup,storage-backup,ci}.yml`, new `workers/backup-timer/` (`wrangler.jsonc`, `src/index.js`), `scripts/env-diff/env-diff.mjs`, new `scripts/security-scan/check-advisors.mjs` + `supabase/security-advisor-accepted.json`, `supabase/functions/_shared/testHelpers.ts`, new `supabase/tests/realistic_household.test.ts`, `docs/foundation/0011 SDLC Governance.md`, `docs/foundation/0006 Technical Standards.md` §11, `.claude/agents/code-reviewer.md`, `docs/features/requirements-database-backups.md`, `docs/testing/QA_Test_Plan.md`, `CLAUDE.md`, `docs/planning/Wysker_Watch_Launch_Plan.xlsx`

## Lynn — what I need from you

1. ~~Review and approve this spec.~~ Approved 2026-12-02.
2. ~~Fix the Sentry backup monitor's address.~~ Done 2026-12-04: Lynn set up the monitor and its alert; Claude built the address from the app's public Sentry key, tested it (Sentry answered 202), and saved it as `SENTRY_CRON_URL` with her OK. Original instruction, kept for reference (FR11): Sentry → Monitors → Crons. If `nightly-database-backup` isn't listed, create it with the settings in spec 0084 (schedule `0 8 * * *`, UTC, margin 120 minutes for now, max runtime 20 minutes). Open it, copy the check-in address from its setup/instructions tab, then GitHub → repo → Settings → Secrets and variables → Actions → `SENTRY_CRON_URL` → Update, and paste it. Tell me when done and I'll run a backup by hand to confirm Sentry accepts it. Doesn't block the build, but until it's done nobody is told about a missed backup.
3. ~~Create the GitHub key for the backup timer.~~ Done 2026-12-05. Original instruction: GitHub → your profile picture → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token. Name `wysker-watch-backup-timer`, expiry 1 year, Repository access: *Only select repositories* → `whisker-watch-supabase`, Permissions → Repository → **Actions: Read and write** (nothing else). Copy it. Blocks the timer going live (not the merge).
4. ~~Put that key into Cloudflare.~~ Done 2026-12-05 (the variable name must be exactly `GITHUB_DISPATCH_TOKEN`; a first try saved it under the Worker's own name, and `npx wrangler secret list --config workers/backup-timer/wrangler.jsonc` showed it). Original instruction (I never handle it): After I deploy the timer: Cloudflare dashboard → Workers & Pages → `wysker-watch-backup-timer` → Settings → Variables and Secrets → Add → type **Secret**, name `GITHUB_DISPATCH_TOKEN`, paste the key → Deploy. (The command-line way, `npx wrangler secret put GITHUB_DISPATCH_TOKEN --config workers/backup-timer/wrangler.jsonc`, does the same.) Blocks the timer going live.
5. ~~Add the dev database address as a GitHub secret.~~ Done 2026-12-04. Note: the secret holds the address with the **raw** password, symbols and all; CI percent-encodes the password itself before the scanner sees it (`scripts/security-scan/dbUrl.mjs`), so don't encode it by hand. The Supabase "Connect" window may not show a Session pooler option; the address is `postgresql://postgres.<dev-ref>:<password>@aws-1-us-west-2.pooler.supabase.com:5432/postgres`. Original instruction: Supabase dashboard → `wysker-watch-dev` → Connect → "Session pooler" connection string (with the dev database password filled in). GitHub → repo → Settings → Secrets and variables → Actions → New repository secret, name `DEV_SUPABASE_DB_URL`. **Blocks the merge** (Lynn, 2026-12-02: she adds it before merge). The scanner step sits in the required `edge-functions` job, which fails while the secret is missing.
6. **After the timer's first on-time night, tighten the Sentry backup monitor:** Sentry → Monitors → `nightly-database-backup` → Edit → check-in margin **30 minutes** (now 120). Doesn't block anything.
7. ~~OK the PROTECTED merge.~~ Given 2026-12-05.
8. Put a calendar reminder for **2027-12-01** to renew the GitHub key from step 3 (it expires after a year; when it does, the timer stops and only the GitHub fallback runs).

## Before You Approve This

1. **Found while investigating: GitHub has stopped starting scheduled jobs.** Since 2026-11-28 10:17 UTC, not one scheduled job ran: no nightly database backup, no nightly photo backup, no hourly function check. Before that, the hourly check ran only 2–3 times a day instead of 24, and backups started 8–12 hours late. So PA-63 is worse than "late": GitHub's schedule can't be trusted at all. On 2026-12-01 at 23:34 UTC I started both backups by hand (with your OK); both succeeded. Until this spec ships, **someone has to start them by hand**, or prod can go days without a backup.
2. **The fix moves the clock outside GitHub (your choice).** A tiny Cloudflare program (a "Worker", the same kind of thing the app itself runs on) wakes up at 08:00 and 08:15 UTC every day and asks GitHub to start the two backups right away. Asking GitHub to start a job now is reliable; it's only GitHub's own timer that isn't. GitHub's schedule stays as a **fallback** at a later hour, and it skips itself if that day's backup already ran, so a broken timer still gets a backup (just late).
3. **New secret #1: a GitHub key that can only start and stop this repo's jobs.** If someone stole it they could start or cancel backup jobs, or read job logs (logs never contain secret values). They could **not** change code, read the backups, or read any secret. It lives only in Cloudflare's secret store. It expires in a year (item 8 of your list).
4. **New secret #2, and I changed what you picked.** You chose "a Supabase access token" for the CI scanner. Checking further: that token can manage **every** project on your account, prod included. A connection address for the **dev database only** does the same job, and CI already holds dev's Secret key, which already gives full access to dev's data. So the new secret adds almost no new risk. I've written the spec with the dev-only address. Say so if you want the access token anyway.
5. **The stranger-test rule already half exists.** `0011` (2026-11-23) already says every PROTECTED change needs a test proving a stranger, a logged-out visitor and the wrong role are refused. This spec widens it to **every** new or changed access rule, database function and Edge Function, whatever its tier, and makes the code reviewer check for it.
6. **A realistic test household already half exists too.** `co_owner_access.test.ts` builds an owner + one co-owner + stranger. This spec adds one shared builder with an owner, **two** co-owners, a sitter on an open sit, a stranger, real records and a real uploaded file. New security tests must use it; old ones stay as they are (your choice).
7. **The scanner starts with 11 accepted warnings, each written down with its reason.** On dev today: 0 errors, 10 warnings for the access-check helpers that migration 0059 deliberately lets signed-in users run (they're how the access rules work), and 1 for the 12-hour email link spec 0090 chose. 7 "info" notes for server-only tables with no rules are expected and only shown, never fail. Staging and prod haven't been scanned yet; if they show anything else, I'll bring it to you rather than add it to the accepted list.
8. **Adding to the accepted-warnings list counts as PROTECTED work**, so it always needs your OK. Otherwise the list could quietly grow until the scanner checks nothing.
9. **PA-40 is one line.** CLAUDE.md's "start here" points to `/docs/foundation/Product Context.md`; the real file is `0001 Product Context_V2.md`. The other three PA-40 notes were already done or decided.
10. **Self-review:** no duplicate timer, scanner or test builder found beyond items 5–6. No locked decision is broken. New debt: the Worker is a second Cloudflare project that is deployed by hand (like `npm run deploy`, not the git pipeline), so it won't change unless someone redeploys it; it's ~40 lines and should rarely change. The hourly function check and the quarterly restore drill have the same GitHub-timer problem and are **not** fixed here (Open Question 2).

## Functional Requirements

**Backups on time (PA-63)**
- **FR1.** The nightly database backup starts at 08:00 UTC and the photo backup at 08:15 UTC, within a few minutes, every day, even when GitHub's own scheduler is slow or stopped.
- **FR2.** If the outside timer fails (key expired, Cloudflare problem), GitHub's own schedule still starts each backup later the same day. If both run, the second one does nothing.
- **FR3.** Starting a backup by hand still works exactly as today.
- **FR4.** The backup docs state the real start times and how a missed night is noticed.

- **FR10 (Lynn, 2026-12-02).** The timer also starts the hourly Edge Function startup check at :07 past every hour. GitHub's own hourly schedule stays as a fallback; an occasional extra check is harmless (it only sends OPTIONS requests).
- **FR11 (found 2026-12-02).** The backup's Sentry check-ins actually reach Sentry. Today every check-in gets "404 Not Found" (seen in the 2026-12-01 manual run's log): the saved `SENTRY_CRON_URL` is wrong, or the monitor doesn't exist. The workflow's `|| true` hides this, so no missed-backup email was ever possible. Fix: Lynn re-copies the address (her list, item 2). And a failed check-in now shows as a yellow warning on the run (GitHub `::warning::`), still never failing the backup itself.

**Standing security rules (PA-22)**
- **FR5.** Every new or changed access rule, database function or Edge Function ships with a test proving a logged-out visitor, a signed-in stranger and the wrong role are refused, not only that the right person is allowed. This applies to NORMAL and PROTECTED work alike.
- **FR6.** New security tests run against a realistic household: a primary owner, two co-owners, a sitter on an open sit, a stranger, real records (check-in, weight, vaccination, medication) and a real uploaded file.
- **FR7.** Supabase's security scanner runs on every pull request (against dev) and inside the env-diff check (on all three projects). Any error fails. Any warning fails unless it's on the accepted list with a written reason. Info notes are shown but never fail.
- **FR8.** These rules are written in `0011` and checked by the code reviewer, so specs don't have to ask for them each time.

**Docs (PA-40)**
- **FR9.** CLAUDE.md's "start here" line names the real Product Context file.

## Acceptance Criteria

- **AC1 (FR1).** Given the timer is deployed with its key, when 08:00 UTC passes, then a `db-backup` run starts by 08:05 UTC (event "workflow_dispatch"), and a `storage-backup` run starts by 08:20 UTC.
- **AC2 (FR2).** Given that day's backup already succeeded, when GitHub's fallback schedule fires, then the run ends in under a minute without dumping, uploading or deleting anything, and says why in its log.
- **AC3 (FR2).** Given no backup ran in the last 20 hours, when the fallback fires, then it runs the full backup.
- **AC4 (FR2).** Given two backup runs are started at once, then the second waits for the first instead of overlapping (one at a time per workflow).
- **AC5 (FR3).** Given someone presses "Run workflow" by hand, then the backup always runs in full, even if one ran earlier that day.
- **AC6 (FR1).** Given the timer's key is missing or rejected, when it fires, then it records an error in Cloudflare's logs and does not retry in a loop.
- **AC6b (FR10).** Given the timer is deployed, then `function-health` runs start at :07–:12 past each hour (event "workflow_dispatch"), 24 a day.
- **AC6c (FR11).** Given the check-in address is wrong, when a backup runs, then the run shows a warning naming the failed Sentry check-in and the backup still succeeds. Given Lynn has fixed the address, a hand-run backup's check-ins return success (no warning).
- **AC7 (FR5, FR8).** `0011` states the widened stranger-test rule, and `code-reviewer.md` lists a missing stranger test as a FAIL for any task.
- **AC8 (FR6).** `realistic_household.test.ts` builds the household, then proves: the stranger and a logged-out visitor see none of its pet, records or file; each co-owner sees all of them; the sitter sees the pet and check-ins during the open sit but not medications or the document. It cleans up after itself and signs in each scratch user once.
- **AC9 (FR7).** Given dev's current state, the CI scanner step passes. Given an unaccepted warning (proved by running the checker on a saved sample with one extra warning), it fails and names the warning.
- **AC10 (FR7).** `env-diff` reports a new rule, **R6 (security scanner)**, per project, and exits 1 if any project has an error or an unaccepted warning.
- **AC11 (FR7).** Every entry on the accepted list has a non-empty reason; the checker refuses an entry without one.
- **AC12 (FR4, FR9).** `requirements-database-backups.md` and CLAUDE.md are updated as described.

## Test Plan

- AC1, AC6 → not Playwright (no UI). Checked live: after deploy, I read the next morning's run list (`gh run list`) and the Worker's log (`npx wrangler tail` or the dashboard). The Worker's request-building is unit-tested with Vitest (correct address, headers, branch; error thrown on a non-204 reply), no real network.
- AC2, AC3, AC5 → not Playwright. The skip decision lives in one small script step; tested by running the workflow by hand with a test-only input that forces the "scheduled" path, once right after a backup (expect skip) and once with the time window set to 0 hours (expect full run). Logged in the PR.
- AC4 → read check: both workflows have `concurrency` groups with `cancel-in-progress: false`. Reviewer verifies.
- AC7, AC12 → doc check by the reviewer.
- AC8 → new Deno integration test on `wysker-watch-dev`, added to CI's Deno step.
- AC9, AC11 → Vitest unit tests for `check-advisors.mjs` with saved JSON samples (clean, unaccepted warning, error, entry with no reason), plus the real CI step on the PR.
- AC10 → `node scripts/env-diff/env-diff.mjs` run by hand on all three projects; output pasted into the PR.
- **Seeding/access constraints:** the household test creates throwaway users with dev's Secret key, the same way the other Deno tests do (`createScratchUser`). Five sign-ins per run, inside Supabase's per-IP limit. Nothing touches test1–4@.

## Visual Reference

None. No screens change.

## Technical Spec

- **Schema:** none. No migration.
- **Backup timer (`workers/backup-timer/`):** its own `wrangler.jsonc` (name `wysker-watch-backup-timer`, `triggers.crons: ["0 8 * * *", "15 8 * * *", "7 * * * *"]`, no routes; the third starts `function-health.yml`, FR10), `src/index.js` with a `scheduled(event, env)` handler mapping each cron to its workflow file, then `POST https://api.github.com/repos/YellowVelo/whisker-watch-supabase/actions/workflows/<file>/dispatches` with body `{"ref":"main"}`, headers `Authorization: Bearer ${env.GITHUB_DISPATCH_TOKEN}`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: wysker-watch-backup-timer`. Anything other than 204 → `throw` (shows in Cloudflare logs; Cloudflare doesn't retry scheduled events). Exclude the folder from the app's Vite build, ESLint and Vitest config as needed. Deployed with `npx wrangler deploy --config workers/backup-timer/wrangler.jsonc` (Claude runs it after Lynn adds the secret). Before building, confirm the account's cron-trigger allowance on the Free plan covers 2 more.
- **Workflows (`db-backup.yml`, `storage-backup.yml`):** add `concurrency: { group: <name>, cancel-in-progress: false }`. Move the `schedule` cron to a later off-peak fallback (`37 12 * * *` and `52 12 * * *`). First step, only when `github.event_name == 'schedule'`: ask the Actions API (with `GITHUB_TOKEN`, `permissions: actions: read`) whether this workflow had a **successful** run created in the last 20 hours; if so, end the job successfully and say so. The Sentry check-in steps run only when the backup actually runs, so a skipped fallback never reports a second "ok". Manual runs never skip. Sentry check-in steps (FR11): keep `|| true` so a Sentry problem never fails the backup, but on curl failure print `::warning::Sentry check-in (<status>) failed` (never the address). `function-health.yml` is unchanged except that it already accepts `workflow_dispatch`.
- **Scanner:** `scripts/security-scan/check-advisors.mjs` reads `supabase db advisors -o json` output, loads `supabase/security-advisor-accepted.json` (`[{ "cache_key": "...", "reason": "..." }]`), prints INFO, fails on ERROR or any WARN whose `cache_key` isn't accepted, refuses entries with an empty reason, and lists accepted entries that no longer appear (warning only). CI: new step, last in the Edge Function job, running `npx supabase@2.109.1 db advisors --db-url "$db_url_encoded" --type security --level info -o json` (the secret with surrounding whitespace removed and its raw password percent-encoded by `scripts/security-scan/dbUrl.mjs`; a secret without the `postgresql://USER:PASSWORD@HOST` shape fails the step without printing any of it) into temp files, then `check-advisors.mjs --db-url-mode --cli-stderr`. If the secret is unset, or has a line break inside it, the step says so and fails (so a missing secret can't look like "clean"). **Built after an incident (2026-12-04):** the first CI run printed the CLI's "failed to parse connection string" error, with the address, to the public log. The CLI had already replaced the password with `[REDACTED]`, but the step now masks every line of the secret, the trimmed value, the rebuilt (encoded) address and the password (raw, encoded and decoded), and redacts any `postgres://` address before printing anything; `check-advisors.mjs` and `env-diff.mjs` redact the same way (`redactConnectionStrings()`), tested in `scripts/security-scan/ciScanStep.test.js`. That run's log was deleted, and Lynn is resetting the dev database password as a precaution. `env-diff.mjs`: run the same check per project through its existing linked temp folders, report as R6. Starting accepted list: the 10 `authenticated_security_definer_function_executable` helpers (reason: migration 0059, called by access rules as the signed-in user) and `auth_otp_long_expiry` (reason: spec 0090, 12-hour links). Note the Auth-setting warnings appear only through the linked check, not `--db-url`.
- **Test household:** `buildRealisticHousehold()` and `cleanupHousehold()` added to `supabase/functions/_shared/testHelpers.ts`, reusing the claim paths used today (`claim_pending_co_owner_invites`, `claim_pending_sitter_invites`), records written as the owner, two small files uploaded to the owner's own folder in `uploads`: one set as the pet photo, the other linked as a `pet_documents` row (Lynn, 2026-12-02: two files, so AC8 can show the sitter opens the photo but not the document). Pets are removed with the `delete-pet`-compatible admin cleanup the other tests use.
- **Docs:** `0011` gets a "Standing security rules" section (FR5–FR7, and "adding to the accepted list is PROTECTED"). `code-reviewer.md` gets the check. `0006` §11 lists R6 and the CI step. `requirements-database-backups.md` gets real times, the timer and fallback, and the hand-run instructions. CLAUDE.md: line 6 fix, plus a short Backups note on the timer. `QA_Test_Plan.md` gets this spec's cases. Launch Plan: PA-22/40/63 marked done after merge.
- **Design System compliance:** no UI changes; checked, nothing applies.
- **Constraints from CLAUDE.md / locked decisions:** respected. No prod data read by agents; the scanner reads only structure. Lynn handles every secret value. `@sentry/deno` and function code untouched.

## Repo Findings & Risks

- **Duplicate/overlapping functionality:** the stranger-test rule in `0011` (widened, not duplicated) and `buildHousehold` in `co_owner_access.test.ts` (left as is; the new builder is shared). `env-diff`'s R1–R5 already check some of what the scanner checks; R6 adds the scanner's wider list on top.
- **Technical debt nearby:** the hourly function check (`function-health.yml`) and the quarterly restore drill (`db-restore-test.yml`) rely on the same unreliable GitHub timer. Spec 0084's Sentry monitor margin (120 min) was set wide only because of GitHub's lateness.
- **Orphaned code:** none found.
- **Known issues:** B08 / PA-91 also wants a clean co-owner pair, but for the manual test inboxes, not scratch users; no overlap in code. B01 (spec 0090) is the reason for the accepted 12-hour-link warning.
- **Risk:** if Lynn's GitHub key lapses and nobody notices, backups fall back to GitHub's unreliable timer. The Sentry monitor (tightened to 30 minutes) would email her the first morning it happens. The photo backup has no Sentry monitor of its own (the free plan allows one).

## Non-Goals

- Moving the quarterly restore drill onto the timer.
- Switching the existing security tests to the new household (Lynn's choice).
- Fixing the 10 accepted scanner warnings; they're deliberate.
- Changing what the backups contain or how long they're kept.

## Open Questions

None. Answered 2026-12-02: (1) Sentry has not been emailing Lynn; the 404 on every check-in explains it (FR11). (2) The timer also starts the hourly check (FR10); the quarterly restore drill stays on GitHub's schedule.
