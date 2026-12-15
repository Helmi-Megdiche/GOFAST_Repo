#!/usr/bin/env bash
# Restore test (H1 T57, #235). Run on the staging host, as root. Restores the latest restic snapshot into a throwaway
# compose project `gofast-restore-<date>` (restore-compose.yaml: no published port, data in tmpfs), loads db.dump,
# compares the row count of every table in core and gestion with counts.tsv taken at backup time, prints PASS or FAIL
# and the elapsed seconds, then tears the project down. It never touches the running project (`gofast`).
# Roles first (globals.sql from the snapshot, the postgres role lines removed), then the database is created from
# template0 (no postgis/topology/tiger from the image left to clash with the dump), then pg_restore --exit-on-error:
# any restore error is a FAIL. The guard values come only from restic.env, and STAGING_HOST must be this machine.
# GOFAST_ROOT exists for the tests.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=/dev/null  # ../lib/staging-only.sh, sourced at run time (CI runs shellcheck without -x)
. "$HERE/../lib/staging-only.sh"
# shellcheck source=/dev/null  # ../lib/backup-common.sh, sourced at run time (CI runs shellcheck without -x)
. "$HERE/../lib/backup-common.sh"
COMPOSE_FILE="$HERE/restore-compose.yaml"
DB="fastgo"

load_restic_env || exit 1
staging_only_guard "${STAGING_DOMAIN:-}" local # MUT-guard

umask 077
SECONDS=0
RPROJECT="gofast-restore-$(date -u +%Y%m%d)"
# shellcheck disable=SC2153  # PROJECT is set by backup-common.sh; RPROJECT is a different, deliberate name
[ "$RPROJECT" != "$PROJECT" ] || { echo "refused: the restore project would be the running one" >&2; exit 1; }
rcompose() { RESTORE_PG_PASSWORD="$PW" docker compose -p "$RPROJECT" -f "$COMPOSE_FILE" "$@"; }

PW=""; WORK=""; UP=0; GLOBALS_RC=0; CREATE_RC=0; RESTORE_RC=0
cleanup() {
  local rc=$?
  if [ "$UP" = 1 ]; then rcompose down -v --remove-orphans > /dev/null 2>&1 || echo "WARNING: could not tear down $RPROJECT, remove it by hand" >&2; fi # MUT-down
  [ -z "$WORK" ] || rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

# A project of that name already there (a second run on the same day, or a leftover): refuse, do not reuse it.
if [ -n "$(docker ps -a -q --filter "label=com.docker.compose.project=$RPROJECT" 2>/dev/null)" ]; then # MUT-exists
  echo "refused: a project named $RPROJECT already exists; tear it down first" >&2; exit 1
fi

PW=$(head -c 24 /dev/urandom | base64 | tr -d '/+=\n')
WORK=$(mktemp -d "$ROOT/restore-tmp.XXXXXX")

RESTORED=$(restic restore latest --tag gofast-staging --target "$WORK")
SNAP=$(printf '%s\n' "$RESTORED" | sed -n 's/.*Snapshot \([0-9a-f]\{8,\}\).*/\1/p' | head -1)
DUMP=$(find "$WORK" -name db.dump -type f | head -1)
COUNTS=$(find "$WORK" -name counts.tsv -type f | head -1)
S3TAR=$(find "$WORK" -name s3.tar -type f | head -1)
GLOBALS=$(find "$WORK" -name globals.sql -type f | head -1)
[ -n "$DUMP" ] && [ -n "$COUNTS" ] && [ -n "$S3TAR" ] && [ -n "$GLOBALS" ] || { echo "FAIL: the snapshot does not hold db.dump, globals.sql, counts.tsv and s3.tar"; exit 1; }

UP=1
rcompose up -d --wait > /dev/null
# The postgres role exists in the throwaway cluster already: its lines are dropped, everything else must apply.
sed -E '/^(CREATE|ALTER) ROLE postgres( |;)/d' "$GLOBALS" | rcompose exec -T postgres psql -q -U postgres -d postgres -v ON_ERROR_STOP=1 > "$WORK/globals.out" 2> "$WORK/globals.err" || GLOBALS_RC=$? # MUT-globals
rcompose exec -T postgres psql -q -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE $DB TEMPLATE template0" < /dev/null > /dev/null 2> "$WORK/create.err" || CREATE_RC=$? # MUT-template0
rcompose exec -T postgres pg_restore -U postgres -d "$DB" --exit-on-error < "$DUMP" 2> "$WORK/restore.err" || RESTORE_RC=$? # MUT-load
rcompose exec -T postgres psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -At -F $'\t' -c "$COUNTS_SQL" > "$WORK/restored.tsv" || { echo "counting the restored tables failed" >&2; : > "$WORK/restored.tsv"; }

RESULT=PASS
if ! diff -u "$COUNTS" "$WORK/restored.tsv" > "$WORK/diff.txt"; then RESULT=FAIL; fi # MUT-diff
tar -tf "$S3TAR" > /dev/null 2>&1 || { RESULT=FAIL; echo "s3.tar is not a readable archive"; }
[ -s "$COUNTS" ] || RESULT=FAIL
# Any error while loading the snapshot is a FAIL, whatever the counts say.
if [ "$GLOBALS_RC" != 0 ] || [ "$CREATE_RC" != 0 ] || [ "$RESTORE_RC" != 0 ]; then RESULT=FAIL; fi # MUT-restoreerr

TABLES=$(wc -l < "$COUNTS")
[ "$RESULT" = PASS ] || sed -n '1,40p' "$WORK/diff.txt"
if [ "$GLOBALS_RC" != 0 ] || [ "$CREATE_RC" != 0 ] || [ "$RESTORE_RC" != 0 ]; then
  echo "loading the snapshot failed (roles $GLOBALS_RC, create database $CREATE_RC, pg_restore $RESTORE_RC); first errors:"
  head -n 5 "$WORK/globals.err" "$WORK/create.err" "$WORK/restore.err"
fi
echo "$RESULT: snapshot ${SNAP:-unknown}, $TABLES tables compared, restored into $RPROJECT, $SECONDS s"
[ "$RESULT" = PASS ]
