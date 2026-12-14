#!/usr/bin/env bash
# Backup of the staging database and object storage to restic (H1 T57, #235). Run on the staging host, as root.
# Staging and fake data only (the guard refuses anything else). One snapshot holds:
#   db.dump    pg_dump -Fc of the app database, taken with docker compose exec (no host port)
#   counts.tsv exact row count of every table in the schemas core and gestion, taken just before the dump
#   s3.tar     the SeaweedFS data directory (live copy of the s3 container's /data)
# The repository and the password command come from /opt/gofast/secrets/restic.env (root, mode 600).
# Nothing is pruned or forgotten here: retention is [À FIXER] (README). One JSON line goes to backup.log.
# GOFAST_ROOT and GOFAST_LOG_DIR exist for the tests.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=../lib/staging-only.sh
. "$HERE/../lib/staging-only.sh"
# shellcheck source=../lib/backup-common.sh
. "$HERE/../lib/backup-common.sh"
LOG_DIR="${GOFAST_LOG_DIR:-/var/log/gofast}"
LOG="$LOG_DIR/backup.log"
DB="fastgo"

load_restic_env || exit 1
staging_only_guard "${STAGING_DOMAIN:-}" # MUT-guard

umask 077
SECONDS=0
STEP="start"; WORK=""; SNAP=""; DBBYTES=0; TABLES=0
log_result() { # status
  mkdir -p "$LOG_DIR"
  printf '{"ts":"%s","status":"%s","step":"%s","snapshot":"%s","db_bytes":%s,"tables":%s,"seconds":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$STEP" "$SNAP" "$DBBYTES" "$TABLES" "$SECONDS" >> "$LOG"
}
finish() {
  local rc=$?
  [ -z "$WORK" ] || rm -rf "$WORK"
  if [ "$rc" -ne 0 ]; then log_result fail; echo "backup failed at step $STEP" >&2; fi
  exit "$rc"
}
trap finish EXIT

WORK=$(mktemp -d "$ROOT/backup-tmp.XXXXXX")

STEP="counts"
gcompose exec -T postgres psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -At -F $'\t' -c "$COUNTS_SQL" > "$WORK/counts.tsv"
TABLES=$(wc -l < "$WORK/counts.tsv")
[ "$TABLES" -gt 0 ] || { echo "no table found in core or gestion: nothing to compare a restore with, refused" >&2; exit 1; } # MUT-counts

STEP="pg_dump"
gcompose exec -T postgres pg_dump -Fc -U postgres -d "$DB" > "$WORK/db.dump" # MUT-fc
[ -s "$WORK/db.dump" ] || { echo "empty dump" >&2; exit 1; }
DBBYTES=$(wc -c < "$WORK/db.dump")

STEP="s3"
gcompose exec -T s3 tar -C /data -cf - . > "$WORK/s3.tar"

STEP="restic"
RES=$(cd "$WORK" && restic backup --json --tag gofast-staging db.dump counts.tsv s3.tar)
SNAP=$(printf '%s\n' "$RES" | sed -n 's/.*"message_type":"summary".*"snapshot_id":"\([0-9a-f]*\)".*/\1/p' | tail -1)
[ -n "$SNAP" ] || { echo "restic did not report a snapshot id" >&2; exit 1; }

STEP="done"
log_result ok
echo "backup ok: snapshot ${SNAP:0:8}, $TABLES tables, $SECONDS s"
