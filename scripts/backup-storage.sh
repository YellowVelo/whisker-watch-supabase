#!/usr/bin/env bash
# Copies every file in production's Supabase Storage "uploads" bucket
# (pet photos, vaccine record scans, bloodwork reports) into a dedicated
# R2 bucket, independent of the Supabase account.
#
# Deleting a file from the app never deletes its backup copy straight
# away: the backup exists to survive an accidental delete, not just a lost
# bucket. Instead (spec 0075), a backup copy whose file is no longer in
# Supabase is MOVED from uploads/ to deleted/uploads/ in R2. An R2
# lifecycle rule on the deleted/ prefix removes it 30 days later, which
# is what the Privacy Policy promises ("backups ... deleted automatically
# within 30 days"). To restore a recently deleted file, look under
# deleted/uploads/.
#
# Safety stop: if Supabase lists no files at all, or the move would touch
# more than half of the backup (and more than 50 files), the script exits
# with an error before moving anything, so a failed or partial listing
# can never empty the backup. Set ALLOW_LARGE_PRUNE=1 (the workflow's
# manual-run input) to allow a genuinely large clean-up once.
#
# Required env vars: SUPABASE_STORAGE_S3_ACCESS_KEY_ID,
# SUPABASE_STORAGE_S3_SECRET_ACCESS_KEY, SUPABASE_STORAGE_S3_ENDPOINT,
# R2_ACCOUNT_ID, R2_STORAGE_ACCESS_KEY_ID, R2_STORAGE_SECRET_ACCESS_KEY,
# R2_STORAGE_BUCKET_NAME
#
# The repo is public, so this log is too (spec 0094, FR1): it must never
# show a file path, account ID, file name or object key, including when
# something fails. Every command that handles those runs through quietly(),
# which keeps its output out of the log. Keep any new one inside it.
set -euo pipefail

R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

# aws s3 sync only accepts one pair of credentials per invocation, so a
# direct source-to-destination sync across two different S3-compatible
# providers isn't possible in one command. Instead: sync source -> local
# tmp dir (Supabase creds), then local tmp dir -> R2 (R2 creds).
WORKDIR=$(mktemp -d)
# Beside WORKDIR, not inside it: everything inside is uploaded to R2.
LIVE_KEYS="$WORKDIR.live"
BACKUP_KEYS="$WORKDIR.backup"
LISTING="$WORKDIR.listing"
LISTED_KEYS="$WORKDIR.listed"
ERRORS="$WORKDIR.errors"
cleanup() {
  rm -rf "$WORKDIR"
  rm -f "$LIVE_KEYS" "$BACKUP_KEYS" "$LISTING" "$LISTED_KEYS" "$ERRORS"
}
trap cleanup EXIT

# Turns captured error text into one of a few fixed phrases. The text itself
# names files and addresses, so none of it is ever printed.
error_class() {
  local code
  for code in AccessDenied InvalidAccessKeyId SignatureDoesNotMatch ExpiredToken \
    NoSuchBucket NoSuchKey SlowDown InternalError ServiceUnavailable RequestTimeout 403 404; do
    if grep -qF "($code)" "$ERRORS"; then echo "$code"; return; fi
  done
  if grep -qF "Could not connect to the endpoint URL" "$ERRORS"; then echo "could not connect"
  elif grep -qiE "timed out|timeout" "$ERRORS"; then echo "timed out"
  elif grep -qF "Unable to locate credentials" "$ERRORS"; then echo "missing credentials"
  elif grep -qF "No space left on device" "$ERRORS"; then echo "disk full"
  else echo "unrecognised error"
  fi
}

# quietly "<step name>" <output file> <command...>
# Sends the command's normal output to the file and holds back its error
# output. On failure, prints the step, exit code and error class, then exits
# with the command's own exit code.
quietly() {
  local step="$1" out="$2" code=0
  shift 2
  "$@" > "$out" 2> "$ERRORS" || code=$?
  if [ "$code" -ne 0 ]; then
    echo "ERROR: $step failed (exit $code: $(error_class))" >&2
    exit "$code"
  fi
}

echo "== Downloading from Supabase Storage =="
AWS_ACCESS_KEY_ID="$SUPABASE_STORAGE_S3_ACCESS_KEY_ID" \
AWS_SECRET_ACCESS_KEY="$SUPABASE_STORAGE_S3_SECRET_ACCESS_KEY" \
quietly "download from Supabase Storage" /dev/null \
  aws s3 sync "s3://uploads" "$WORKDIR" \
  --endpoint-url "$SUPABASE_STORAGE_S3_ENDPOINT" --region auto --only-show-errors

echo "== Uploading to R2 (additive) =="
AWS_ACCESS_KEY_ID="$R2_STORAGE_ACCESS_KEY_ID" \
AWS_SECRET_ACCESS_KEY="$R2_STORAGE_SECRET_ACCESS_KEY" \
quietly "upload to R2" /dev/null \
  aws s3 sync "$WORKDIR" "s3://${R2_STORAGE_BUCKET_NAME}/uploads" \
  --endpoint-url "$R2_ENDPOINT" --region auto --only-show-errors

echo "== Moving backup copies of deleted files to deleted/ =="
list_downloaded() {
  cd "$WORKDIR" && find . -type f | sed 's|^\./|uploads/|' | LC_ALL=C sort
}
(quietly "listing the downloaded files" "$LIVE_KEYS" list_downloaded)
AWS_ACCESS_KEY_ID="$R2_STORAGE_ACCESS_KEY_ID" \
AWS_SECRET_ACCESS_KEY="$R2_STORAGE_SECRET_ACCESS_KEY" \
quietly "listing the R2 backup" "$LISTING" \
  aws s3api list-objects-v2 --bucket "$R2_STORAGE_BUCKET_NAME" --prefix uploads/ \
  --endpoint-url "$R2_ENDPOINT" --region auto --output json
quietly "reading the R2 listing" "$LISTED_KEYS" jq -r '.Contents[]?.Key' "$LISTING"
LC_ALL=C sort "$LISTED_KEYS" > "$BACKUP_KEYS"

LIVE_COUNT=$(wc -l < "$LIVE_KEYS")
BACKUP_COUNT=$(wc -l < "$BACKUP_KEYS")
TO_MOVE=$(LC_ALL=C comm -13 "$LIVE_KEYS" "$BACKUP_KEYS")
MOVE_COUNT=$(printf '%s' "$TO_MOVE" | grep -c . || true)
echo "live files: $LIVE_COUNT, backup copies: $BACKUP_COUNT, to move: $MOVE_COUNT"

if [ "$LIVE_COUNT" -eq 0 ]; then
  echo "SAFETY STOP: Supabase listed no files. Nothing moved." >&2
  exit 1
fi
if [ "$MOVE_COUNT" -gt 50 ] && [ $((MOVE_COUNT * 2)) -gt "$BACKUP_COUNT" ] && [ "${ALLOW_LARGE_PRUNE:-0}" != "1" ]; then
  echo "SAFETY STOP: would move $MOVE_COUNT of $BACKUP_COUNT backup copies. Nothing moved." >&2
  echo "If that is really right, re-run the workflow by hand with allow_large_prune." >&2
  exit 1
fi

printf '%s\n' "$TO_MOVE" | while IFS= read -r key; do
  [ -z "$key" ] && continue
  AWS_ACCESS_KEY_ID="$R2_STORAGE_ACCESS_KEY_ID" \
  AWS_SECRET_ACCESS_KEY="$R2_STORAGE_SECRET_ACCESS_KEY" \
  quietly "move to deleted/" /dev/null \
    aws s3 mv "s3://${R2_STORAGE_BUCKET_NAME}/${key}" "s3://${R2_STORAGE_BUCKET_NAME}/deleted/${key}" \
    --endpoint-url "$R2_ENDPOINT" --region auto --only-show-errors
done

echo "== Done =="
