#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies are meant to expand in the child shell
# Tests for infra/proof/backup/backup.sh (H1 T57, #235). Fake docker, restic and getent on PATH; no network, no real host.
# Run: bash infra/proof/test/backup.test.sh
# RV-12: the suite also runs against broken copies of backup.sh ("twins"); each one MUST make it fail.
# Fake values only (RFC 5737 address, .invalid names).
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
BACKUP_DIR=$(cd "$HERE/../backup" && pwd)
REAL="${BACKUP_SH:-$BACKUP_DIR/backup.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1
D="staging.example.invalid"; H="192.0.2.10"; SNAPID="abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
REPOVAL="sftp:fakeuser@fakebox.invalid:/repo-SECRETMARK"

check() { local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); [ "$VERBOSE" = 1 ] && echo "  ok   $name"
  else fail=$((fail+1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"; fi
  return 0; }

new_env() { # fresh server root, fake bin, empty call log
  T=$(mktemp -d "$TMP/t.XXXX"); ROOT="$T/root"; BIN="$T/bin"; CALLS="$T/calls"; LOGDIR="$T/log"; : > "$CALLS"
  mkdir -p "$ROOT/secrets" "$ROOT/repo/infra/compose" "$BIN"
  printf 'GOFAST_ENV=staging\nSTAGING_HOST=%s\nSTAGING_DOMAIN=%s\nRESTIC_REPOSITORY=%s\nRESTIC_PASSWORD_COMMAND=cat /nonexistent/pw\n' "$H" "$D" "$REPOVAL" > "$ROOT/secrets/restic.env"
  chmod 600 "$ROOT/secrets/restic.env"
  printf 'STAGING_DOMAIN=%s\n' "$D" > "$ROOT/secrets/staging.env"
  printf 'core.orders\t12\ncore.users\t3\ngestion.invoices\t7\n' > "$T/counts"
  cat > "$BIN/getent" <<'EOF2'
#!/usr/bin/env bash
printf '%s STREAM %s\n' "$FAKE_GETENT" "$2"
EOF2
  cat > "$BIN/docker" <<'EOF2'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
[ "$1" = compose ] || exit 0
args=" $* "
case "$args" in
  *" psql "*) [ -z "${FAKE_COUNTS_FAIL:-}" ] || exit 1; cat "$FAKE_COUNTS" ;;
  *" pg_dump "*) [ -z "${FAKE_DUMP_FAIL:-}" ] || exit 1; [ -n "${FAKE_DUMP_EMPTY:-}" ] || printf 'FAKEDUMP' ;;
  *" tar "*) printf 'FAKETAR' ;;
esac
exit 0
EOF2
  cat > "$BIN/restic" <<'EOF2'
#!/usr/bin/env bash
echo "restic $*" >> "$CALLS"
echo "restic-cwd-files: $(ls | tr '\n' ' ')" >> "$CALLS"
echo "restic-env: repo=${RESTIC_REPOSITORY:-} pwcmd=${RESTIC_PASSWORD_COMMAND:-}" >> "$CALLS"
[ -z "${FAKE_RESTIC_FAIL:-}" ] || { echo "Fatal: unable to open repository" >&2; exit 1; }
printf '{"message_type":"status","percent_done":1}\n{"message_type":"summary","files_new":3,"snapshot_id":"%s"}\n' "$FAKE_SNAPID"
EOF2
  chmod +x "$BIN"/*
}

run_backup() { # script; extra env via EXTRA
  local script="$1"
  # shellcheck disable=SC2086
  OUT=$(env -i PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" GOFAST_LOG_DIR="$LOGDIR" CALLS="$CALLS" FAKE_COUNTS="$T/counts" FAKE_GETENT="$H" FAKE_SNAPID="$SNAPID" ${EXTRA:-} bash "$script" 2>&1); RC=$?
}
has_call() { grep -qF -- "$1" "$CALLS"; }
no_call() { ! grep -qF -- "$1" "$CALLS"; }
lastlog() { tail -1 "$LOGDIR/backup.log" 2>/dev/null; }
no_leak() { ! printf '%s' "$OUT" | grep -qF -e "SECRETMARK" -e "$D" -e "$H" -e "nonexistent"; }
nothing_left() { [ -z "$(ls -A "$ROOT" | grep backup-tmp)" ]; }

suite() { # script
  local s="$1"
  # 1. Good run.
  new_env; run_backup "$s"
  check "ok: exit 0 and says snapshot abcdef01" bash -c '[ "$1" = 0 ] && [[ "$2" == *"snapshot abcdef01"* ]]' _ "$RC" "$OUT"
  check "ok: pg_dump -Fc through docker compose exec, as the postgres role" bash -c 'grep -q "compose .* exec -T postgres pg_dump -Fc -U postgres -d fastgo" "$1"' _ "$CALLS"
  check "ok: staging override and env file used, like deploy.sh" bash -c 'grep "pg_dump" "$1" | grep -q "compose.staging.yaml" && grep "pg_dump" "$1" | grep -q -- "--env-file .*/staging.env"' _ "$CALLS"
  check "ok: no host port, no psql -h / -p, no pg_dump -h" bash -c '! grep -E "psql .*( -h | -p )|pg_dump .*( -h | -p )|15432" "$1"' _ "$CALLS"
  check "ok: SeaweedFS data is read from the s3 container" has_call "exec -T s3 tar -C /data -cf - ."
  check "ok: one restic backup with the three files, tagged" bash -c '[ "$(grep -c "^restic backup" "$1")" = 1 ] && grep -q "restic backup --json --tag gofast-staging db.dump counts.tsv s3.tar" "$1" && grep -q "restic-cwd-files: counts.tsv db.dump s3.tar" "$1"' _ "$CALLS"
  check "ok: restic got the repository and the password COMMAND from restic.env" has_call "restic-env: repo=$REPOVAL pwcmd=cat /nonexistent/pw"
  check "ok: nothing forgotten or pruned (retention is [À FIXER])" bash -c '! grep -E "^restic (forget|prune)" "$1"' _ "$CALLS"
  check "ok: one JSON line in backup.log with status ok and the snapshot id" bash -c '[ "$(wc -l < "$1/backup.log")" = 1 ] && [[ "$2" == *"\"status\":\"ok\""* && "$2" == *"\"snapshot\":\"'"$SNAPID"'\""* && "$2" == *"\"tables\":3"* && "$2" == *"\"db_bytes\":8"* && "$2" == "{"*"}" ]]' _ "$LOGDIR" "$(lastlog)"
  check "ok: the log line is valid JSON" bash -c 'python3 -c "import json,sys; json.loads(sys.argv[1])" "$1"' _ "$(lastlog)"
  check "ok: no repository, host or password command in the output" no_leak
  check "ok: the working directory is removed" nothing_left
  check "ok: counts were taken before the dump" bash -c 'a=$(grep -n " psql " "$1" | head -1 | cut -d: -f1); b=$(grep -n " pg_dump " "$1" | head -1 | cut -d: -f1); [ "$a" -lt "$b" ]' _ "$CALLS"

  # 2. Refused before anything runs: no docker, no restic, nothing in the log.
  local case
  for case in "mode644" "mode660" "missing" "norepo" "nopwcmd" "notstaging" "otherhost" "tn" "notresolve"; do
    new_env
    case "$case" in
      mode644) chmod 644 "$ROOT/secrets/restic.env" ;;
      mode660) chmod 660 "$ROOT/secrets/restic.env" ;;
      missing) rm "$ROOT/secrets/restic.env" ;;
      norepo) sed -i '/^RESTIC_REPOSITORY=/d' "$ROOT/secrets/restic.env" ;;
      nopwcmd) sed -i '/^RESTIC_PASSWORD_COMMAND=/d' "$ROOT/secrets/restic.env" ;;
      notstaging) sed -i 's/^GOFAST_ENV=.*/GOFAST_ENV=production/' "$ROOT/secrets/restic.env" ;;
      otherhost) sed -i 's/^STAGING_HOST=.*/STAGING_HOST=192.0.2.77/' "$ROOT/secrets/restic.env" ;;
      tn) sed -i 's/^STAGING_DOMAIN=.*/STAGING_DOMAIN=shop.example.tn/' "$ROOT/secrets/restic.env" ;;
      notresolve) EXTRA="FAKE_GETENT=192.0.2.88" ;;
    esac
    run_backup "$s"; EXTRA=""
    check "refused [$case]: exit non-zero" test "$RC" != 0
    check "refused [$case]: no docker, no restic call" bash -c '[ ! -s "$1" ] || ! grep -qE "^(docker|restic)" "$1"' _ "$CALLS"
    check "refused [$case]: no backup.log line, no leftover dir" bash -c '[ ! -s "$1/backup.log" ] && [ -z "$(ls -A "$2" | grep backup-tmp)" ]' _ "$LOGDIR" "$ROOT"
    check "refused [$case]: no secret or host in the output" no_leak
  done
  new_env; EXTRA="FAKE_GETENT=192.0.2.88" run_backup "$s"; EXTRA=""
  check "wrong resolution: exit 2 from the guard" test "$RC" = 2

  # 3. Failures leave one fail line, no restic backup when the dump is bad, and no leftover files.
  local f
  for f in "FAKE_COUNTS_FAIL=1|counts|no" "FAKE_DUMP_FAIL=1|pg_dump|no" "FAKE_DUMP_EMPTY=1|pg_dump|no" "FAKE_RESTIC_FAIL=1|restic|yes"; do
    new_env; EXTRA="${f%%|*}" run_backup "$s"; EXTRA=""
    local rest step; rest=${f#*|}; step=${rest%%|*}
    check "fail [$f]: exit non-zero" test "$RC" != 0
    check "fail [$f]: log line says fail at step $step" bash -c '[[ "$1" == *"\"status\":\"fail\""* && "$1" == *"\"step\":\"'"$step"'\""* ]]' _ "$(lastlog)"
    if [ "${rest#*|}" = no ]; then check "fail [$f]: restic never called" no_call "restic backup"; fi
    check "fail [$f]: working directory removed" nothing_left
    check "fail [$f]: no secret in the output" no_leak
  done
  new_env; : > "$T/counts"; run_backup "$s"
  check "no table in core or gestion: refused, no dump, no restic" bash -c '[ "$1" != 0 ] && ! grep -q "pg_dump" "$2" && ! grep -q "^restic" "$2"' _ "$RC" "$CALLS"
  new_env; run_backup "$s"; run_backup "$s"
  check "two runs: two lines in the log" bash -c '[ "$(wc -l < "$1/backup.log")" = 2 ]' _ "$LOGDIR"
}

mutate() { local marker="$1" repl="$2" out="$3" line n=0
  : > "$out"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" == *"# MUT-$marker"* ]]; then printf '%s\n' "$repl" >> "$out"; n=$((n+1)); else printf '%s\n' "$line" >> "$out"; fi
  done < "$REAL"
  [ "$n" -ge 1 ]; }

echo "== backup.sh against the suite"
suite "$REAL"
real_fail=$fail
echo "   $pass ok, $fail failed"

twin_fail=0
echo "== twins: each broken copy of backup.sh must make the suite fail"
# The twins live next to the real script so the sourced libraries are found.
declare -a TWINS=(
  'guard|:'
  'counts|:'
  'fc|gcompose exec -T postgres pg_dump -U postgres -d "$DB" > "$WORK/db.dump"'
)
for t in "${TWINS[@]}"; do
  name=${t%%|*}; repl=${t#*|}; M="$BACKUP_DIR/.mut-$name.sh"
  if ! mutate "$name" "$repl" "$M"; then echo "  FAIL twin $name: marker MUT-$name not found in backup.sh"; twin_fail=$((twin_fail+1)); continue; fi
  pass=0; fail=0; VERBOSE=0; suite "$M"; VERBOSE=1; rm -f "$M"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $name fails the suite as it must ($fail checks failed)"
  else echo "  FAIL twin $name: the suite still passes on the broken copy"; twin_fail=$((twin_fail+1)); fi
done
# Twin of the shared library: the mode check removed.
LIB="$HERE/../lib/backup-common.sh"; ML="$HERE/../lib/.mut-backup-common.sh"
sed 's/^.*# MUT-mode$/  :/' "$LIB" > "$ML"
# shellcheck disable=SC2016
sed 's#\. "\$HERE/../lib/backup-common.sh"#. "$HERE/../lib/.mut-backup-common.sh"#' "$REAL" > "$BACKUP_DIR/.mut-mode.sh"
pass=0; fail=0; VERBOSE=0; suite "$BACKUP_DIR/.mut-mode.sh"; VERBOSE=1; rm -f "$ML" "$BACKUP_DIR/.mut-mode.sh"
if [ "$fail" -gt 0 ]; then echo "  ok   twin mode fails the suite as it must ($fail checks failed)"; else echo "  FAIL twin mode"; twin_fail=$((twin_fail+1)); fi

echo "== result: suite failures $real_fail, twins that did not fail $twin_fail"
[ "$real_fail" -eq 0 ] && [ "$twin_fail" -eq 0 ]
