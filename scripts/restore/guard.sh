# Target guard for every script that destroys or writes restored data (spec
# 0048, spec 0094). Source this file; don't run it.
#
# require_scratch_target <connection string or project URL> <variable name>
#
# Refuses unless RESTORE_TEST_ALLOW_TARGET (the scratch project's ref) is set
# and appears in the value. The value and the ref are never printed: the repo
# is public, so its run logs are too.
require_scratch_target() {
  local value="$1" name="$2"
  if [ -z "${RESTORE_TEST_ALLOW_TARGET:-}" ]; then
    echo "RESTORE_TEST_ALLOW_TARGET is not set — refusing to run a destructive restore against an unverified target." >&2
    exit 1
  fi
  case "$value" in
    *"$RESTORE_TEST_ALLOW_TARGET"*) ;;
    *)
      echo "$name does not reference the expected scratch project — refusing to run. This guard exists so a misconfigured target fails loudly instead of silently wiping the wrong database." >&2
      exit 1
      ;;
  esac
}
