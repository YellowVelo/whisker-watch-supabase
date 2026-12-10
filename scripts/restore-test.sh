#!/usr/bin/env bash
# Downloads an encrypted backup from R2, decrypts it, and restores it into
# a scratch database for verification. Never point this at production.
#
# Required env vars: RESTORE_TEST_DB_URL, RESTORE_TEST_ALLOW_TARGET,
# BACKUP_ENCRYPTION_PASSPHRASE, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
# R2_ACCOUNT_ID, R2_BUCKET_NAME
# Optional env var: BACKUP_KEY (specific R2 object key; defaults to newest)
#
# The repo is public, so this log is too (spec 0094): every tool runs through
# quiet(), which never prints the tool's own output. Never add "set -x" or
# call psql, pg_restore, gpg or aws directly.
# Run from the repo root.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=restore/guard.sh
source "$SCRIPT_DIR/restore/guard.sh"
# shellcheck source=restore/quiet.sh
source "$SCRIPT_DIR/restore/quiet.sh"

# Same-target guard: this script runs DROP SCHEMA public CASCADE and wipes
# the auth tables on whatever RESTORE_TEST_DB_URL points at. That's safe and
# intentional against the dedicated wysker-watch-restore-scratch project,
# but this workflow also runs unattended on a quarterly schedule now (see
# spec 0048) with nobody watching to catch a misconfigured target before it
# runs.
require_scratch_target "${RESTORE_TEST_DB_URL:-}" RESTORE_TEST_DB_URL

ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

QUIET_DIR=$(mktemp -d)
KNOWN_TABLES="$QUIET_DIR/tables"
cleanup() {
  rm -rf "$QUIET_DIR"
}
trap cleanup EXIT

# Table names a failure message may show: the migrations' own, plus (below)
# those listed in the backup.
cat supabase/migrations/*.sql |
  grep -ioE '^[[:space:]]*create table (if not exists )?[a-z_."]+' |
  awk '{print $NF}' | sed -E 's/.*\.//; s/"//g' >"$KNOWN_TABLES" || true

sql() {
  local step="$1"
  shift
  quiet "$step" psql "$RESTORE_TEST_DB_URL" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose "$@"
}

if [ -z "${BACKUP_KEY:-}" ]; then
  echo "== Finding latest backup =="
  quiet "Finding latest backup" aws s3api list-objects-v2 \
    --endpoint-url "$ENDPOINT" --region auto \
    --bucket "$R2_BUCKET_NAME" --prefix "backups/whisker-watch-" \
    --query 'sort_by(Contents, &LastModified)[-1].Key' --output text
  BACKUP_KEY=$(tr -d '\r' <"$QUIET_DIR/out")
fi

if [ -z "$BACKUP_KEY" ] || [ "$BACKUP_KEY" = "None" ]; then
  echo "No backup found in R2." >&2
  exit 1
fi

# Only a name shaped like backup-db.sh's is printed.
BACKUP_NAME="${BACKUP_KEY##*/}"
if [[ "$BACKUP_NAME" =~ ^whisker-watch-([0-9]{4})([0-9]{2})([0-9]{2})-[0-9]{6}\.dump\.gpg$ ]]; then
  echo "Backup file: $BACKUP_NAME"
  echo "Backup date: ${BASH_REMATCH[1]}-${BASH_REMATCH[2]}-${BASH_REMATCH[3]} (UTC)"
else
  echo "Backup file: name not recognised, so not shown"
  echo "Backup date: unknown"
fi

ENCRYPTED_FILE="$QUIET_DIR/backup.dump.gpg"
DUMP_FILE="$QUIET_DIR/backup.dump"
RESTORE_LIST="$QUIET_DIR/restore.list"

echo "== Downloading =="
quiet "Downloading" aws s3 cp "s3://${R2_BUCKET_NAME}/${BACKUP_KEY}" "$ENCRYPTED_FILE" \
  --endpoint-url "$ENDPOINT" --region auto

echo "== Decrypting =="
quiet "Decrypting" gpg --batch --yes --passphrase "$BACKUP_ENCRYPTION_PASSPHRASE" \
  --decrypt --output "$DUMP_FILE" "$ENCRYPTED_FILE"

echo "== Building restore list =="
# Migration 0061 (spec 0081) drops symptom_logs, wellness_scores and
# food_logs, so the schema rebuilt below no longer has them. A backup taken
# before 0061 ran on that project still holds their rows, and restoring
# those into missing tables makes pg_restore exit non-zero. Leave just those
# three TABLE DATA entries out of the restore list; everything else in the
# backup is restored as before. A newer backup has no such entries, so the
# filter then removes nothing. TOC lines look like
#   "4012; 0 17021 TABLE DATA public food_logs postgres".
# (grep exits 1 only if every line was filtered out, which can't happen
# with a real backup; || true keeps set -e from treating that as fatal.)
quiet "Building restore list" pg_restore -l "$DUMP_FILE"
tr -d '\r' <"$QUIET_DIR/out" >"$RESTORE_LIST.full"
grep -vE '^[0-9]+; [0-9]+ [0-9]+ TABLE DATA public (symptom_logs|wellness_scores|food_logs)( |$)' \
  "$RESTORE_LIST.full" >"$RESTORE_LIST" || true
SKIPPED=$(($(wc -l <"$RESTORE_LIST.full") - $(wc -l <"$RESTORE_LIST")))
echo "Left out $SKIPPED retired-table data entries (migration 0061)"
awk '$4 == "TABLE" && $5 == "DATA" {print $7}' "$RESTORE_LIST" >>"$KNOWN_TABLES"

echo "== Resetting public schema =="
# Makes this drill safely rerunnable against the same scratch project:
# "postgres" owns public (unlike auth/storage/realtime), so this is a
# clean drop/recreate with no ownership errors.
sql "Resetting public schema" -f "$SCRIPT_DIR/restore/reset-public.sql"

# storage.objects isn't ours to drop/recreate, but the policies migration
# 0002 creates on it are ours (owned by postgres) and CREATE POLICY has no
# IF NOT EXISTS, so clear any leftovers from a prior drill run.
sql "Clearing storage policies" -c "
  DROP POLICY IF EXISTS uploads_public_read ON storage.objects;
  DROP POLICY IF EXISTS uploads_insert_own_folder ON storage.objects;
  DROP POLICY IF EXISTS uploads_update_own_folder ON storage.objects;
  DROP POLICY IF EXISTS uploads_delete_own_folder ON storage.objects;
"

# auth data persists across drill runs (the public reset doesn't touch it), so
# empty every auth table the backup has rows for, plus users. Not just users:
# several tables (the audit log, for one) aren't emptied by its cascades.
# Reverse of the backup's order, so rows that point at others go first.
# auth.schema_migrations is Supabase Auth's own record and is kept.
echo "== Emptying auth tables =="
AUTH_TABLES=$( (
  echo users
  awk '$4 == "TABLE" && $5 == "DATA" && $6 == "auth" {print $7}' "$RESTORE_LIST"
) | awk '$0 != "schema_migrations" && !seen[$0]++' | tac)
EMPTY_AUTH=""
for TABLE in $AUTH_TABLES; do
  if ! [[ "$TABLE" =~ ^[a-z_][a-z0-9_]*$ ]]; then
    echo "The backup lists an auth table with an unexpected name; refusing to continue." >&2
    exit 1
  fi
  EMPTY_AUTH+="DELETE FROM auth.$TABLE; "
done
sql "Emptying auth tables" -c "$EMPTY_AUTH"

# Four migrations refuse to run until a deploy marker says that
# environment's frontend is live: 0055 (spec 0071), 0061 (spec 0081), 0063
# (spec 0085) and 0064 (spec 0086). The scratch database has no frontend to
# wait for, so mark all four before replaying. Same snippet as those migrations'
# headers. The private schema isn't reset above, so each line is safe to
# rerun on a later drill.
echo "== Setting deploy markers for gated migrations =="
sql "Setting deploy markers" -c "
  CREATE SCHEMA IF NOT EXISTS private;
  CREATE TABLE IF NOT EXISTS private.deploy_markers (
    key text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  REVOKE ALL ON SCHEMA private FROM anon, authenticated;
  REVOKE ALL ON private.deploy_markers FROM anon, authenticated;
  INSERT INTO private.deploy_markers (key)
  VALUES ('spec_0071_frontend_live'), ('spec_0081_frontend_live'),
         ('spec_0085_frontend_live'), ('spec_0086_frontend_live')
  ON CONFLICT (key) DO NOTHING;
"

echo "== Rebuilding schema from migrations =="
# A real disaster recovery starts from an empty Supabase project: the
# schema comes from replaying supabase/migrations/, not from the backup.
# Three migrations (0003, 0007, 0027) are one-off historical data
# INSERTs hardcoded to specific real pet/user rows, not schema — they
# either conflict with or depend on data that only exists in
# production, so they're skipped here.
for MIGRATION in supabase/migrations/*.sql; do
  case "$(basename "$MIGRATION")" in
    0003_real_data_import.sql | 0007_restore_real_data_new_account.sql | 0027_migrate_symptom_logs_to_checkins.sql)
      echo "Skipping $MIGRATION (historical data recovery, not schema)"
      continue
      ;;
  esac
  echo "Applying $MIGRATION"
  sql "Applying $(basename "$MIGRATION")" -f "$MIGRATION"
done

# The migrations schedule nightly jobs that write rows. Left scheduled, they
# would change the restored data (and the counts) and run between drills.
echo "== Unscheduling database jobs =="
sql "Unscheduling database jobs" -c "SELECT cron.unschedule(jobid) FROM cron.job;"

# observation_types/observation_options seeded by migrations 0014/0026
# (just applied, above) use gen_random_uuid() with no fixed IDs - clear
# those so the backup's rows (with the real, stable production IDs that
# observations rows reference) are what actually gets restored.
sql "Clearing seeded observation rows" -c "
  DELETE FROM public.observation_options;
  DELETE FROM public.observation_types;
"

# Restoring auth.users data fires the on_auth_user_created trigger (just
# created by migration 0001, above), which would insert a stub
# public.profiles row and collide with the real profiles row in the same
# backup. Temporarily no-op the function around the restore (postgres
# owns it, unlike auth.users itself), then put back the definition the
# migrations left, whatever it is by now.
echo "== Pausing handle_new_user =="
sql "Saving handle_new_user" -t -A -c "SELECT pg_get_functiondef('public.handle_new_user()'::regprocedure);"
SAVED_FUNCTION="$QUIET_DIR/handle_new_user.sql"
{
  cat "$QUIET_DIR/out"
  echo ';'
} >"$SAVED_FUNCTION"
sql "Pausing handle_new_user" -c "
  CREATE OR REPLACE FUNCTION public.handle_new_user()
  RETURNS trigger AS \$\$
  BEGIN
    RETURN NEW;
  END;
  \$\$ LANGUAGE plpgsql SECURITY DEFINER;
"

echo "== Restoring data into scratch project =="
# --data-only: only public/auth data, matching how backup-db.sh dumps it.
# --no-owner/--no-acl: source roles don't exist in the scratch project.
# -L: restore only the entries in the list built above.
# Migration 0063 (spec 0085) adds the check constraint pet_sits_dates_sane.
# Any backup taken before prod's bad sit was fixed still contains that sit,
# so restoring its pet_sits data fails this rule. pg_restore loads a table's
# rows in one go, so one bad sit makes the WHOLE pet_sits load fail: every
# sit in that backup is lost, not just the bad one, and then every checklist
# row (pet_sit_logs) and sitter-access row (pet_sitter_access) fails its
# foreign key and is lost too. The risk was accepted (Lynn, 2026-11-26), not
# engineered around. (In Pet Sitter, a sit with a date outside 2000-2100
# reads "Dates not set"; a backwards or over-30-day sit shows its real dates
# but no checklist. Either kind fails this rule.)
# Once 0063 is on main, every drill (by hand or the quarterly 15 Jan/Apr/
# Jul/Oct run) restores prod's NEWEST backup by default, so it fails here
# from the merge until prod's bad sit is fixed and at least one nightly
# backup has run since. After that, older backups (kept 30 days) still fail.
# Drill fix: don't drop the constraint and rerun (this script replays every
# migration and adds it back). Rerun the "Database Restore Test" workflow
# with its backup_key input set to a backup taken after the bad sit was
# fixed. A failed run stops before handle_new_user is reinstated below; that
# only matters for this disposable scratch database.
# Real restore by hand onto a fresh project: first set the deploy markers
# for 0055, 0061, 0063 and 0064 (the "Setting deploy markers" step above), or
# those migrations refuse to run; then replay the migrations, drop the constraint
# BEFORE the first data load (not after a failed one: a second pg_restore
# hits duplicate keys), load, fix or delete the bad sit(s), then re-add it:
#   alter table public.pet_sits drop constraint if exists pet_sits_dates_sane;
#   -- load the data
#   -- fix (update ... set start_date = ..., end_date = ...) or delete the bad sit(s)
#   alter table public.pet_sits add constraint pet_sits_dates_sane check (
#     start_date between '2000-01-01' and '2100-12-31'
#     and end_date between '2000-01-01' and '2100-12-31'
#     and end_date >= start_date
#     and end_date - start_date <= 30
#   );
quiet "Restoring data" pg_restore --data-only --no-owner --no-acl \
  -L "$RESTORE_LIST" \
  -d "$RESTORE_TEST_DB_URL" "$DUMP_FILE"

echo "== Reinstating handle_new_user =="
sql "Reinstating handle_new_user" -f "$SAVED_FUNCTION"

echo "== Verifying restored data (row-count sanity check) =="
# Non-empty check, not a fixed-count match: catches a restore that
# completed without error but silently restored nothing. Doesn't compare
# against a prior run's counts, so normal data growth never trips it.
for TABLE in profiles pets daily_check_ins; do
  sql "Counting $TABLE" -t -A -c "SELECT count(*) FROM public.$TABLE;"
  COUNT=$(tr -d '[:space:]' <"$QUIET_DIR/out")
  if ! [[ "$COUNT" =~ ^[0-9]+$ ]]; then
    echo "public.$TABLE: the count was not a number — treating this as a failed drill." >&2
    exit 1
  fi
  echo "public.$TABLE: $COUNT rows"
  if [ "$COUNT" -eq 0 ]; then
    echo "public.$TABLE is empty after restore — treating this as a failed drill." >&2
    exit 1
  fi
done

echo "== Restore test complete =="
