# Target guard for every script that destroys or writes restored data (spec
# 0048, spec 0094). Source this file; don't run it.
#
# require_scratch_target <connection string or project URL> <variable name>
#
# Refuses unless the whole value is an address of the project named by
# RESTORE_TEST_ALLOW_TARGET (the scratch project's 20-letter ref), in one of
# these shapes and no other:
#   postgresql://postgres.<ref>:<password>@<host>.pooler.supabase.com[:port]/postgres
#   postgresql://postgres:<password>@db.<ref>.supabase.co[:port]/postgres
#   https://<ref>.supabase.co
# postgres:// is accepted too; the port is 5432 or 6543. No query string: libpq
# lets "?host=" and friends replace what the address says. In a password, "@",
# "/" and spaces must be percent-encoded, or libpq reads a different host.
# The value and the ref are never printed: the repo is public, so its run logs
# are too.
require_scratch_target() {
  local LC_ALL=C
  local value="$1" name="$2" ref="${RESTORE_TEST_ALLOW_TARGET:-}" variable
  if [ -z "$ref" ]; then
    echo "RESTORE_TEST_ALLOW_TARGET is not set — refusing to run a destructive restore against an unverified target." >&2
    exit 1
  fi
  if ! [[ "$ref" =~ ^[a-z]{20}$ ]]; then
    echo "RESTORE_TEST_ALLOW_TARGET is not a project ref (20 lowercase letters) — refusing to run." >&2
    exit 1
  fi
  # libpq reads these too, and some change where it connects whatever the
  # connection string says.
  for variable in PGHOST PGHOSTADDR PGPORT PGUSER PGDATABASE PGSERVICE PGSERVICEFILE; do
    if [ -n "${!variable:-}" ]; then
      echo "$variable is set, which can redirect a database connection — refusing to run." >&2
      exit 1
    fi
  done

  local password='[^@/[:space:]]+' tail='(:(5432|6543))?/postgres'
  local pooler="^postgres(ql)?://postgres\.${ref}:${password}@([a-z0-9-]+\.)+pooler\.supabase\.com${tail}\$"
  local direct="^postgres(ql)?://postgres:${password}@db\.${ref}\.supabase\.co${tail}\$"
  local project="^https://${ref}\.supabase\.co/?\$"
  if ! [[ "$value" =~ $pooler || "$value" =~ $direct || "$value" =~ $project ]]; then
    echo "$name does not reference the expected scratch project in an accepted form — refusing to run. This guard exists so a misconfigured target fails loudly instead of silently wiping the wrong database." >&2
    exit 1
  fi
}
