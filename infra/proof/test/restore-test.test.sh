#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies are meant to expand in the child shell
# Tests for infra/proof/backup/restore-test.sh (H1 T57, #235). Fake docker, restic and getent on PATH; no network, no real host.
# Run: bash infra/proof/test/restore-test.test.sh
# RV-12: the suite also runs against broken copies of restore-test.sh ("twins"); each one MUST make it fail.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
BACKUP_DIR=$(cd "$HERE/../backup" && pwd)
REAL="${RESTORE_SH:-$BACKUP_DIR/restore-test.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1
D="staging.example.invalid"; H="192.0.2.10"
PROJ="gofast-restore-$(date -u +%Y%m%d)"

check() { local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); [ "$VERBOSE" = 1 ] && echo "  ok   $name"
  else fail=$((fail+1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"; fi
  return 0; }

new_env() {
  T=$(mktemp -d "$TMP/t.XXXX"); ROOT="$T/root"; BIN="$T/bin"; CALLS="$T/calls"; SNAPDIR="$T/snap"; : > "$CALLS"
  mkdir -p "$ROOT/secrets" "$ROOT/repo" "$BIN" "$SNAPDIR/data"
  printf 'GOFAST_ENV=staging\nSTAGING_HOST=%s\nSTAGING_DOMAIN=%s\nRESTIC_REPOSITORY=sftp:fakeuser@fakebox.invalid:/repo-SECRETMARK\nRESTIC_PASSWORD_COMMAND=cat /nonexistent/pw\n' "$H" "$D" > "$ROOT/secrets/restic.env"
  chmod 600 "$ROOT/secrets/restic.env"
  printf 'core.orders\t12\ncore.users\t3\ngestion.invoices\t7\n' > "$SNAPDIR/counts.tsv"
  cp "$SNAPDIR/counts.tsv" "$T/restored"
  printf 'FAKEDUMP' > "$SNAPDIR/db.dump"
  printf 'CREATE ROLE postgres;\nALTER ROLE postgres WITH SUPERUSER;\nCREATE ROLE app;\n' > "$SNAPDIR/globals.sql"
  printf 'x' > "$SNAPDIR/data/obj"; tar -C "$SNAPDIR/data" -cf "$SNAPDIR/s3.tar" .
  cat > "$BIN/getent" <<'EOF2'
#!/usr/bin/env bash
printf '%s STREAM %s\n' "$FAKE_GETENT" "$2"
EOF2
  cat > "$BIN/ip" <<'EOF2'
#!/usr/bin/env bash
for a in $FAKE_IP; do printf '2: eth0    inet %s/24 scope global eth0\n' "$a"; done
EOF2
  cat > "$BIN/docker" <<'EOF2'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
case "$1" in
  ps) [ -z "${FAKE_EXISTING:-}" ] || echo abc123 ;;
  compose)
    args=" $* "
    case "$args" in
      *" pg_restore "*) cat > /dev/null; if [ -n "${FAKE_RESTORE_FAIL:-}" ]; then echo "pg_restore: error: could not execute query" >&2; exit 1; fi ;;
      *" psql "*" -At "*) cat "$FAKE_RESTORED" ;;
      *" psql "*"CREATE DATABASE"*) [ -z "${FAKE_CREATE_FAIL:-}" ] || { echo "ERROR: database exists" >&2; exit 1; } ;;
      *" psql "*) cat >> "$CALLS.globals"; [ -z "${FAKE_GLOBALS_FAIL:-}" ] || { echo "ERROR: role clash" >&2; exit 1; } ;;
      *" up "*) [ -z "${FAKE_UP_FAIL:-}" ] || exit 1 ;;
    esac ;;
esac
exit 0
EOF2
  cat > "$BIN/restic" <<'EOF2'
#!/usr/bin/env bash
echo "restic $*" >> "$CALLS"
[ "$1" = restore ] || exit 0
target=""; while [ $# -gt 0 ]; do [ "$1" = --target ] && target="$2"; shift; done
mkdir -p "$target/tmp/backup-tmp.X"
for f in db.dump globals.sql counts.tsv s3.tar; do [ "$f" = "${FAKE_MISSING:-}" ] || cp "$FAKE_SNAPDIR/$f" "$target/tmp/backup-tmp.X/$f"; done
[ -z "${FAKE_TAR_BAD:-}" ] || printf 'not a tar' > "$target/tmp/backup-tmp.X/s3.tar"
echo "restoring <Snapshot 1a2b3c4d of [/x] at 2026-12-14 02:30:00 +0000 UTC by root@h> to $target"
EOF2
  chmod +x "$BIN"/*
}

run_restore() {
  local script="$1"
  # shellcheck disable=SC2086
  OUT=$(env -i PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" CALLS="$CALLS" FAKE_RESTORED="$T/restored" FAKE_SNAPDIR="$SNAPDIR" FAKE_GETENT="$H" FAKE_IP="$H" ${EXTRA:-} bash "$script" 2>&1); RC=$?
}
has_call() { grep -qF -- "$1" "$CALLS"; }
no_call() { ! grep -qF -- "$1" "$CALLS"; }
compose_calls() { grep '^docker compose' "$CALLS"; }
left_over() { local f; for f in "$ROOT"/*restore-tmp* "$ROOT"/.*restore-tmp*; do [ -e "$f" ] && return 0; done; return 1; }

suite() { # script
  local s="$1" c
  new_env; run_restore "$s"
  check "pass: exit 0, PASS, snapshot id, table count, seconds" bash -c '[ "$1" = 0 ] && [[ "$2" =~ ^PASS:\ snapshot\ 1a2b3c4d,\ 3\ tables\ compared,\ restored\ into\ '"$PROJ"',\ [0-9]+\ s$ ]]' _ "$RC" "$OUT"
  check "pass: restores the latest snapshot of the staging tag" has_call "restic restore latest --tag gofast-staging --target"
  check "pass: every compose call is in the throwaway project" bash -c '[ "$(grep -c "^docker compose" "$1")" -ge 4 ] && ! grep "^docker compose" "$1" | grep -qv "^docker compose -p '"$PROJ"' -f .*restore-compose.yaml"' _ "$CALLS"
  check "pass: never the running project: no staging compose file, env file or project-directory" bash -c '! grep -E "compose\.staging|compose/compose\.yaml|--env-file|--project-directory|-p gofast( |$)" "$1"' _ "$CALLS"
  check "pass: up, roles, create database, restore, count, then down -v last" bash -c 'grep "^docker compose" "$1" | sed -E "s/.*(up|pg_restore|psql|down) .*/\1/" | tr "\n" " " | grep -q "^up psql psql pg_restore psql down $"' _ "$CALLS"
  check "pass: dump loaded with --exit-on-error (roles come from globals.sql, so owners and grants are kept)" has_call "pg_restore -U postgres -d fastgo --exit-on-error"
  check "pass: database created from template0, in the maintenance database" has_call "psql -q -U postgres -d postgres -v ON_ERROR_STOP=1 -c CREATE DATABASE fastgo TEMPLATE template0"
  check "pass: globals applied with ON_ERROR_STOP, before the database exists, without the postgres role lines" bash -c 'g=$(grep -n "ON_ERROR_STOP=1$" "$1" | head -1 | cut -d: -f1); c=$(grep -n "CREATE DATABASE" "$1" | head -1 | cut -d: -f1); [ -n "$g" ] && [ "$g" -lt "$c" ] && grep -q "CREATE ROLE app" "$1.globals" && ! grep -q "ROLE postgres" "$1.globals"' _ "$CALLS"
  check "pass: working directory removed" bash -c '! ls -A "$1" | grep -q restore-tmp' _ "$ROOT"
  check "pass: no secret, host or password command in the output" bash -c '! printf "%s" "$1" | grep -qF -e SECRETMARK -e "$2" -e nonexistent' _ "$OUT" "$D"
  check "pass: restore-compose.yaml publishes no port and sets no project name" bash -c 'f="$1/restore-compose.yaml"; ! grep -Eq "^\s*(ports|name):" "$f" && grep -q "tmpfs:" "$f"' _ "$BACKUP_DIR"

  # Counts differ: a changed count, a missing table, an extra table, an empty restored database.
  local m
  for m in "core.orders\t11\ncore.users\t3\ngestion.invoices\t7\n" "core.orders\t12\ncore.users\t3\n" "core.orders\t12\ncore.users\t3\ngestion.invoices\t7\ngestion.extra\t0\n" ""; do
    new_env; printf "%b" "$m" > "$T/restored"; run_restore "$s"
    check "FAIL on counts [$(printf '%s' "$m" | tr '\n\t' '|,' | cut -c1-40)]: exit 1, FAIL line, diff shown" bash -c '[ "$1" = 1 ] && [[ "$2" == *"FAIL: snapshot 1a2b3c4d"* && "$2" == *"@@"* ]]' _ "$RC" "$OUT"
    check "FAIL on counts: the project is still torn down" bash -c 'grep -q " down -v " "$1"' _ "$CALLS"
  done
  new_env; run_restore "$s" ; EXTRA=""
  check "pass: the restore test does not use the image database: no POSTGRES_DB in restore-compose.yaml" bash -c '! grep -v "^#" "$1/restore-compose.yaml" | grep -q POSTGRES_DB' _ "$BACKUP_DIR"
  new_env; EXTRA="FAKE_TAR_BAD=1" run_restore "$s"; EXTRA=""
  check "FAIL: s3.tar not a readable archive" bash -c '[ "$1" = 1 ] && [[ "$2" == *FAIL:* ]]' _ "$RC" "$OUT"
  for m in db.dump globals.sql counts.tsv s3.tar; do
    new_env; EXTRA="FAKE_MISSING=$m" run_restore "$s"; EXTRA=""
    check "FAIL: snapshot without $m: exit 1, nothing started" bash -c '[ "$1" = 1 ] && [[ "$2" == *FAIL:* ]] && ! grep -q "^docker compose" "$3"' _ "$RC" "$OUT" "$CALLS"
  done

  # Any error while loading is a FAIL even when the counts match; the project is still torn down.
  local e
  for e in FAKE_RESTORE_FAIL FAKE_GLOBALS_FAIL FAKE_CREATE_FAIL; do
    new_env; EXTRA="$e=1" run_restore "$s"; EXTRA=""
    check "load error [$e]: exit 1, FAIL line, errors shown, project torn down" bash -c '[ "$1" = 1 ] && [[ "$2" == *"FAIL: snapshot"* && "$2" == *"loading the snapshot failed"* ]] && grep -q " down -v " "$3"' _ "$RC" "$OUT" "$CALLS"
  done
  new_env; EXTRA="FAKE_UP_FAIL=1" run_restore "$s"; EXTRA=""
  check "up fails: exit non-zero and the project is torn down anyway" bash -c '[ "$1" != 0 ] && grep -q " down -v " "$2"' _ "$RC" "$CALLS"

  # Refused: nothing runs.
  new_env; EXTRA="FAKE_EXISTING=1" run_restore "$s"; EXTRA=""
  check "same project name already there: refused, no restic, no up, no down" bash -c '[ "$1" != 0 ] && [[ "$2" == *refused* ]] && ! grep -qE "^restic|^docker compose" "$3"' _ "$RC" "$OUT" "$CALLS"
  for c in mode644 missing notstaging otherhost tn notresolve notlocal inherit; do
    new_env
    case "$c" in
      mode644) chmod 644 "$ROOT/secrets/restic.env" ;;
      missing) rm "$ROOT/secrets/restic.env" ;;
      notstaging) sed -i 's/^GOFAST_ENV=.*/GOFAST_ENV=production/' "$ROOT/secrets/restic.env" ;;
      otherhost) sed -i 's/^STAGING_HOST=.*/STAGING_HOST=192.0.2.77/' "$ROOT/secrets/restic.env" ;;
      tn) sed -i 's/^STAGING_DOMAIN=.*/STAGING_DOMAIN=shop.example.tn/' "$ROOT/secrets/restic.env" ;;
      notresolve) EXTRA="FAKE_GETENT=192.0.2.88" ;;
      notlocal) EXTRA="FAKE_IP=192.0.2.55" ;;
      inherit) sed -i '/^\(GOFAST_ENV\|STAGING_HOST\|STAGING_DOMAIN\)=/d' "$ROOT/secrets/restic.env"; EXTRA="GOFAST_ENV=staging STAGING_HOST=$H STAGING_DOMAIN=$D" ;;
    esac
    run_restore "$s"; EXTRA=""
    check "refused [$c]: exit non-zero, no restic, no docker" bash -c '[ "$1" != 0 ] && ! grep -qE "^(restic|docker)" "$2"' _ "$RC" "$CALLS"
  done
}

mutate() { local marker="$1" repl="$2" out="$3" line n=0
  : > "$out"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" == *"# MUT-$marker"* ]]; then printf '%s\n' "$repl" >> "$out"; n=$((n+1)); else printf '%s\n' "$line" >> "$out"; fi
  done < "$REAL"
  [ "$n" -ge 1 ]; }

echo "== restore-test.sh against the suite"
suite "$REAL"
real_fail=$fail
echo "   $pass ok, $fail failed"

twin_fail=0
echo "== twins: each broken copy of restore-test.sh must make the suite fail"
declare -a TWINS=(
  'guard|:'
  'down|  if false; then :; fi'
  'exists|if false; then'
  'diff|if false; then RESULT=FAIL; fi'
  'load|true'
  'restoreerr|:'
  'globals|:'
  'template0|:'
)
for t in "${TWINS[@]}"; do
  name=${t%%|*}; repl=${t#*|}; M="$BACKUP_DIR/.mut-$name.sh"
  if ! mutate "$name" "$repl" "$M"; then echo "  FAIL twin $name: marker MUT-$name not found in restore-test.sh"; twin_fail=$((twin_fail+1)); continue; fi
  pass=0; fail=0; VERBOSE=0; suite "$M"; VERBOSE=1; rm -f "$M"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $name fails the suite as it must ($fail checks failed)"
  else echo "  FAIL twin $name: the suite still passes on the broken copy"; twin_fail=$((twin_fail+1)); fi
done

sed_twin() { # name, sed script
  local name="$1" M="$BACKUP_DIR/.mut-$1.sh"
  sed "$2" "$REAL" > "$M"
  if cmp -s "$M" "$REAL"; then echo "  FAIL twin $name: the sed script changed nothing"; twin_fail=$((twin_fail+1)); rm -f "$M"; return; fi
  pass=0; fail=0; VERBOSE=0; suite "$M"; VERBOSE=1; rm -f "$M"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $name fails the suite as it must ($fail checks failed)"
  else echo "  FAIL twin $name: the suite still passes on the broken copy"; twin_fail=$((twin_fail+1)); fi
}
sed_twin noexit 's/ --exit-on-error//'
sed_twin nolocal 's/staging_only_guard "${STAGING_DOMAIN:-}" local/staging_only_guard "${STAGING_DOMAIN:-}"/'
LIB="$HERE/../lib/backup-common.sh"; ML="$HERE/../lib/.mut-backup-common.sh"
sed 's/^.*# MUT-inherit$/  :/' "$LIB" > "$ML"
# shellcheck disable=SC2016
sed 's#\. "\$HERE/../lib/backup-common.sh"#. "$HERE/../lib/.mut-backup-common.sh"#' "$REAL" > "$BACKUP_DIR/.mut-inherit.sh"
pass=0; fail=0; VERBOSE=0; suite "$BACKUP_DIR/.mut-inherit.sh"; VERBOSE=1; rm -f "$ML" "$BACKUP_DIR/.mut-inherit.sh"
if [ "$fail" -gt 0 ]; then echo "  ok   twin inherit fails the suite as it must ($fail checks failed)"; else echo "  FAIL twin inherit"; twin_fail=$((twin_fail+1)); fi

echo "== result: suite failures $real_fail, twins that did not fail $twin_fail"
[ "$real_fail" -eq 0 ] && [ "$twin_fail" -eq 0 ]
