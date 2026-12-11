#!/usr/bin/env bash
# Empties the scratch project after a restore drill (spec 0094, FR2): every
# file, the public schema, the database jobs and the auth data. Safe to run on
# its own, after a passed, failed or half-finished restore, and again when
# there is nothing left. It first ends every other database session of the
# connecting role, so don't run it while a drill you want to keep is running.
# Never point this at production.
#
# Required env vars: RESTORE_TEST_DB_URL, RESTORE_TEST_ALLOW_TARGET
# Needed only while the project still holds files: SCRATCH_SUPABASE_URL
# (https://<ref>.supabase.co), SCRATCH_SUPABASE_SECRET_KEY
#
# A failing step does not stop the ones after it. The exit code is 0 only if
# every step passed AND the final check finds nothing left.
#
# The repo is public, so this log is too: every tool runs through quiet(),
# which never prints the tool's own output. Only counts and step names are
# printed. Never add "set -x" or call psql or curl directly.
#
# Kept on purpose: auth.schema_migrations (Supabase Auth's own record) and
# private.deploy_markers (holds no restored data).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=restore/guard.sh
source "$SCRIPT_DIR/restore/guard.sh"
# shellcheck source=restore/quiet.sh
source "$SCRIPT_DIR/restore/quiet.sh"

require_scratch_target "${RESTORE_TEST_DB_URL:-}" RESTORE_TEST_DB_URL
API_URL="${SCRATCH_SUPABASE_URL:-}"
if [ -n "$API_URL" ]; then
  require_scratch_target "$API_URL" SCRATCH_SUPABASE_URL
  if [[ "$API_URL" != https://* ]]; then
    echo "SCRATCH_SUPABASE_URL must be the project's https:// address — refusing to run." >&2
    exit 1
  fi
fi

QUIET_DIR=$(mktemp -d) || exit 1
KNOWN_TABLES="$QUIET_DIR/tables"
cleanup() {
  rm -rf "$QUIET_DIR"
}
trap cleanup EXIT

cat "$SCRIPT_DIR"/../supabase/migrations/*.sql 2>/dev/null |
  grep -ioE '^[[:space:]]*create table (if not exists )?[a-z_."]+' |
  awk '{print $NF}' | sed -E 's/.*\.//; s/"//g' >"$KNOWN_TABLES" || true

FAILED=0

# quiet() exits when a tool fails, so each step runs in its own subshell and
# the script carries on.
attempt() {
  (quiet "$@") || {
    FAILED=1
    return 1
  }
}

sql() {
  local step="$1"
  shift
  attempt "$step" psql "$RESTORE_TEST_DB_URL" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose "$@"
}

# A cancelled or timed-out drill can leave its session behind in the database,
# still holding locks or still writing rows. Only sessions of our own role.
echo "== Ending other database sessions =="
sql "Ending other database sessions" -c "
SELECT pg_terminate_backend(pid, 10000) FROM pg_stat_activity
WHERE datname = current_database() AND usename = current_user
  AND backend_type = 'client backend' AND pid <> pg_backend_pid();
"

# Next, so no job writes rows while the rest runs.
echo "== Unscheduling database jobs =="
sql "Unscheduling database jobs" -c "
DO \$\$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    PERFORM cron.unschedule(jobid) FROM cron.job;
  END IF;
END \$\$;
"

# Files go through the Storage API: deleting rows from storage.objects would
# leave the files themselves behind. SQL is only used to read their names.
BATCH=""
BATCH_SIZE=0
BUCKET=""

delete_batch() {
  [ "$BATCH_SIZE" -gt 0 ] || return 0
  printf '{"prefixes":[%s]}' "$BATCH" >"$QUIET_DIR/body"
  attempt "Deleting files" curl --silent --show-error --fail -X DELETE \
    -H "@$QUIET_DIR/headers" -H "Content-Type: application/json" \
    --data-binary "@$QUIET_DIR/body" \
    "${API_URL%/}/storage/v1/object/$BUCKET"
  BATCH=""
  BATCH_SIZE=0
}

delete_files() {
  local list="$QUIET_DIR/files" count bucket name line
  sql "Listing files" -t -A -c \
    "SELECT bucket_id || chr(9) || to_jsonb(name)::text FROM storage.objects ORDER BY bucket_id, name;" ||
    return
  tr -d '\r' <"$QUIET_DIR/out" | grep -v '^$' >"$list" || true
  count=$(($(wc -l <"$list")))
  echo "Files found: $count"
  [ "$count" -gt 0 ] || return 0

  if [ -z "$API_URL" ] || [ -z "${SCRATCH_SUPABASE_SECRET_KEY:-}" ]; then
    echo "FAILED: step=\"Deleting files\" SCRATCH_SUPABASE_URL and SCRATCH_SUPABASE_SECRET_KEY are needed while files remain" >&2
    FAILED=1
    return
  fi
  # In a file, not on curl's command line. printf is built into bash.
  (
    umask 077
    printf 'apikey: %s\nAuthorization: Bearer %s\n' \
      "$SCRATCH_SUPABASE_SECRET_KEY" "$SCRATCH_SUPABASE_SECRET_KEY" >"$QUIET_DIR/headers"
  )

  while IFS= read -r line; do
    bucket="${line%%$'\t'*}"
    name="${line#*$'\t'}"
    if ! [[ "$bucket" =~ ^[A-Za-z0-9_.-]+$ ]]; then
      echo "FAILED: step=\"Deleting files\" a storage bucket has an unexpected name" >&2
      FAILED=1
      continue
    fi
    if [ "$bucket" != "$BUCKET" ] || [ "$BATCH_SIZE" -ge 100 ]; then
      delete_batch
      BUCKET="$bucket"
    fi
    BATCH+="${BATCH:+,}$name"
    BATCH_SIZE=$((BATCH_SIZE + 1))
  done <"$list"
  delete_batch
}

echo "== Deleting files =="
delete_files

# A half-finished reset can leave no public schema for the drop to act on.
echo "== Resetting public schema =="
sql "Restoring a missing public schema" -c "CREATE SCHEMA IF NOT EXISTS public;"
sql "Resetting public schema" -f "$SCRIPT_DIR/restore/reset-public.sql"

# Deleting users doesn't empty every table (the audit log holds emails), so
# every auth table is emptied. Three passes, so the order tables point at each
# other doesn't matter. Anything that could not be emptied is caught below.
echo "== Emptying auth tables =="
sql "Emptying auth tables" -c "
DO \$\$
DECLARE
  name text;
BEGIN
  FOR pass IN 1..3 LOOP
    FOR name IN
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'auth' AND tablename <> 'schema_migrations'
    LOOP
      BEGIN
        EXECUTE format('DELETE FROM auth.%I', name);
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END LOOP;
  END LOOP;
END \$\$;
"

# One line per thing that must be empty: "<name>|<rows>".
verify() {
  local line name count auth_tables=0 left=0 users="" pets="" files=""
  sql "Checking nothing is left" -t -A -c "
    SELECT 'auth.' || tablename,
           (xpath('/row/n/text()', query_to_xml(
             format('SELECT count(*) AS n FROM auth.%I', tablename), false, true, '')))[1]::text
    FROM pg_tables
    WHERE schemaname = 'auth' AND tablename <> 'schema_migrations'
    UNION ALL
    SELECT 'public.pets',
           CASE WHEN to_regclass('public.pets') IS NULL THEN '0'
           ELSE (xpath('/row/n/text()', query_to_xml(
             'SELECT count(*) AS n FROM public.pets', false, true, '')))[1]::text
           END
    UNION ALL
    SELECT 'storage.objects', count(*)::text FROM storage.objects;
  " || return

  while IFS= read -r line; do
    line="${line%$'\r'}"
    [ -n "$line" ] || continue
    if ! [[ "$line" =~ ^((auth|public|storage)\.[a-z0-9_]+)\|([0-9]+)$ ]]; then
      echo "FAILED: step=\"Checking nothing is left\" a result was not a table and a count" >&2
      FAILED=1
      continue
    fi
    name="${BASH_REMATCH[1]}"
    count="${BASH_REMATCH[3]}"
    case "$name" in
      auth.users) users="$count" auth_tables=$((auth_tables + 1)) ;;
      auth.*) auth_tables=$((auth_tables + 1)) ;;
      public.pets) pets="$count" ;;
      storage.objects) files="$count" ;;
    esac
    if [ "$count" -ne 0 ]; then
      echo "Left behind: $name has $count rows" >&2
      left=1
    fi
  done <"$QUIET_DIR/out"

  # A check that didn't report on these three proves nothing.
  if [ -z "$users" ] || [ -z "$pets" ] || [ -z "$files" ]; then
    echo "FAILED: step=\"Checking nothing is left\" users, pets or files were not counted" >&2
    FAILED=1
    return
  fi
  echo "Users: $users"
  echo "Pets: $pets"
  echo "Files: $files"
  echo "Auth data tables checked: $auth_tables"
  [ "$left" -eq 0 ] || FAILED=1
}

echo "== Checking nothing is left =="
verify

if [ "$FAILED" -ne 0 ]; then
  echo "== Wipe FAILED: the scratch project may still hold restored data ==" >&2
  exit 1
fi
echo "== Wipe complete =="
