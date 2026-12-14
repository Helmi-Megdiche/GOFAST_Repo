#!/usr/bin/env bash
# Backup of the staging database and object storage to restic (H1 T57, #235). Run on the staging host, as root.
# Staging and fake data only (the guard refuses anything else, including a host that is not STAGING_HOST). One snapshot holds:
#   db.dump     pg_dump -Fc of the app database, taken with docker compose exec (no host port)
#   globals.sql pg_dumpall --globals-only --no-role-passwords (roles; the restore test applies it first)
#   counts.tsv  exact row count of every table in the schemas core and gestion, taken in the SAME snapshot as the dump:
#               one psql session opens a REPEATABLE READ transaction and exports its snapshot, counts in it, and stays open
#               while pg_dump --snapshot reads the same data; then COMMIT
#   s3.tar      the SeaweedFS data directory (live copy of the s3 container's /data, may be inconsistent: README)
# The repository, the password command and the guard values (GOFAST_ENV, STAGING_HOST, STAGING_DOMAIN) come only from
# /opt/gofast/secrets/restic.env (root, mode 600), never from the inherited environment.
# Nothing is pruned or forgotten here: retention is [À FIXER] (README). One JSON line goes to backup.log, also on a refusal.
# restic exit 3 (some files unreadable, snapshot still made) is its own status "incomplete" with the snapshot id.
# GOFAST_ROOT and GOFAST_LOG_DIR exist for the tests.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=/dev/null  # ../lib/staging-only.sh, sourced at run time (CI runs shellcheck without -x)
. "$HERE/../lib/staging-only.sh"
# shellcheck source=/dev/null  # ../lib/backup-common.sh, sourced at run time (CI runs shellcheck without -x)
. "$HERE/../lib/backup-common.sh"
LOG_DIR="${GOFAST_LOG_DIR:-/var/log/gofast}"
LOG="$LOG_DIR/backup.log"
DB="fastgo"

umask 077
trap '' PIPE # a psql that died must give a failed write, not kill this script before it logs
SECONDS=0
STEP="start"; WORK=""; SNAP=""; DBBYTES=0; TABLES=0; INCOMPLETE=0; PSQL_PID=""
log_result() { # status
  mkdir -p "$LOG_DIR"
  printf '{"ts":"%s","status":"%s","step":"%s","snapshot":"%s","db_bytes":%s,"tables":%s,"seconds":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$STEP" "$SNAP" "$DBBYTES" "$TABLES" "$SECONDS" >> "$LOG"
}
finish() {
  local rc=$?
  { exec 7>&-; } 2> /dev/null || true
  [ -z "$PSQL_PID" ] || kill "$PSQL_PID" 2> /dev/null || true
  [ -z "$WORK" ] || rm -rf "$WORK"
  if [ "$rc" -ne 0 ]; then
    if [ "$INCOMPLETE" = 1 ]; then log_result incomplete; echo "backup incomplete (some files unreadable), snapshot ${SNAP:0:8} exists" >&2
    else log_result fail; echo "backup failed at step $STEP" >&2; fi
  fi
  exit "$rc"
}
trap finish EXIT # every refusal below goes through it and leaves one line in backup.log

STEP="restic.env"
load_restic_env || exit 1
STEP="guard"
staging_only_guard "${STAGING_DOMAIN:-}" local # MUT-guard

WORK=$(mktemp -d "$ROOT/backup-tmp.XXXXXX")

# Wait until the psql session has printed the marker line; fail if it dies first.
psql_wait() { # marker
  until grep -qx -- "$1" "$WORK/psql.out"; do
    if ! kill -0 "$PSQL_PID" 2> /dev/null; then
      grep -qx -- "$1" "$WORK/psql.out" && return 0
      echo "the psql session ended before $1" >&2; return 1
    fi
    sleep 0.1
  done
}

STEP="snapshot"
mkfifo "$WORK/psql.in"
gcompose exec -T postgres psql -q -U postgres -d "$DB" -v ON_ERROR_STOP=1 -At -F $'\t' < "$WORK/psql.in" > "$WORK/psql.out" 2> "$WORK/psql.err" &
PSQL_PID=$!
exec 7> "$WORK/psql.in"
printf '%s\n' 'BEGIN ISOLATION LEVEL REPEATABLE READ;' 'SELECT pg_export_snapshot();' '\echo SNAP_DONE' >&7 # MUT-isolation
psql_wait SNAP_DONE
PGSNAP=$(head -1 "$WORK/psql.out")
[[ "$PGSNAP" =~ ^[0-9A-F]+(-[0-9A-F]+)+$ ]] || { echo "no valid exported snapshot id" >&2; exit 1; }

STEP="counts"
printf '%s;\n\\echo COUNTS_DONE\n' "$COUNTS_SQL" >&7
psql_wait COUNTS_DONE
sed -n '/^SNAP_DONE$/,/^COUNTS_DONE$/{//!p}' "$WORK/psql.out" > "$WORK/counts.tsv"
TABLES=$(wc -l < "$WORK/counts.tsv")
[ "$TABLES" -gt 0 ] || { echo "no table found in core or gestion: nothing to compare a restore with, refused" >&2; exit 1; } # MUT-counts

STEP="pg_dump"
gcompose exec -T postgres pg_dump -Fc --snapshot="$PGSNAP" -U postgres -d "$DB" > "$WORK/db.dump" # MUT-fc
[ -s "$WORK/db.dump" ] || { echo "empty dump" >&2; exit 1; }
DBBYTES=$(wc -c < "$WORK/db.dump")
printf '%s\n' 'COMMIT;' '\q' >&7 # the snapshot is held until the dump has finished
exec 7>&-
wait "$PSQL_PID" || { PSQL_PID=""; echo "the psql session failed at its end" >&2; exit 1; }
PSQL_PID=""
rm -f "$WORK"/psql.in "$WORK"/psql.out "$WORK"/psql.err # only the files of the snapshot stay in $WORK

STEP="globals"
gcompose exec -T postgres pg_dumpall --globals-only --no-role-passwords -U postgres > "$WORK/globals.sql"
[ -s "$WORK/globals.sql" ] || { echo "empty globals dump" >&2; exit 1; }

STEP="s3"
gcompose exec -T s3 tar -C /data -cf - . > "$WORK/s3.tar"

STEP="restic"
RRC=0
RES=$(cd "$WORK" && restic backup --json --tag gofast-staging db.dump globals.sql counts.tsv s3.tar) || RRC=$?
SNAP=$(printf '%s\n' "$RES" | sed -n 's/.*"message_type":"summary".*"snapshot_id":"\([0-9a-f]*\)".*/\1/p' | tail -1)
if [ "$RRC" = 3 ] && [ -n "$SNAP" ]; then INCOMPLETE=1; exit 3; fi # MUT-incomplete
[ "$RRC" = 0 ] || exit "$RRC"
[ -n "$SNAP" ] || { echo "restic did not report a snapshot id" >&2; exit 1; }

STEP="done"
log_result ok
echo "backup ok: snapshot ${SNAP:0:8}, $TABLES tables, $SECONDS s"
