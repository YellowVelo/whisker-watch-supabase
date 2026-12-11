# 0094 — Recovery Demonstration (PA-98)

**Status:** Approved (Lynn, 2026-12-10: "Approve, yes to all", including all three open questions). Built and demonstrated 2026-12-11: parts B, C and D passed (record: `docs/testing/recovery-drill-2026-12-11.md`).
**Punch list:** PA-98 (bundle B14, Phase 1). Condition D5. Adds evidence for Gate 72.
**Classification:** PROTECTED (account deletion, storage, secrets, production backups).
**Migration:** none planned.

## Before You Approve This

1. **Production may have no test-account files to restore.** The photo backup held 8 files on 2026-12-10: 2 shared demo photos and 6 in personal folders. I did not check whose the 6 are. D5 allows test accounts only, so you may need to upload two files as test1@ on the live site first.
2. **The database drill copies all real production data into the scratch project,** including logins (passwords are stored scrambled). Today it stays there indefinitely. This spec empties it after each drill.
3. **The repo is public, so its run logs are too.** The nightly photo backup prints each file's path (account ID and file name) to that log. If a database restore fails, the error text can quote a real row of data. Both get fixed here, before the drill runs.
4. **The restore drill has not been tested against the current database.** Its last run (2026-10-15, passed) stopped at migration 0052. Migrations 0053–0065 have never been replayed by it, so expect it to fail at least once.
5. **"Passed" today means little.** The drill only checks that three tables are not empty. This spec replaces that with an exact row count for every table.
6. **The half-finished deletion states are recreated, not caused by a real crash.** The test does the first steps of a deletion by hand, then calls the real function. It does not pull the plug on a running function.

Self-review: no conflict with locked decisions, no UI change, no duplicate of an existing feature.

## Lynn — what I need from you

1. Approve this spec, or tell me what to change. **Blocks the build.**
2. Answer open questions 1–3 at the bottom (recommendations given). **Blocks the build.**
3. Later, during the build: Supabase dashboard → `wysker-watch-restore-scratch` → Project Settings → API Keys → copy the Secret key; then GitHub → repo Settings → Secrets and variables → Actions → New repository secret `SCRATCH_SUPABASE_SECRET_KEY`. **Blocks the file drill.**
4. Later, if the drill finds no test-account files: sign in to the live site as test1@, add a pet photo and scan one document (use a made-up document), then wait for the next nightly photo backup. **Blocks the file drill.**
5. Later: OK the merge (PROTECTED).

## Why

Before invited testers enter real data, we need proof (not a belief) that we can get it back, and that a deletion that fails halfway can be finished.

Words used here: **scratch project** = a throwaway Supabase project that only exists to be wiped and restored into. **R2** = Cloudflare's file storage, where the nightly backups go. **Converge** = trying again ends in the same fully-deleted state, whatever point the first try stopped at.

## Functional Requirements

### A. Make the drills safe to run in public
- **FR1** Backup and drill logs show counts and step names only: no file paths, account IDs, email addresses or row contents. This covers the nightly photo backup and the restore script, including when they fail.
- **FR2** After a drill, passed or failed, the scratch project holds no restored data: no user accounts, no app rows, no files. The next drill must still work.

### B. Database restore drill
- **FR3** Restore a production backup made after migration 0065 reached production. The record names the backup file and its date.
- **FR4** For every table in the backup, including user accounts, the number of rows restored equals the number in the backup file. The comparison is with the file, not with live production.
- **FR5** Access rules work on the restored data: an owner sees their own pet; a signed-in stranger and a logged-out visitor are refused or see nothing, checked by the exact result.
- **FR6** The drill stays runnable on its quarterly schedule with these checks.

### C. Private-file restore drill
- **FR7** Copy files from the photo backup into the scratch project's private `uploads` bucket at their original paths. **Only files in a test account's folder** (D5), worked out from the restored data. No other file is downloaded from R2.
- **FR8** At least one photo and one document are restored, and each is identical to the backup copy (same fingerprint, SHA-256).
- **FR9** One file recently deleted by a test account is recovered from the backup's `deleted/uploads/` area.
- **FR10** On the restored files, the owner can open them; a stranger and a logged-out visitor cannot.

### D. Account-deletion retry
- **FR11** From each state below, trying again ends fully deleted, with other people's data intact.

| State | Where the first try stopped | Expected on retry |
|---|---|---|
| S0 | Before or during the database step | Nothing had changed; deletion completes |
| S1 | After the database step | Completes |
| S2 | After some files were removed (include more than 100 files) | Completes, no files left behind |
| S3 | After all files were removed, login still there | Completes |
| S4 | Login deleted but the reply never arrived | Refused as signed out; nothing changes |

"Fully deleted" means: no login or profile; pets with no co-owner gone with their files; shared pets passed on with every record, photo and document; pet sits handed over or cancelled; each person notified once, not twice.

### E. Record
- **FR12** One record, `docs/testing/recovery-drill-<date>.md`: date, commit, run links, backup used, counts, results, time each restore took, and what failed and was fixed. Counts only, no personal data.
- **FR13** PA-98 is marked complete only when B, C and D all pass. Gate 72 stays Complete unless part D fails. If it does, stop and bring Lynn the finding.

## Acceptance Criteria

| # | Given / when / then |
|---|---|
| AC1 | When the photo backup or a drill runs, including a forced failure, its log holds no file path, account ID, email or row content. |
| AC2 | When a drill ends, the scratch project has 0 users, 0 pets and 0 files. A second drill then passes. |
| AC3 | Given a post-0065 backup, when the drill runs, every table's restored count equals the file's count and the run is green. |
| AC4 | Given the restored data, the owner / stranger / logged-out checks give the exact expected result. |
| AC5 | Given test-account files in the backup, when the file drill runs, a photo and a document land at the same paths with matching fingerprints, and only test-account files were downloaded. |
| AC6 | A deleted test-account file is recovered from `deleted/uploads/`. |
| AC7 | Restored files: owner can open, stranger and logged-out are refused. |
| AC8 | For S0–S4, the retry reaches the state described in FR11. |
| AC9 | The record exists, and the QA test plan, backup requirements doc and Launch Plan row are updated. |

## Test Plan

No Playwright tests: nothing here is visible on screen (backups, scripts and a server function).

| AC | How it is proved |
|---|---|
| AC1 | Unit test running the scripts against stand-in tools, including a failing restore; plus reading the real run logs once. |
| AC2–AC7 | The drill itself, run in GitHub Actions against real R2 and the scratch project. The checks are part of the run, so a failure turns it red. |
| AC8 | Deno tests in `supabase/functions/delete-account/index.test.ts`, using the realistic test household, on CI's throwaway backend. States are set up with the server key inside that test backend only. |
| AC9 | Review of the PR. |

For S0 "during the database step": the test forces an error partway through on the throwaway backend and shows nothing changed. If there is no clean way to force it there, the record says so plainly instead of claiming it was tested.

## Visual Reference

None. No UI.

## Technical Spec

- `scripts/restore-test.sh`:
  - Capture `psql` / `pg_restore` errors and print only the error class and table, never `DETAIL`/`CONTEXT` lines or row data. Use `VERBOSITY=terse` where it is enough.
  - Replace the three-table non-empty check with per-table counts, taken from the dump file itself (`pg_restore -a -f -`, count the COPY lines), compared with `select count(*)`. Allow only for the documented exclusions (`auth.schema_migrations`, the three retired tables).
  - Add the access check: run as `authenticated` / `anon` with the JWT claims set to a restored owner and to a random ID.
  - Empty the scratch project in the exit trap: `public` schema and `auth.users`. Files are removed through the Storage API.
- `.github/workflows/db-restore-test.yml`: add the file-restore step to the same run, after the data restore and before the wipe (it needs the restored accounts and access rules). Quarterly runs include it. A `skip_files` input allows a database-only run.
- New `scripts/restore-files.sh` (or `.mjs`): same target guard as the database script (refuses anything but the scratch project); lists test-account IDs from the restored `profiles.account_type = 'test'`; downloads only those prefixes from R2 `uploads/` and `deleted/uploads/`; uploads with the scratch Secret key; downloads again and compares fingerprints; runs the owner/stranger/logged-out check. Shared demo photos are excluded.
- `scripts/backup-storage.sh`: quiet the three `aws` transfer commands (`--only-show-errors` / `--no-progress`) and keep the existing count line.
- Secrets: add `SCRATCH_SUPABASE_SECRET_KEY` (scratch project only). The project URL is not secret. R2 credentials already exist in GitHub; no new account-wide credential and no paid service.
- Production: the drill only reads R2. Nothing writes to production's database or storage.
- `supabase/functions/delete-account`: **no change expected.** If a retry test fails, the fix is made in this PR under PROTECTED rules, after Lynn has been told (FR13).
- Run order: build FR1 first and merge nothing yet; run the drill from this branch (`gh workflow run db-restore-test.yml --ref <branch>`); fix what breaks; record; Codex review; Lynn's OK; merge.
- Undo: revert the PR. No database or app change to reverse.
- Docs: `requirements-database-backups.md` (new checks, file drill, wipe; also fix its "anon key / Cloudflare Pages" wording in the runbook), `QA_Test_Plan.md` cases, `CLAUDE.md` Backups bullet via `doc-updater`.
- Design System compliance: no UI files touched.

## Repo Findings & Risks

- **Logs expose private details** (FR1): `scripts/backup-storage.sh` runs `aws s3 sync` with default output; 8 paths appeared in the 2026-12-10 run. Past logs are still there until GitHub expires them (open question 3).
- **Scratch holds a full copy of production** after every drill (FR2).
- **Drill is behind the database** (item 4 above). Likely trouble spots: the gated migrations 0055–0064, and scheduled database jobs that the migrations create in scratch.
- **Free scratch project can pause** when idle, which would fail a quarterly run. It was active on 2026-12-10.
- **After a failed deletion the person's account is still there but already partly emptied** (shared pets passed on, co-owner links removed). Retrying finishes it. This is how 0075 designed it; this spec proves it, and does not change it.
- **After state S4 the app shows an error** ("Unauthorized" or the generic delete message) although the account is gone. Cosmetic and rare; not fixed here.
- **No one-command real recovery.** A true disaster still means restoring the database, then files, then re-pointing the app. The drill proves the parts, not the whole.

## Non-Goals

- Restoring into production or rehearsing the app cut-over.
- Retry testing for deleting a single pet (`delete-pet`), or for the test-account reset.
- Backups for dev or staging; point-in-time recovery.
- Deleting old backups or changing how long they are kept.

## Open Questions (all answered "yes" by Lynn, 2026-12-10)

1. **If production has no test-account files,** will you add two as test1@ on the live site? *Recommended: yes.* The alternative is using the shared demo photos, which are not test-account files and so would not meet D5.
2. **Empty the scratch project after every drill?** *Recommended: yes.* Cost: you can no longer browse the restored data afterwards; the record holds the counts instead.
3. **Delete the old photo-backup run logs from GitHub?** *Recommended: yes, once the fix is merged.* It cannot be undone and removes that run history; the backups themselves are not touched.

## Decisions made during planning (Lynn, 2026-12-10: "Yes, both")

1. **Deleted-file recovery (FR9, AC6)** is required for this proof run. A scheduled quarterly run that finds no deleted test file reports "none available" and still passes (backups keep deleted files only 30 days).
2. **The photo-backup log fix (FR1)** ships first in its own small PR, with Lynn's OK to merge, ahead of the drills. This changes "merge nothing yet" in the run order.
