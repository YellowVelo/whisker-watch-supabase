# Requirements: Database Backups

**Status:** Implemented (07-21). This doc describes what exists today and how to use it.
**Source files:** [.github/workflows/db-backup.yml](../../.github/workflows/db-backup.yml), [.github/workflows/db-restore-test.yml](../../.github/workflows/db-restore-test.yml), [scripts/backup-db.sh](../../scripts/backup-db.sh), [scripts/restore-test.sh](../../scripts/restore-test.sh), [scripts/restore-files.mjs](../../scripts/restore-files.mjs), [scripts/restore-wipe.sh](../../scripts/restore-wipe.sh)

## Purpose

The production Supabase project previously had no backup coverage independent of Supabase's own account (`pitr_enabled: false`, `backups: []` at the time this was raised). One incident had already occurred: an `auth.users` row was deleted and was only recoverable because a stray migration file happened to contain the original data as INSERTs — that safety net does not exist for anything created since.

Two layers now exist:

1. **Supabase Daily Backups** — included free on the Pro plan, 7-day retention, one snapshot/day. Requires no configuration; confirm it's active under the project's **Database → Backups → Scheduled backups**. Covers accidental deletes/edits within the same Supabase project.
2. **This system** — a nightly encrypted export to Cloudflare R2, independent of the Supabase account entirely. Covers loss of the Supabase project/account itself (billing lapse, account compromise, Supabase-side incident), not just in-project mistakes.

PITR (point-in-time, second-level granularity) was evaluated and deliberately **not** enabled — it's a $100/month add-on and not justified before the app has real users. Revisit post-launch.

## How it works

**When the backups start (spec 0091, PA-63).** GitHub's own scheduler can't be trusted: it started the nightly jobs 8–12 hours late from mid-November, and from 2026-11-28 it stopped starting them at all. So a small Cloudflare timer, `wysker-watch-backup-timer` (`workers/backup-timer/`), asks GitHub to start the database backup at **08:00 UTC** and the photo backup at **08:15 UTC** every day (and the hourly function check at :07). GitHub's own schedule stays as a fallback at **12:37 UTC** (database) and **12:52 UTC** (photos); a fallback run skips itself, in under a minute, if that workflow already backed up successfully in the last 20 hours. A hand run (Actions → workflow → Run workflow) always does a full backup. Only one run of each backup happens at a time; GitHub keeps at most one waiting, so if a third starts while one runs and one waits, the waiting one shows as "cancelled". The timer is deployed by hand and its GitHub key expires yearly (see `0006` §11).

**Missed-backup alarm.** The database backup checks in with the Sentry cron monitor `nightly-database-backup`, which emails Lynn if a backup is missed or fails. Until 2026-12-04 this never worked: the saved `SENTRY_CRON_URL` was wrong and every check-in got "404 Not Found", hidden by the workflow. Fixed that day, and a failed check-in now shows as a yellow warning on the run (never failing the backup). The photo backup has no Sentry alarm (the free plan allows one monitor).

**Backup** (`db-backup.yml`, started 08:00 UTC by the timer, fallback 12:37 UTC, or by hand via Actions → Run workflow):
1. `pg_dump --data-only` against the production DB, scoped to `public` (application tables) and `auth` (user identities — the schema the original incident needed), excluding `auth.schema_migrations` (Supabase Auth's internal tracker, not writable by the connecting role).
2. Encrypts the dump with `gpg` (AES-256 symmetric).
3. Uploads to the `whisker-watch-db-backups` R2 bucket under `backups/whisker-watch-<timestamp>.dump.gpg`.
4. Deletes backups older than 30 days.

**Why data-only, not full schema:** schema/DDL is already versioned in [supabase/migrations/](../../supabase/migrations/) and pre-provisioned identically on every Supabase project. A full-schema dump/restore against hosted Supabase fails outright — `auth`/`storage`/`realtime`/extension schemas are owned by Supabase-managed roles the connecting `postgres` role can't `DROP`/`CREATE`. Only data needs to travel in the backup; schema comes from replaying migrations.

**Restore drill** (`db-restore-test.yml`, runs automatically every quarter — 09:00 UTC on the 15th of Jan/Apr/Jul/Oct — against the dedicated `wysker-watch-restore-scratch` project, and can also be run anytime via Actions → Run workflow). Inputs for a hand run: `backup_key` picks a specific backup (blank means newest), `skip_files` restores the database only, `force_failure` (test only) fails the run after the data is restored, to show that a failed run still empties the project, `wipe_only` runs no drill and only empties the project. One run at a time. Its logs are public, so they hold counts and step names only. First proof run: `docs/testing/recovery-drill-2026-12-11.md` (counts only). It does three things in order (spec 0094):
1. **Database** (`scripts/restore-test.sh`): downloads and decrypts the backup; resets the `public` schema, the `storage.objects` policies and the auth tables; replays every migration in `supabase/migrations/` **except** `0003_real_data_import.sql`, `0007_restore_real_data_new_account.sql` and `0027_migrate_symptom_logs_to_checkins.sql` (one-off historical data recoveries hardcoded to production IDs); unschedules the database jobs; restores the data with `pg_restore --data-only` (`handle_new_user()` is paused so it can't add stub profiles); then checks every table's row count against the backup file and that only the owner can see restored pets and check-ins.
2. **Test accounts' files** (`scripts/restore-files.mjs`): copies only `test` accounts' files from the photo backup into the scratch `uploads` bucket, recovers one deleted file, compares fingerprints, and checks who can open them. A hand run fails if there is no deleted file to recover; a scheduled run reports "none available".
3. **Wipe** (`scripts/restore-wipe.sh`): a separate `wipe` job on its own runner, so it also runs when the drill job failed, timed out or was cancelled. It ends other database sessions of its role (a cancelled drill can leave one behind), then empties the scratch project (files, app data, accounts).

   **When the project may still hold real data:** the run was **force-cancelled**; the wipe job is red (including a failed database-client install); the wipe job lost its runner or was never started (for example a GitHub outage). Nothing retries by itself. Fix any cause, then Actions → Database Restore Test → Run workflow → tick `wipe_only`, and check it ends green. If GitHub can't run it, run `bash scripts/restore-wipe.sh` by hand with the variables listed at its top.

## Required secrets (GitHub repo → Settings → Secrets and variables → Actions)

| Secret | Purpose |
|---|---|
| `SUPABASE_DB_URL` | Production DB session-pooler connection string (direct connection doesn't work from GitHub's IPv4-only runners without the paid IPv4 add-on) |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` | Cloudflare R2 access, scoped to just the backups bucket |
| `BACKUP_ENCRYPTION_PASSPHRASE` | Symmetric encryption key. **If lost, all existing backups become permanently unreadable** — it's saved in the team password manager, not recoverable any other way |
| `RESTORE_TEST_DB_URL` | Session-pooler string for the dedicated `wysker-watch-restore-scratch` project (ref `fiyaleaxhntubthqmaam`) — permanent, never point this at dev/staging/prod |
| `RESTORE_TEST_ALLOW_TARGET` | The scratch project's 20-letter ref. The drill refuses to run unless `RESTORE_TEST_DB_URL` is that project's session-pooler (`postgres.<ref>` at `*.pooler.supabase.com`) or direct (`db.<ref>.supabase.co`) string with database `/postgres` and no `?` options (percent-encode `@` and `/` in the password), so a misconfigured target fails loudly instead of silently wiping the wrong database (`scripts/restore/guard.sh`) |
| `SCRATCH_SUPABASE_SECRET_KEY`, `SCRATCH_SUPABASE_PUBLISHABLE_KEY` | The scratch project's Secret and Publishable keys, for the file restore and the wipe. The project address is built from `RESTORE_TEST_ALLOW_TARGET` |
| `R2_STORAGE_ACCESS_KEY_ID`, `R2_STORAGE_SECRET_ACCESS_KEY`, `R2_STORAGE_BUCKET_NAME` | The photo backup's R2 access (a different credential from the database backup's). The file restore only lists and reads |

## Known Limitations

- **Storage bucket file contents — resolved.** A nightly job (`storage-backup.yml`, started 08:15 UTC by the timer, 15 minutes after the database backup, fallback 12:52 UTC; see "When the backups start" above) syncs the `uploads` bucket into a dedicated `whisker-watch-storage-backups` R2 bucket, a file deleted from the app is *not* deleted from its backup right away (this protects against accidental deletes, not just a lost bucket). Since spec 0075, its backup copy is moved from `uploads/` to `deleted/uploads/` in R2, and an R2 lifecycle rule removes everything under `deleted/` after 30 days, matching the database dumps' 30 days and the Privacy Policy. A recently deleted file is restored from `deleted/uploads/`. The job stops with an error, moving nothing, if Supabase lists no files or the move would touch more than half the backup (re-run by hand with `allow_large_prune` to override once). Production only; dev/staging hold only test/demo data. The quarterly restore drill restores test accounts' files only (spec 0094); other accounts' files are never downloaded by it. See [0049_Storage_Bucket_Backup_Specification_v1.md](0049_Storage_Bucket_Backup_Specification_v1.md) for the full design.
- **`observation_types`/`observation_options` need ID-stable handling.** These are seeded by migrations 0014/0026 using `gen_random_uuid()` with no fixed IDs, so replaying migrations generates different IDs each time. Real `observations` rows reference the *original* production IDs. The backup includes these tables specifically so their stable IDs travel with the data; a restore must clear the migrations' freshly-seeded rows before restoring the backup's rows (the restore-test script does this — replicate the same order for a real recovery).
- **The three excluded migrations mean a from-scratch rebuild cannot replay the exact historical data-recovery steps.** If those migrations' one-off INSERTs are ever needed again, they'd need manual review against whatever's actually in the backup at restore time.
- **Backups holding a bad pet sit date (spec 0085, accepted risk).** Migration 0063's `pet_sits_dates_sane` rule refuses impossible sit dates. A backup taken before production's one bad sit was fixed still contains it, so restoring that backup fails to load any `pet_sits` (and then `pet_sit_logs` and `pet_sitter_access`). The drill fails on the newest backup until that sit is fixed and one nightly backup has run since. After that, rerun the drill with `backup_key` set to a newer backup. Steps for a restore by hand are in 0063's header. Lynn accepted this on 2026-11-26 because production has no active users.
- **Automated recurring restore drills — resolved.** See [0048_Automated_Quarterly_Restore_Drill_Specification_v1.md](0048_Automated_Quarterly_Restore_Drill_Specification_v1.md) for the full design (quarterly schedule, dedicated scratch project, same-target guard, row-count sanity check).

## Real Disaster Recovery Runbook

If the production Supabase project/account is genuinely lost:

1. Create a new Supabase project.
2. On your own computer, set the variables listed at the top of `scripts/restore-test.sh`, with `RESTORE_TEST_DB_URL` the new project's connection string and `RESTORE_TEST_ALLOW_TARGET` its ref (or run the equivalent steps manually with `psql`/`pg_restore`).
3. Run `bash scripts/restore-test.sh` — this rebuilds schema from migrations and restores the newest backup's data. **Do not use the `db-restore-test.yml` workflow for a real recovery: it empties the project when it finishes** (spec 0094). The script also leaves the migrations' scheduled database jobs unscheduled, so re-create them (the `cron.schedule` calls in `supabase/migrations/`) before going live.
4. Manually review whether the three skipped migrations' historical data needs re-applying by hand, cross-checked against what actually landed from the backup.
5. Repoint the app's `VITE_SUPABASE_URL`/Publishable key (in the Cloudflare Workers build config) at the new project.
6. Storage bucket files (pet photos, documents) — restorable separately from the `whisker-watch-storage-backups` R2 bucket (live files under `uploads/`, files deleted in the last 30 days under `deleted/uploads/`, spec 0075); see [0049_Storage_Bucket_Backup_Specification_v1.md](0049_Storage_Bucket_Backup_Specification_v1.md). Not yet folded into a single one-command recovery process — a real incident currently means restoring the database via steps 1-5 above, then separately copying files back out of the storage-backup bucket.

## Acceptance Criteria

- [x] Nightly automated backup, encrypted, stored independently of the Supabase account.
- [x] 30-day retention with automatic cleanup of older backups.
- [x] Backup verified to actually upload (confirmed non-zero file size in R2).
- [x] Restore verified end-to-end against a scratch project — schema rebuilt from migrations, real data confirmed present in Table Editor afterward.
- [x] Documented restore runbook for a real incident.
- [x] Restore drill runs automatically on a quarterly schedule against a dedicated, disposable scratch project, with a row-count check confirming real data came back and a same-target guard preventing an unattended run from hitting the wrong database.
