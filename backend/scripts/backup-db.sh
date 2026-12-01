#!/usr/bin/env bash
#
# Create and verify a logical backup of the GigCater PostgreSQL database.
#
# Usage (never hardcode credentials in this file):
#   DATABASE_URL='postgresql://...' ./backend/scripts/backup-db.sh
#
# The dump is written to backups/ (git-ignored) with a SHA-256 checksum and a
# row-count report. Run this against the CURRENT production database BEFORE any
# migration. Requires pg_dump/psql version 16+ on PATH.
set -euo pipefail

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is required." >&2
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$ROOT_DIR/backups}"
mkdir -p "$BACKUP_DIR"

STAMP="$(date +%Y%m%d_%H%M%S)"
DUMP="$BACKUP_DIR/gigcater_${STAMP}.dump"
COUNTS="$BACKUP_DIR/gigcater_${STAMP}_rowcounts.txt"

echo "[backup] Dumping database to $DUMP"
# Custom format (-Fc) is compressed, restorable with pg_restore, and supports
# selective restore/verification. No owner/privilege statements, so the dump can
# be restored into a different Supabase role without ownership conflicts.
pg_dump --format=custom --no-owner --no-privileges --file="$DUMP" "$DATABASE_URL"

echo "[backup] Recording row counts"
psql "$DATABASE_URL" --no-psqlrc --tuples-only --command="
  SELECT 'users', count(*) FROM \"users\"
  UNION ALL SELECT 'worker_profiles', count(*) FROM \"worker_profiles\"
  UNION ALL SELECT 'agent_profiles', count(*) FROM \"agent_profiles\"
  UNION ALL SELECT 'events', count(*) FROM \"events\"
  UNION ALL SELECT 'applications', count(*) FROM \"applications\"
  UNION ALL SELECT 'complaints', count(*) FROM \"complaints\";
" | tee "$COUNTS"

echo "[backup] Verifying the archive is readable"
pg_restore --list "$DUMP" >/dev/null

echo "[backup] Writing checksum"
( cd "$BACKUP_DIR" && sha256sum "$(basename "$DUMP")" > "$(basename "$DUMP").sha256" )

echo "[backup] Done."
echo "  dump:     $DUMP"
echo "  checksum: $DUMP.sha256"
echo "  counts:   $COUNTS"
echo
echo "Restore (to an EMPTY non-production database only):"
echo "  pg_restore --no-owner --no-privileges --clean --if-exists -d \"\$TARGET_DATABASE_URL\" \"$DUMP\""
