# Runs the restore tools without letting their output reach the log (spec
# 0094, FR1). The repo is public, and psql, pg_restore, gpg and aws errors can
# quote real rows, file paths and connection strings. Same idea as
# summarizeFailure() in scripts/ci-backend/replay.mjs. Source this file.
#
# Needs QUIET_DIR (a private temporary folder) and KNOWN_TABLES (a file with
# one table name per line).
#
# quiet "<step name>" <command> [args...]
#
# On success nothing is printed; the command's stdout is left in
# $QUIET_DIR/out. On failure only these are printed: our own step name, the
# exit code, an error class from the fixed list below, and a table name that
# is in KNOWN_TABLES. Then the script exits with the command's exit code.

quiet() {
  local step="$1" code=0
  shift
  "$@" >"$QUIET_DIR/out" 2>"$QUIET_DIR/err" || code=$?
  if [ "$code" -ne 0 ]; then
    report_failure "$step" "$code" >&2
    exit "$code"
  fi
}

# The error class for one line of tool output. Only these words can be printed.
error_class() {
  local line="$1" aws_code
  # psql with VERBOSITY=verbose gives the database's own five-character code.
  if [[ "$line" =~ ^(psql:[^\ ]*:\ )?ERROR:\ \ ([0-9A-Z]{5}): ]]; then
    echo "SQLSTATE_${BASH_REMATCH[2]}"
    return
  fi
  if [[ "$line" =~ An\ error\ occurred\ \(([A-Za-z0-9]+)\) ]]; then
    aws_code="${BASH_REMATCH[1]}"
    case "$aws_code" in
      AccessDenied | NoSuchKey | NoSuchBucket | InvalidAccessKeyId | SignatureDoesNotMatch | ExpiredToken | SlowDown | InternalError | 403 | 404)
        echo "aws_$aws_code" ;;
      *) echo "aws_error" ;;
    esac
    return
  fi
  case "$line" in
    *"duplicate key value"*) echo "unique_violation" ;;
    *"violates foreign key constraint"*) echo "foreign_key_violation" ;;
    *"violates check constraint"*) echo "check_violation" ;;
    *"violates not-null constraint"*) echo "not_null_violation" ;;
    *"violates row-level security"*) echo "permission_denied" ;;
    *"permission denied"* | *"must be owner of"*) echo "permission_denied" ;;
    *"invalid input syntax"*) echo "invalid_input" ;;
    *"value too long"*) echo "value_too_long" ;;
    *"already exists"*) echo "already_exists" ;;
    *"password authentication failed"* | *"Unable to locate credentials"*) echo "authentication_failed" ;;
    *"server closed the connection"*) echo "connection_lost" ;;
    *"connection to server"* | *"could not connect"* | *"Could not connect"* | *"could not translate host"*) echo "connection_failed" ;;
    *"does not exist"*) echo "does_not_exist" ;;
    *"decryption failed"* | *"Bad session key"*) echo "decryption_failed" ;;
    *) echo "unclassified" ;;
  esac
}

# The first table named in the line that is one of ours, else "none".
error_table() {
  local candidates name
  candidates=$(printf '%s\n' "$1" |
    grep -oE '(table|relation|COPY) "?[A-Za-z_][A-Za-z0-9_.]*"?' |
    sed -E 's/^[A-Za-z]+ //; s/"//g') || true
  for name in $candidates; do
    name="${name##*.}"
    name="${name%.}"
    if grep -qxF -- "$name" "$KNOWN_TABLES" 2>/dev/null; then
      echo "$name"
      return
    fi
  done
  echo "none"
}

report_failure() {
  local step="$1" code="$2" line class table found=""
  while IFS= read -r line; do
    line="${line%$'\r'}"
    # DETAIL, CONTEXT and friends repeat row data; they are never even read
    # for a class or a table.
    case "$line" in
      DETAIL:* | CONTEXT:* | HINT:* | LINE\ * | STATEMENT:* | "Command was:"*) continue ;;
    esac
    class=$(error_class "$line")
    table=$(error_table "$line")
    [ "$class" = "unclassified" ] && [ "$table" = "none" ] && continue
    found+="class=$class table=$table"$'\n'
    # psql stops at its first error; anything after it is not a second one.
    [[ "$class" == SQLSTATE_* ]] && break
  done <"$QUIET_DIR/err"

  [ -n "$found" ] || found="class=unclassified table=none"$'\n'
  # pg_restore carries on after an error, so there can be several.
  printf '%s' "$found" | awk '!seen[$0]++' | head -n 10 | while IFS= read -r line; do
    echo "FAILED: step=\"$step\" exit=$code $line"
  done
}
