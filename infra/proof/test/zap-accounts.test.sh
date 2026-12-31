#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies and fake scripts are meant to expand in the child shell
# Tests for infra/proof/zap/accounts.sh (#235). Fake docker, getent and ip on PATH: no daemon, no database, no network. The fake
# psql and redis-cli record what they are given. Run: bash infra/proof/test/zap-accounts.test.sh
# RV-12: the suite also runs against broken copies ("twins"); each one MUST make it fail. Fake values only.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
PROOF=$(cd "$HERE/.." && pwd)
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0

check() { local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); echo "  ok   $name"
  else fail=$((fail+1)); echo "  FAIL $name"; fi
  return 0; }

T="$TMP/repo"; Z="$T/infra/proof/zap"; R="$TMP/root"
mkdir -p "$Z" "$T/infra/proof/lib" "$T/infra/compose/smoke" "$R/secrets" "$R/repo"
cp "$PROOF"/zap/targets.sh "$PROOF"/zap/accounts.sh "$Z/"
cp "$PROOF"/lib/staging-only.sh "$PROOF"/lib/backup-common.sh "$T/infra/proof/lib/"
[ -z "${TWIN_FILE:-}" ] || sed -i "$TWIN_SED" "$Z/$TWIN_FILE"
printf 'SITE_URL=https://localhost:18443\nCOMPOSE_PROFILES=setup\n' > "$T/infra/compose/smoke/smoke.env"

H=100.64.0.10
PW_FAKE='fake-pw-"q"\x-98765'
printf 'RESTIC_REPOSITORY=fake\nRESTIC_PASSWORD_COMMAND=true\nGOFAST_ENV=staging\nSTAGING_HOST=%s\nSTAGING_DOMAIN=staging.gofast.test\n' "$H" > "$R/secrets/restic.env"
chmod 600 "$R/secrets/restic.env"
printf '%s\n' "$PW_FAKE" > "$R/secrets/staging-basic-password"
echo 'STAGING_USER=proof' > "$R/secrets/staging.env"

BIN="$TMP/bin"; mkdir -p "$BIN"
cat > "$BIN/getent" <<'EOF2'
#!/usr/bin/env bash
echo "$FAKE_GETENT STREAM $2"
EOF2
# FAKE_HYPHENS=1: the first four draws of random bytes read `----...` in base64url, a token the firewall would take for SQL (#697).
cat > "$BIN/head" <<'EOF2'
#!/usr/bin/env bash
if [ "${FAKE_HYPHENS:-}" = 1 ] && [ "$*" = "-c 32 /dev/urandom" ]; then
  echo x >> "$STATE/draws"
  if [ "$(wc -l < "$STATE/draws")" -le 4 ]; then for _ in 1 2 3 4 5 6 7 8 9 10; do printf '\xfb\xef\xbe'; done; printf 'ab'; exit 0; fi
fi
PATH=${PATH#*:} exec head "$@"
EOF2
cat > "$BIN/ip" <<'EOF2'
#!/usr/bin/env bash
echo "2: eth0    inet ${FAKE_IP}/32 scope global eth0"
EOF2
cat > "$BIN/docker" <<'EOF2'
#!/usr/bin/env bash
echo "docker $*" >> "$STATE/calls"; env >> "$STATE/env"
case " $* " in
  *" ps "*) printf '%s\n' ${FAKE_SERVICES:-caddy api} ;;
  *" exec -T api sh "*) printf 'development\n\n' ;;
  *" exec -T api printenv NODE_ENV "*) echo "${FAKE_NODE_ENV:-development}" ;;
  *" exec -T postgres "*)
    sql=$(cat); printf '%s\n' "$sql" >> "$STATE/sql"
    [ "${FAKE_PSQL:-}" != down ] || exit 2
    case "$sql" in
      *"insert into core.accounts"*)
        # a row on a reserved id that is not ours: the database refuses only if the statement asks it to
        if [ "${FAKE_PSQL:-}" = wrongrow ] && [[ "$sql" == *"not a ZAP account"* ]]; then echo "ERROR: zap: not ours" >&2; exit 3; fi
        if [ "${FAKE_PSQL:-}" = again ] && [[ "$sql" == *"where id = '5a0c0000-0000-4000-8000-000000000301') then raise exception"* ]]; then echo "ERROR: zap: open" >&2; exit 3; fi
        echo "device 11111111-2222-4333-8444-555555555555"
        for r in individual merchant driver agent operations logistics customer_service accountant management admin cashier hr; do echo "$r 0.000000"; done ;;
      *) [ -n "${FAKE_NOT_OPEN:-}" ] || echo open
        [ -z "${FAKE_QUEUED:-}" ] || printf '%b\n' "$FAKE_QUEUED" ;;
    esac ;;
  *" exec -T redis redis-cli "*)
    while IFS= read -r line; do
      printf '%s\n' "$line" >> "$STATE/redis"
      case "$line" in
        SMEMBERS*) echo "sess:$(printf 'x%.0s' {1..43})"; echo "not-a-key; FLUSHALL" ;;
        SET\ *) if [ "${FAKE_REDIS:-}" = err ]; then echo "ERR max number of clients reached"; else echo OK; fi ;;
        *) echo 1 ;;
      esac
    done ;;
  *) exit 9 ;;
esac
EOF2
chmod +x "$BIN"/*

# run <case> [VAR=value ...] -- <accounts.sh args>: stdout is a file (a pipe in real use); sets RC and STATE
run() {
  local envs=()
  STATE="$TMP/run/$1"; shift; rm -rf "$STATE"; mkdir -p "$STATE/tmp"; : > "$STATE/calls"; : > "$STATE/env"; : > "$STATE/sql"; : > "$STATE/redis"
  while [ "$1" != -- ]; do envs+=("$1"); shift; done; shift
  env -i PATH="$BIN:$PATH" HOME="$TMP" STATE="$STATE" TMPDIR="$STATE/tmp" GOFAST_ROOT="$R" FAKE_GETENT="$H" FAKE_IP="$H" ${envs[@]+"${envs[@]}"} \
    bash "$Z/accounts.sh" "$@" > "$STATE/stdout" 2> "$STATE/stderr"; RC=$?
}
nothing_written() { [ ! -s "$STATE/sql" ] && [ ! -s "$STATE/redis" ]; }
sha_hex() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
session_key() { printf 'sess:%s' "$(printf '%s' "$1" | openssl dgst -sha256 -binary | base64 | tr '+/' '-_' | tr -d '=\n')"; }
acc() { printf '5a0c0000-0000-4000-8000-%012d' $((200 + $1)); }

suite() {
  local r id key n=0
  # --- on, local
  run a -- on local
  check "on: exit 0, 12 cookies and the partner key, nothing else" bash -c '[ "$1" = 0 ] && [ "$(wc -l < "$2")" = 13 ] && [ "$(grep -cP "^[a-z_]+\tcookie\tsession=[A-Za-z0-9_-]{43}$" "$2")" = 12 ] && grep -qP "^partner\tbearer\tfg_test_[0-9a-f]{64}$" "$2"' _ "$RC" "$STATE/stdout"
  key=$(awk -F'\t' '$2 == "bearer" { print $3 }' "$STATE/stdout")
  check "on: the key is stored as the api does it (sha-256 hex, last 4, mode test)" grep -qF "'ZAP scan', 'test', '$(sha_hex "$key")', '${key: -4}', now())" "$STATE/sql"
  for r in individual merchant driver agent operations logistics customer_service accountant management admin cashier hr; do
    n=$((n + 1)); id=$(awk -F'\t' -v r="$r" '$1 == r { sub(/^[^=]*=/, "", $3); print $3 }' "$STATE/stdout")
    check "on: $r: account row, no password" grep -q "('$(acc $n)', '[a-z]*', '$r', 'ZAP $r'," "$STATE/sql"
    check "on: $r: redis holds the hash of the id, 4 h, and its index" bash -c 'grep -q "^SET $2 .{\"accountId\":\"$3\",\"createdAt\":[0-9]\{13\},.*\"validFrom\":\"0.000000\".*}. PX 14400000$" "$1" && grep -qx "SADD sess-by:$3 $2" "$1" && grep -qx "PEXPIRE sess-by:$3 14400000" "$1"' _ "$STATE/redis" "$(session_key "$id")" "$(acc $n)"
    check "on: $r: the session id is in no argument, env, SQL, redis command or stderr" bash -c '[ -n "$2" ] && ! grep -aqF -- "$2" "$1/calls" "$1/env" "$1/sql" "$1/redis" "$1/stderr"' _ "$STATE" "$id"
  done
  check "on: the key is in no argument, env, SQL, redis command or stderr, and nothing is left in the temp dir" bash -c '! grep -aqF -- "$2" "$1/calls" "$1/env" "$1/sql" "$1/redis" "$1/stderr" && [ -z "$(ls -A "$1/tmp")" ]' _ "$STATE" "$key"
  check "on: the statements go on stdin of psql as postgres" grep -qE "exec -T postgres psql -U postgres -d fastgo -v ON_ERROR_STOP=1 -AtqX$" "$STATE/calls"
  check "on: local compose with smoke.env, project gofast" bash -c '! grep "^docker" "$1" | grep -v "compose -p gofast .*--env-file .*/smoke/smoke.env " | grep -q .' _ "$STATE/calls"
  check "on: staff e-mails, +216200009NN phones, no password column" bash -c 'grep -q "zap.admin@fastgo.example" "$1" && grep -q "+21620000901" "$1" && grep -q "+21620000903" "$1" && ! grep -q "insert into core.accounts.*password" "$1"' _ "$STATE/sql"
  check "on: no session is ever lengthened (fixed), customers included, the driver is bound to the new device as a cookie" bash -c 'grep -q "$2\",.*\"fixed\":true" "$1" && ! grep -q "\"fixed\":false" "$1" && grep -q "$3\",.*\"fixed\":true,.*\"deviceId\":\"11111111-2222-4333-8444-555555555555\",\"bearer\":false}" "$1" && grep -q "$4\",.*\"fixed\":true,\"validFrom\":\"0.000000\"}" "$1"' _ "$STATE/redis" "$(acc 1)" "$(acc 3)" "$(acc 10)"
  check "on: the device has a 43-character hash and a pin no PIN matches, the old one is removed" bash -c 'grep -qE "values \(.$2., .[A-Za-z0-9_-]{43}., .!zap-no-pin., now\(\)\)" "$1" && grep -q "set removed_at = greatest(now(), enrolled_at) where driver_id = .$2." "$1"' _ "$STATE/sql" "$(acc 3)"
  run a FAKE_HYPHENS=1 -- on local
  check "on: a session never holds two hyphens in a row, another one is drawn" bash -c '[ "$1" = 0 ] && [ "$(wc -l < "$2/draws")" -gt 4 ] && [ "$(grep -cP "\tcookie\tsession=[A-Za-z0-9_-]{43}$" "$2/stdout")" = 12 ] && ! grep -q "session=.*--" "$2/stdout"' _ "$RC" "$STATE"
  run a FAKE_NODE_ENV=production -- on local
  check "on: a production-mode api gets the __Host- cookie name" grep -qP "^admin\tcookie\t__Host-session=" "$STATE/stdout"
  run a FAKE_PSQL=wrongrow -- on local
  check "on: a foreign row on a reserved id: exit 1, no session, no line" bash -c '[ "$1" = 1 ] && [ ! -s "$2/redis" ] && [ ! -s "$2/stdout" ]' _ "$RC" "$STATE"
  run a FAKE_PSQL=again -- on local
  check "on: the last scan is still open: exit 1, no session, no line" bash -c '[ "$1" = 1 ] && [ ! -s "$2/redis" ] && [ ! -s "$2/stdout" ]' _ "$RC" "$STATE"
  check "on: never removes the key of an open scan" bash -c '! grep -q "delete from core.api_keys" "$1"' _ "$STATE/sql"
  run a FAKE_REDIS=err -- on local
  check "on: redis refuses: exit 1, no line" bash -c '[ "$1" = 1 ] && [ ! -s "$2/stdout" ]' _ "$RC" "$STATE"

  # --- on, staging (on the server)
  run s -- on staging
  check "staging on: exit 0, with the site's basic line" bash -c '[ "$1" = 0 ] && grep -qxF "$(printf "site\tbasic\tproof:%s" "$3")" "$2"' _ "$RC" "$STATE/stdout" "$PW_FAKE"
  check "staging on: the password is in no argument, env, SQL, redis command or stderr" bash -c '! grep -aqF -e fake-pw "$1/calls" "$1/env" "$1/sql" "$1/redis" "$1/stderr"' _ "$STATE"
  check "staging on: the staging compose files" bash -c '! grep "^docker" "$1" | grep -v "compose.staging.yaml --env-file .*/secrets/staging.env " | grep -q .' _ "$STATE/calls"

  # --- refusals: nothing written
  run r -- on; check "usage: exit 64" bash -c '[ "$1" = 64 ] && [ ! -s "$2" ]' _ "$RC" "$STATE/calls"
  run r -- on production; check "another target: exit 64" test "$RC" = 64
  run r GOFAST_ENV=staging -- on local; check "local with GOFAST_ENV: exit 2" test "$RC" = 2; check "local with GOFAST_ENV: nothing written" nothing_written
  run r "FAKE_SERVICES=caddy api worker" -- on local; check "local with a worker: exit 2, nothing written" bash -c '[ "$1" = 2 ] && [ ! -s "$2/sql" ]' _ "$RC" "$STATE"
  run r FAKE_GETENT=100.64.0.99 -- on staging; check "staging resolving elsewhere: exit 2" test "$RC" = 2; check "staging resolving elsewhere: nothing written" nothing_written
  run r FAKE_IP=100.64.0.99 -- on staging; check "not on the staging host: exit 2" test "$RC" = 2; check "not on the staging host: nothing written" nothing_written
  run r FAKE_GETENT=100.64.0.99 -- off staging; check "off elsewhere: exit 2, nothing written" bash -c '[ "$1" = 2 ] && [ ! -s "$2/sql" ] && [ ! -s "$2/redis" ]' _ "$RC" "$STATE"
  mv "$R/secrets/staging-basic-password" "$TMP/pw"
  run r -- on staging; check "no basic password file: nothing written" nothing_written; check "no basic password file: fails" test "$RC" != 0
  mv "$TMP/pw" "$R/secrets/staging-basic-password"
  if command -v script > /dev/null 2>&1; then
    STATE="$TMP/run/t"; mkdir -p "$STATE"; : > "$STATE/calls"
    env -i PATH="$BIN:$PATH" STATE="$STATE" script -qec "bash '$Z/accounts.sh' on local" /dev/null > "$STATE/out" 2>&1; RC=$?
    check "on a terminal: exit 2, docker never called" bash -c '[ "$1" = 2 ] && [ ! -s "$2/calls" ] && grep -q "stdout is a terminal" "$2/out"' _ "$RC" "$STATE"
  else
    echo "  skip on a terminal: no 'script' command"
  fi

  # --- off
  run o -- off local
  check "off: exit 0, silent" bash -c '[ "$1" = 0 ] && [ ! -s "$2" ]' _ "$RC" "$STATE/stdout"
  check "off: the 12 sessions' indexes and keys are deleted, nothing else from the reply" bash -c '[ "$(grep -c "^DEL sess-by:5a0c0000-" "$1")" = 12 ] && [ "$(grep -c "^DEL sess:x\{43\}$" "$1")" = 12 ] && ! grep -q FLUSHALL "$1"' _ "$STATE/redis"
  check "off: closes the accounts, erases the customers, removes device and key" bash -c 'grep -q "set status = .closed." "$1" && grep -q "full_name = case when a.kind = .staff. then a.full_name end" "$1" && grep -q "update core.driver_devices set removed_at" "$1" && grep -q "delete from core.api_keys where id" "$1"' _ "$STATE/sql"
  check "off: counts before closing, since the key was made, without the live topic" bash -c '[ "$(grep -n "from core.outbox" "$1" | cut -d: -f1)" -lt "$(grep -n "update core.accounts" "$1" | cut -d: -f1)" ] && grep -q "o.created_at >= k.created_at and o.topic <> .live." "$1"' _ "$STATE/sql"
  run o 'FAKE_QUEUED=sms.code\t2' -- off local
  check "off: a queued message: counted on stdout, exit 1" bash -c '[ "$1" = 1 ] && grep -qxP "sms.code\t2" "$2/stdout" && grep -q "a message was queued during the scan" "$2/stderr"' _ "$RC" "$STATE"
  run o FAKE_NOT_OPEN=1 -- off local
  check "off: no scan was open: exit 1, says that nothing was checked" bash -c '[ "$1" = 1 ] && grep -q "nothing could be checked" "$2/stderr"' _ "$RC" "$STATE"
  run o FAKE_PSQL=down -- off local
  check "off: database down: exit 1, the sessions are removed all the same" bash -c '[ "$1" = 1 ] && grep -q "^DEL sess-by:" "$2/redis"' _ "$RC" "$STATE"
}

if [ "${1:-}" = --no-twins ]; then
  suite
else
  echo "== accounts.sh"
  suite
  echo "== twins (each broken copy must fail the suite)"
  twin() { # name file sed
    (
      f="$PROOF/zap/$2"
      if cmp -s "$f" <(sed "$3" "$f"); then echo "  FAIL twin $1: the sed program changed nothing"
      else
        n=$(TWIN_FILE=$2 TWIN_SED=$3 bash "$0" --no-twins 2>&1 | grep -c '^  FAIL')
        if [ "$n" -gt 0 ]; then echo "  ok   twin $1 fails the suite ($n checks)"; else echo "  FAIL twin $1 passed the suite"; fi
      fi
    ) > "$TMP/twin-$1" &
    while [ "$(jobs -rp | wc -l)" -ge 4 ]; do wait -n; done
  }
  twin no-tty-check accounts.sh '/MUT-tty/d'
  twin no-local-check accounts.sh '/MUT-localcheck/d'
  twin two-hyphens accounts.sh 's/\[\[ .* || break # MUT-hyphens/break/'
  twin no-guard accounts.sh '/MUT-guard/d'
  twin no-row-check accounts.sh 's/then raise exception .*; -- MUT-row/then null;/'
  twin on-twice accounts.sh '/MUT-again/d'
  twin off-without-on accounts.sh 's/exit 1 # MUT-open/exit 0/'
  twin redis-errors-ignored accounts.sh '/MUT-redis/d'
  twin sessions-kept accounts.sh 's/} | redis > \/dev\/null # MUT-sessions/} > \/dev\/null/'
  twin queued-ignored accounts.sh 's/exit 1 # MUT-queued/exit 0/'
  twin key-in-argv accounts.sh 's/^redis() { compose exec -T redis redis-cli; }/redis() { compose exec -T -e "K=${KEY:-}" redis redis-cli; }/'
  twin raw-id-in-redis accounts.sh 's/k=\$(session_key "\${SESSION\[\$r\]}")/k=sess:${SESSION[$r]}/'
  wait
  for f in "$TMP"/twin-*; do
    cat "$f"
    if grep -q '^  ok' "$f"; then pass=$((pass + 1)); else fail=$((fail + 1)); fi
  done
fi
echo "zap-accounts.test.sh: $pass passed, $fail failed"
[ "$fail" = 0 ]
