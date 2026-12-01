#!/usr/bin/env bash
#
# Restore a GigCater dump into a SCRATCH/staging database for rehearsal.
#
# This is intentionally not a production tool: it refuses to run against the
# source database, refuses a non-empty target unless explicitly allowed, verifies
# the dump checksum, and is a dry run unless APPLY=yes.
#
# Usage:
#   TARGET_DATABASE_URL='postgresql://...' \
#     ./backend/scripts/restore-to-staging.sh backups/gigcater_<stamp>.dump
#
# Rehearse first (dry run, the default):
#   TARGET_DATABASE_URL='...' ./backend/scripts/restore-to-staging.sh path/to.dump
#
# Then apply to an EMPTY staging database only:
#   TARGET_DATABASE_URL='...' APPLY=yes ./backend/scripts/restore-to-staging.sh path/to.dump
#
# Optional:
#   SOURCE_DATABASE_URL   refuse if the target equals this (extra safety)
#   ALLOW_NONEMPTY=yes    allow restoring into a database that already has tables
#   VERIFY=yes            run backend/scripts/verify-migration.sql afterwards
#   PATH_TO_PRISMA=...    path to the backend directory (default: script's parent)
#
# Requires PostgreSQL client tools 16+ (pg_restore, psql) on PATH.
# Never hardcode credentials in this file or in shell history you share.
set -euo pipefail

DUMP="${1:-}"
APPLY="${APPLY:-no}"
ALLOW_NONEMPTY="${ALLOW_NONEMPTY:-no}"
VERIFY="${VERIFY:-no}"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_DIR="${PATH_TO_PRISMA:-$ROOT_DIR/backend}"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

[[ -n "$DUMP" ]] || die "usage: TARGET_DATABASE_URL=... $0 <dump file>"
[[ -f "$DUMP" ]] || die "dump file not found: $DUMP"
[[ -n "${TARGET_DATABASE_URL:-}" ]] || die "TARGET_DATABASE_URL is required (the scratch/staging database)."
[[ "$TARGET_DATABASE_URL" != "${SOURCE_DATABASE_URL:-}" ]] || die "TARGET_DATABASE_URL equals SOURCE_DATABASE_URL; refusing to overwrite the source."

for tool in pg_restore psql; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed or not on PATH (PostgreSQL client tools 16+ required)."
done

echo "[restore] Dump:   $DUMP"
echo "[restore] Target: (hidden; TARGET_DATABASE_URL is set)"
echo "[restore] Mode:   $([[ "$APPLY" == "yes" ]] && echo APPLY || echo 'DRY RUN (set APPLY=yes to restore)')"

if [[ -f "$DUMP.sha256" ]]; then
  echo "[restore] Verifying SHA-256 checksum"
  ( cd "$(dirname "$DUMP")" && sha256sum -c "$(basename "$DUMP").sha256" )
else
  echo "[restore] WARNING: no $DUMP.sha256 next to the dump; checksum not verified."
fi

echo "[restore] Checking the archive is readable"
pg_restore --list "$DUMP" >/dev/null

echo "[restore] Checking whether the target is empty"
EXISTING_TABLES="$(psql "$TARGET_DATABASE_URL" --no-psqlrc --tuples-only --no-align \
  --command="SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';" \
  | tr -d '[:space:]')"

if [[ "$EXISTING_TABLES" != "0" ]]; then
  if [[ "$ALLOW_NONEMPTY" != "yes" ]]; then
    die "target already has $EXISTING_TABLES table(s) in schema public. Use an empty database, or set ALLOW_NONEMPTY=yes deliberately."
  fi
  echo "[restore] WARNING: target already has $EXISTING_TABLES table(s); continuing because ALLOW_NONEMPTY=yes."
else
  echo "[restore] Target public schema is empty — good."
fi

RESTORE_CMD=(pg_restore
  --no-owner
  --no-privileges
  --single-transaction
  --exit-on-error
  -d "$TARGET_DATABASE_URL"
  "$DUMP")

if [[ "$APPLY" != "yes" ]]; then
  echo
  echo "[restore] Dry run only. The command that would run:"
  echo "  pg_restore --no-owner --no-privileges --single-transaction --exit-on-error -d \"\$TARGET_DATABASE_URL\" \"$DUMP\""
  echo
  echo "[restore] Re-run with APPLY=yes to restore into this empty staging database."
  exit 0
fi

echo "[restore] Restoring (single transaction; all primary keys and relations preserved)"
"${RESTORE_CMD[@]}"

echo "[restore] Post-restore row counts"
psql "$TARGET_DATABASE_URL" --no-psqlrc --tuples-only --command="
  SELECT 'users', count(*) FROM \"users\"
  UNION ALL SELECT 'worker_profiles', count(*) FROM \"worker_profiles\"
  UNION ALL SELECT 'agent_profiles', count(*) FROM \"agent_profiles\"
  UNION ALL SELECT 'events', count(*) FROM \"events\"
  UNION ALL SELECT 'applications', count(*) FROM \"applications\"
  UNION ALL SELECT 'complaints', count(*) FROM \"complaints\";
"

if [[ "$VERIFY" == "yes" ]]; then
  echo "[restore] Running verify-migration.sql"
  psql "$TARGET_DATABASE_URL" --no-psqlrc -v ON_ERROR_STOP=1 \
    --file "$BACKEND_DIR/scripts/verify-migration.sql"
fi

echo
echo "[restore] Done. Next steps (staging only):"
echo "  1) cd $BACKEND_DIR && DATABASE_URL=\"\$TARGET_DATABASE_URL\" npx prisma migrate deploy"
echo "  2) DATABASE_URL=\"\$TARGET_DATABASE_URL\" npx prisma migrate status"
echo "  3) psql \"\$TARGET_DATABASE_URL\" --file $BACKEND_DIR/scripts/verify-migration.sql"
echo "  4) node $BACKEND_DIR/scripts/staging-smoke.mjs"
echo "Never run prisma db push / migrate reset / migrate dev against staging or production."
