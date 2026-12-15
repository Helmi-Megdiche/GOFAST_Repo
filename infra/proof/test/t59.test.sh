#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies and fake scripts are meant to expand in the child shell
# Tests for infra/proof/t59/t59.sh (H1 T59, #235). Fake docker, curl, getent and ip on PATH; no network, no real host, no docker daemon.
# Run: bash infra/proof/test/t59.test.sh
# RV-12: the suite also runs against broken copies of t59.sh ("twins"); each one MUST make it fail.
# Fake values only (RFC 5737 address, .invalid names, a fake password).
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
T59_DIR=$(cd "$HERE/../t59" && pwd)
REAL="${T59_SH:-$T59_DIR/t59.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1
D="staging.example.invalid"; H="192.0.2.10"; BASICPW='fake-basic-"pw"\x-4242'

check() { local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); [ "$VERBOSE" = 1 ] && echo "  ok   $name"
  else fail=$((fail+1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"; fi
  return 0; }

# The fake stack. State lives in files under $ST: api, worker (replica counts), redis (up|stopped), orders.ids (one id per
# order), keys/<key> (the order id an Idempotency-Key got), outbox (id TAB phone TAB code TAB attempts TAB processed),
# log.<container id> (what that container logged). FAKE_* variables pick a broken behaviour.
make_bin() {
  BIN="$TMP/bin"; mkdir -p "$BIN"
  cat > "$BIN/getent" <<'EOF2'
#!/usr/bin/env bash
printf '%s STREAM %s\n' "$FAKE_GETENT" "$2"
EOF2
  cat > "$BIN/ip" <<'EOF2'
#!/usr/bin/env bash
printf '1: lo    inet 127.0.0.1/8 scope host lo\n'
for a in $FAKE_IP; do printf '2: eth0    inet %s/24 brd 192.0.2.255 scope global eth0\n' "$a"; done
EOF2
  cat > "$BIN/docker" <<'EOF2'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
if [ "$1" = logs ]; then cat "$ST/log.${*: -1}" 2> /dev/null; exit 0; fi
[ "$1" = compose ] || exit 0
args=" $* "
case "$args" in
  *" up "*)
    case "$args" in *"--scale api=1 "*)
      [ -z "${FAKE_SLOW_RESTORE:-}" ] || { : > "$ST/restoring"; sleep 2; }
      if [ "${FAKE_UP_FAIL:-}" = restore ]; then echo "restore failed" >&2; exit 1; fi ;; esac
    case "$args" in *" redis "*)
      if [ "${FAKE_UP_FAIL:-}" = always ] || { [ "${FAKE_UP_FAIL:-}" = once ] && [ ! -f "$ST/up_failed_once" ]; }; then
        : > "$ST/up_failed_once"; echo "up failed" >&2; exit 1; fi ;; esac
    for a in "$@"; do case "$a" in api=*) echo "${a#api=}" > "$ST/api" ;; worker=*) echo "${a#worker=}" > "$ST/worker" ;; esac; done
    case "$args" in *" redis "*) [ "$(cat "$ST/redis")" != stopped ] || : > "$ST/redis_restarted"; echo up > "$ST/redis" ;; esac ;;
  *" stop redis"*) echo stopped > "$ST/redis" ;;
  *" ps -q api"*)
    n=$(cat "$ST/api"); [ -z "${FAKE_ONE_CONTAINER:-}" ] || n=1
    for ((i = 1; i <= n; i++)); do echo "api-$i"; done ;;
  *" ps -q worker"*)
    n=$(cat "$ST/worker"); for ((i = 1; i <= n; i++)); do echo "worker-$i"; done ;;
  *" psql "*)
    sqlq="${*: -1}"
    case "$sqlq" in
      *"count(*) from core.orders where id in"*)
        n=0; for id in $(printf '%s' "$sqlq" | grep -o "'[^']*'" | tr -d "'"); do n=$((n + $(grep -c "^$id$" "$ST/orders.ids"))); done; echo "$n" ;;
      *"count(*) from core.orders o join"*) wc -l < "$ST/orders.ids" | tr -d ' ' ;;
      *"payload->>'code'"*) [ -s "$ST/outbox" ] && tail -1 "$ST/outbox" | cut -f3 ;;
      *"select id from core.outbox where topic = 'sms.code'"*) cut -f1 "$ST/outbox" ;;
      *"from core.outbox o where o.id in"*)
        for id in $(printf '%s' "$sqlq" | grep -o "'[^']*'" | tr -d "'"); do
          awk -F'\t' -v id="$id" '$1 == id { print $4 "|" ($5 == 1 ? "t" : "f") }' "$ST/outbox"
        done ;;
    esac ;;
esac
exit 0
EOF2
  cat > "$BIN/curl" <<'EOF2'
#!/usr/bin/env bash
# fake curl: logs argv, keeps the -K config (stdin), answers like the API through Caddy
echo "curl $*" >> "$CALLS"
out=""; method=GET; url=""; key=""; data=""; prev=""
for a in "$@"; do
  case "$prev" in -o) out="$a" ;; -X) method="$a" ;; --data-binary) data="${a#@}" ;; esac
  case "$a" in https://*) url="$a" ;; Idempotency-Key:*) key="${a#Idempotency-Key: }" ;; esac
  prev="$a"
done
cat >> "$CFGLOG"
path="/${url#https://*/}"; path="/${url#https://*:443/}"
body=""; code=200
answer() { code="$1"; body="${2:-}"; }
redis=$(cat "$ST/redis")
newid() { printf '%08x-0000-4000-8000-%012x' "$RANDOM$RANDOM" "$((RANDOM * RANDOM))"; }
case "$method $path" in
  "GET /v1/me")
    if [ "$redis" = stopped ]; then answer "${FAKE_REDIS_STATUS:-503}"
    elif [ -f "$ST/session" ] && { [ ! -f "$ST/redis_restarted" ] || [ -z "${FAKE_SESSIONS_LOST:-}" ]; }; then answer 200 '{"name":"Client T59"}'
    else answer 401; fi
    # which container saw it
    n=$(cat "$ST/api"); c=$(( ($(cat "$ST/rr" 2> /dev/null || echo 0) % n) + 1 )); echo $(( $(cat "$ST/rr" 2> /dev/null || echo 0) + 1 )) > "$ST/rr"
    [ -z "${FAKE_ONE_ANSWERS:-}" ] || c=1
    if [ -n "${FAKE_DECOY:-}" ] && [ "$c" = 2 ]; then
      echo '{"event":"http_request","method":"GET","route":"/v1/me/orders","status":401,"ms":1}' >> "$ST/log.api-$c"
      echo '{"event":"http_request","method":"GET","route":"/v1/me","status":200,"ms":1}' >> "$ST/log.api-$c"
    else echo "{\"event\":\"http_request\",\"method\":\"GET\",\"route\":\"/v1/me\",\"status\":$code,\"ms\":1}" >> "$ST/log.api-$c"; fi ;;
  "POST /v1/sessions")
    if [ -f "$ST/account" ] && [ "$redis" = up ]; then : > "$ST/session"; rm -f "$ST/redis_restarted"; answer 201 '{}'; else answer 401; fi ;;
  "POST /v1/phone-checks") answer 202 '{}'
    ph=$(grep -o '"phone":"[^"]*"' "$data" | cut -d'"' -f4)
    rid="row-$RANDOM$RANDOM"; w=$(cat "$ST/worker")
    if [ "$w" -gt 0 ] && [ -z "${FAKE_WORKER_NEVER:-}" ]; then
      printf '%s\t%s\t424242\t%s\t1\n' "$rid" "$ph" "${FAKE_ATTEMPTS:-1}" >> "$ST/outbox"
      for ((k = 0; k < ${FAKE_SMS_SENDS:-1}; k++)); do echo "FakeSms sms to +216 20 ••• 058" >> "$ST/log.worker-$(( k % w + 1 ))"; done
    else printf '%s\t%s\t424242\t0\t0\n' "$rid" "$ph" >> "$ST/outbox"; fi ;;
  "POST /v1/phone-checks/verify") answer 200 '{"phone_check_id":"11111111-1111-4111-8111-111111111111"}' ;;
  "POST /v1/accounts") : > "$ST/account"; : > "$ST/session"; answer 201 '{}' ;;
  "POST /v1/quotes") answer 201 "{\"id\":\"$(newid)\",\"total_millimes\":48500}" ;;
  "POST /v1/orders")
    if [ "$redis" = stopped ] && [ -z "${FAKE_REDIS_ORDERS_OK:-}" ]; then
      answer "${FAKE_REDIS_STATUS:-503}"
      [ -z "${FAKE_GHOST_ORDER:-}" ] || echo "$(newid)" >> "$ST/orders.ids"
    elif [ ! -f "$ST/session" ]; then answer 401
    elif [ -f "$ST/keys/$key" ] && [ -z "${FAKE_REPLAY_DUP:-}" ]; then answer 201 "{\"id\":\"$(cat "$ST/keys/$key")\"}"
    else
      id=$(newid); mkdir -p "$ST/keys"; echo "$id" > "$ST/keys/$key"
      if [ "${FAKE_LOST_ORDER:-}" = 1 ] && [ "$redis" = stopped ]; then :; else echo "$id" >> "$ST/orders.ids"; fi
      [ -z "${FAKE_DELTA_SKEW:-}" ] || echo "$(newid)" >> "$ST/orders.ids"
      answer 201 "{\"id\":\"$id\",\"status\":\"received\"}"
    fi ;;
  "GET /v1/orders"*)
    [ -f "$ST/session" ] && [ "$redis" = up ] && answer 200 "{\"items\":[$(sed 's/.*/{"id":"&"}/' "$ST/orders.ids" | tr '\n' ',' | sed 's/,$//')]}" || answer 401 ;;
  *) answer 404 ;;
esac
[ -z "$out" ] || printf '%s' "$body" > "$out"
printf '%s' "$code"
EOF2
  chmod +x "$BIN"/*
}

new_env() { # fresh server root, empty stack state, empty call log
  T=$(mktemp -d "$TMP/t.XXXX"); ROOT="$T/root"; ST="$T/st"; CALLS="$T/calls"; CFGLOG="$T/cfg"; : > "$CALLS"; : > "$CFGLOG"
  mkdir -p "$ROOT/secrets" "$ROOT/repo/infra/compose" "$ST/keys"
  printf 'GOFAST_ENV=staging\nSTAGING_HOST=%s\nSTAGING_DOMAIN=%s\nRESTIC_REPOSITORY=sftp:fake@fakebox.invalid:/r\nRESTIC_PASSWORD_COMMAND=cat /nonexistent/pw\n' "$H" "$D" > "$ROOT/secrets/restic.env"
  chmod 600 "$ROOT/secrets/restic.env"
  printf '%s\n' "$BASICPW" > "$ROOT/secrets/staging-basic-password"
  printf 'STAGING_DOMAIN=%s\n' "$D" > "$ROOT/secrets/staging.env"
  echo 1 > "$ST/api"; echo 1 > "$ST/worker"; echo up > "$ST/redis"; : > "$ST/orders.ids"; : > "$ST/outbox"
  [ -z "${PRE_ACCOUNT:-1}" ] || { : > "$ST/account"; }
}

run() { # script [args...]; extra env in EXTRA (words). Sets OUT (stdout), ERR, RC
  local script="$1"; shift
  # shellcheck disable=SC2086
  env -i PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" CALLS="$CALLS" CFGLOG="$CFGLOG" ST="$ST" FAKE_GETENT="$H" FAKE_IP="$H" \
    T59_STOP_SECONDS=6 T59_INTERVAL=0 T59_WAIT=1 ${EXTRA:-} bash "$script" "${@:-}" > "$T/out" 2> "$T/err"
  RC=$?; OUT=$(cat "$T/out"); ERR=$(cat "$T/err")
}
FLAG=--fake-data-only-confirmed
cell() { # phase check column(1-based) -> the cell of that row
  printf '%s\n' "$OUT" | awk -F'\t' -v p="$1" -v c="$2" -v n="$3" '$1 == p && $2 == c { print $n; exit }'; }
verdict() { cell "$1" "$2" 5; }
got() { cell "$1" "$2" 4; }
has_call() { grep -qF -- "$1" "$CALLS"; }
no_call() { ! grep -qF -- "$1" "$CALLS"; }
orders_in_db() { wc -l < "$ST/orders.ids" | tr -d ' '; }

suite() { # script
  local s="$1"
  make_bin
  # 1. Good run: phases copies and replay.
  new_env; run "$s" $FLAG
  check "ok: no FAIL row, exit 3 only because the live screens are a SKIP" bash -c '[ "$1" = 3 ] && ! printf "%s\n" "$2" | grep -q "	FAIL$"' _ "$RC" "$OUT"
  check "ok: header, then every row has 5 tab-separated cells" bash -c 'printf "%s\n" "$1" | head -1 | grep -qx "phase	check	expected	got	result" && ! printf "%s\n" "$1" | awk -F"\t" "NF != 5 { bad = 1 } END { exit !bad }"' _ "$OUT"
  check "ok: two api containers, 40 answers, both containers saw requests" bash -c '[ "$1" = PASS ] && [ "$2" = 2 ]' _ "$(verdict copies api-containers)" "$(got copies api-containers)"
  check "ok: the 40 requests reached both containers" bash -c '[ "$1" = PASS ] && [ "$2" = 2 ] && [ "$3" = PASS ]' _ "$(verdict copies containers-that-answered)" "$(got copies containers-that-answered)" "$(verdict copies requests-logged-by-both)"
  check "ok: compose scales api to 2 with --no-build --no-recreate, in the project gofast with the staging override" bash -c 'grep "^docker compose" "$1" | grep -q -- "-p gofast .*compose.staging.yaml .*up -d --no-build --no-recreate --wait --scale api=2 --scale worker=1 api worker"' _ "$CALLS"
  check "ok: replay: 20 answers 201, one order id per key, count delta 10" bash -c '[ "$1" = PASS ] && [ "$2" = PASS ] && [ "$3" = PASS ] && [ "$4" = 10 ]' _ "$(verdict replay answers-201)" "$(verdict replay same-order-id-per-key)" "$(verdict replay orders-delta)" "$(got replay orders-delta)"
  check "ok: the DB really holds 10 orders for the customer" test "$(orders_in_db)" = 10
  check "ok: the list read after the phase holds the last order" test "$(verdict replay list-after-phase)" = PASS
  check "ok: worker: two worker containers, one new code row, closed after one attempt, one message in the sender log" bash -c '[ "$1" = PASS ] && [ "$2" = 2 ] && [ "$3" = PASS ] && [ "$4" = PASS ] && [ "$5" = PASS ] && [ "$6" = 1 ]' _ "$(verdict worker worker-containers)" "$(got worker worker-containers)" "$(verdict worker new-outbox-rows)" "$(verdict worker closed-after-one-attempt)" "$(verdict worker sender-messages)" "$(got worker sender-messages)"
  check "ok: worker: scaled to worker=2 with --no-recreate" has_call "--scale api=2 --scale worker=2 api worker"
  check "ok: redis: only 2xx, 401 or 503 during the stop, every 2xx order once in the DB, none without a 2xx, session read after" bash -c '[ "$1" = PASS ] && [ "$2" = PASS ] && [ "$3" = PASS ] && [ "$4" = PASS ] && [ "$5" = PASS ] && [ "$6" = PASS ]' _ "$(verdict redis order-answers)" "$(verdict redis me-answers)" "$(verdict redis orders-2xx-in-db)" "$(verdict redis orders-without-2xx-answer)" "$(verdict redis me-after-restart)" "$(verdict redis list-after-phase)"
  check "ok: redis was stopped, then started again and waited for, in the project gofast" bash -c 'grep -q "compose .* stop redis" "$1" && grep "^docker compose" "$1" | grep -q "up -d --no-build --no-recreate --wait redis"' _ "$CALLS"
  check "ok: during the stop the 503s were counted (6 order calls, 6 /v1/me calls)" bash -c '[ "$1" = "503x6" ] && [ "$2" = "503x6" ]' _ "$(got redis order-answers)" "$(got redis me-answers)"
  check "ok: the live screens row is a SKIP, never a pass" bash -c '[[ "$1" == SKIP* ]]' _ "$(verdict live screens-update-live)"
  check "ok: the count is the customer by phone, never a global count" bash -c 'grep -q "a.phone_e164 = .+21620000059." "$1" && ! grep -q "select count(\*) from core.orders\"" "$1"' _ "$CALLS"
  check "ok: the database is only read: psql runs in a read-only session, as the postgres role, no host port" bash -c '! grep -E " psql " "$1" | grep -qv "default_transaction_read_only = on" && grep -E " psql " "$1" | grep -q -- "-U postgres" && ! grep -E "psql .*( -h | -p )" "$1"' _ "$CALLS"
  check "ok: the basic-auth password reaches curl through -K - only (not in argv, not in the output)" bash -c '! grep -qF -e "fake-basic" "$1" && grep "^curl" "$1" | grep -q -- "-K -" && ! printf "%s" "$2" | grep -qF "fake-basic" && grep -q "user = \"gofast:fake-basic-\\\\\"pw\\\\\"" "$3"' _ "$CALLS" "$OUT$ERR" "$CFGLOG"
  check "ok: the sign-up password never appears in argv" bash -c '! grep "^curl" "$1" | grep -q "t59-fake-password"' _ "$CALLS"
  check "ok: the trap put the stack back (api=1 worker=1 redis up), and said so" bash -c '[ "$(cat "$1/api")" = 1 ] && [ "$(cat "$1/worker")" = 1 ] && [ "$(cat "$1/redis")" = up ] && [[ "$2" == *"putting the stack back"* ]]' _ "$ST" "$ERR"
  check "ok: the work directory is removed" bash -c '! ls "$1"/ | grep -q t59-tmp' _ "$ROOT"
  check "ok: every compose call names the project with -p gofast" bash -c '! grep "^docker compose" "$1" | grep -qv "^docker compose -p gofast --project-directory"' _ "$CALLS"

  check "ok: every docker logs call is limited with --since (lines of the 40 calls only)" bash -c 'grep "^docker logs" "$1" | grep -qv -- "--since" && exit 1; grep -q "^docker logs --since" "$1"' _ "$CALLS"
  new_env; EXTRA="FAKE_DECOY=1" run "$s" $FLAG; EXTRA=""
  check "decoy log lines (/v1/me/orders 401, /v1/me 200) are not counted: one container answered, FAIL" bash -c '[ "$1" = FAIL ] && [ "$2" = 1 ]' _ "$(verdict copies containers-that-answered)" "$(got copies containers-that-answered)"
  new_env; EXTRA="FAKE_UP_FAIL=restore" run "$s" $FLAG; EXTRA=""
  check "only the final restore fails after a normal run (would exit 3): exit 1 and RESTORE FAILED" bash -c '[ "$1" = 1 ] && [[ "$2" == *"RESTORE FAILED"* ]] && ! printf "%s\n" "$3" | grep -q "	FAIL$"' _ "$RC" "$ERR" "$OUT"
  # a second signal during the restore must not cut it short (the work directory is still removed, the exit code is the run's)
  new_env
  ( env -i PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" CALLS="$CALLS" CFGLOG="$CFGLOG" ST="$ST" FAKE_GETENT="$H" FAKE_IP="$H" T59_STOP_SECONDS=6 T59_INTERVAL=0 T59_WAIT=1 FAKE_SLOW_RESTORE=1 \
      bash "$s" $FLAG > "$T/out" 2> "$T/err" & echo $! > "$T/pid"; wait $!; echo $? > "$T/rc" ) > /dev/null 2>&1 &
  for _ in $(seq 1 100); do [ -f "$ST/restoring" ] && break; sleep 0.1; done
  kill -TERM "$(cat "$T/pid")" 2> /dev/null; for _ in $(seq 1 100); do [ -f "$T/rc" ] && break; sleep 0.1; done
  check "a TERM during the restore does not cut it: work directory removed, Redis up, api=1, worker=1, exit 3" bash -c '! ls "$1"/ | grep -q t59-tmp && [ "$(cat "$2/redis")" = up ] && [ "$(cat "$2/api")" = 1 ] && [ "$(cat "$3/rc")" = 3 ]' _ "$ROOT" "$ST" "$T"
  # the pins: inside the Grand Tunis zones of 0009, not the int-test squares
  check "ok: quote and order pins are the Grand Tunis ones (10.1/36.8 and 10.17/36.87), never 36.05" bash -c 'grep -q "10.17" "$1" && grep -q "36.87" "$1" && ! grep -v "^#" "$1" | grep -q "36.05"' _ "$s"
  # user and port come from restic.env, not from the caller's environment
  new_env; printf 'STAGING_USER=opsuser\nHTTPS_PORT=8443\n' >> "$ROOT/secrets/staging.env"; printf 'STAGING_USER=wrong\nHTTPS_PORT=7777\n' >> "$ROOT/secrets/restic.env"; EXTRA="STAGING_USER=evil HTTPS_PORT=9999" run "$s" $FLAG; EXTRA=""
  check "STAGING_USER and HTTPS_PORT are read from staging.env: not from restic.env, not from the caller" bash -c 'grep -q "user = \"opsuser:" "$1" && ! grep -qE "evil|wrong" "$1" && ! grep "^curl" "$2" | grep -q ":7777/v1" && grep "^curl" "$2" | grep -q ":8443/v1" && ! grep "^curl" "$2" | grep -q ":9999"' _ "$CFGLOG" "$CALLS"

  # 2. A broken stack: one container answers everything (the two "copies" are not both reached).
  new_env; EXTRA="FAKE_ONE_ANSWERS=1" run "$s" $FLAG; EXTRA=""
  check "one container answers all 40: FAIL on containers-that-answered, exit 1" bash -c '[ "$1" = FAIL ] && [ "$2" = 1 ] && [ "$3" = 1 ]' _ "$(verdict copies containers-that-answered)" "$(got copies containers-that-answered)" "$RC"
  # Two copies requested but compose gives one container.
  new_env; EXTRA="FAKE_ONE_CONTAINER=1" run "$s" $FLAG; EXTRA=""
  check "only one api container: FAIL on api-containers, exit 1, no replay started" bash -c '[ "$1" = FAIL ] && [ "$2" = 1 ] && [ -z "$3" ]' _ "$(verdict copies api-containers)" "$RC" "$(verdict replay answers-201)"
  # A replay creates a second order.
  new_env; EXTRA="FAKE_REPLAY_DUP=1" run "$s" $FLAG; EXTRA=""
  check "a replay creates a second order: FAIL on same-order-id-per-key and on orders-delta, exit 1" bash -c '[ "$1" = FAIL ] && [ "$2" = FAIL ] && [ "$3" = 1 ] && [ "$4" = 20 ]' _ "$(verdict replay same-order-id-per-key)" "$(verdict replay orders-delta)" "$RC" "$(got replay orders-delta)"
  # The count moves by something else than 10 (an order the replay did not explain).
  new_env; EXTRA="FAKE_DELTA_SKEW=1" run "$s" $FLAG; EXTRA=""
  check "count delta is not 10: FAIL on orders-delta, exit 1" bash -c '[ "$1" = FAIL ] && [ "$2" = 1 ] && [ "$3" = 20 ]' _ "$(verdict replay orders-delta)" "$RC" "$(got replay orders-delta)"
  # Worker phase failures: 0, 2 sends, a second attempt, a worker that never ran, one worker only.
  new_env; EXTRA="FAKE_SMS_SENDS=0" run "$s" $FLAG; EXTRA=""
  check "0 messages in the sender: FAIL on sender-messages, exit 1" bash -c '[ "$1" = FAIL ] && [ "$2" = 0 ] && [ "$3" = 1 ]' _ "$(verdict worker sender-messages)" "$(got worker sender-messages)" "$RC"
  new_env; EXTRA="FAKE_SMS_SENDS=2" run "$s" $FLAG; EXTRA=""
  check "2 messages in the sender (a replayed job sent twice): FAIL, exit 1" bash -c '[ "$1" = FAIL ] && [ "$2" = 2 ] && [ "$3" = 1 ]' _ "$(verdict worker sender-messages)" "$(got worker sender-messages)" "$RC"
  new_env; EXTRA="FAKE_ATTEMPTS=2" run "$s" $FLAG; EXTRA=""
  check "attempts = 2: FAIL on closed-after-one-attempt, exit 1" bash -c '[ "$1" = FAIL ] && [ "$2" = 1 ]' _ "$(verdict worker closed-after-one-attempt)" "$RC"
  new_env; EXTRA="FAKE_WORKER_NEVER=1" run "$s" $FLAG; EXTRA=""
  check "the worker never ran (row still open, nothing sent): FAIL, never a pass on an unprocessed row" bash -c '[ "$1" = FAIL ] && [ "$2" = FAIL ] && [ "$3" = 1 ]' _ "$(verdict worker closed-after-one-attempt)" "$(verdict worker sender-messages)" "$RC"
  new_env; EXTRA="FAKE_ONE_CONTAINER=1" run "$s" $FLAG; EXTRA=""
  # (api copies already fail there: the worker phase must not have run)
  check "no worker phase after a failed copies phase" bash -c '[ -z "$1" ]' _ "$(verdict worker new-outbox-rows)"

  # Redis phase: broken stacks and the trap.
  new_env; EXTRA="FAKE_REDIS_STATUS=500" run "$s" $FLAG; EXTRA=""
  check "a 500 while Redis is stopped is a FAIL on order-answers and me-answers, exit 1" bash -c '[ "$1" = FAIL ] && [ "$2" = FAIL ] && [ "$3" = 1 ] && [ "$4" = "500x6" ]' _ "$(verdict redis order-answers)" "$(verdict redis me-answers)" "$RC" "$(got redis order-answers)"
  new_env; EXTRA="FAKE_REDIS_STATUS=000" run "$s" $FLAG; EXTRA=""
  check "no answer at all (000) while Redis is stopped is a FAIL" bash -c '[ "$1" = FAIL ] && [ "$2" = 1 ]' _ "$(verdict redis order-answers)" "$RC"
  new_env; EXTRA="FAKE_LOST_ORDER=1 FAKE_REDIS_ORDERS_OK=1" run "$s" $FLAG; EXTRA=""
  check "a 201 whose order is not in the DB (an order lost): FAIL on orders-2xx-in-db, exit 1" bash -c '[ "$1" = FAIL ] && [ "$2" = 1 ] && [ "$3" = 0 ]' _ "$(verdict redis orders-2xx-in-db)" "$RC" "$(got redis orders-2xx-in-db)"
  new_env; EXTRA="FAKE_GHOST_ORDER=1" run "$s" $FLAG; EXTRA=""
  check "an order in the DB behind a 503 (written without a 2xx answer): FAIL on orders-without-2xx-answer, exit 1" bash -c '[ "$1" = FAIL ] && [ "$2" = 1 ] && [ "$3" = 6 ]' _ "$(verdict redis orders-without-2xx-answer)" "$RC" "$(got redis orders-without-2xx-answer)"
  new_env; EXTRA="FAKE_REDIS_ORDERS_OK=1" run "$s" $FLAG; EXTRA=""
  check "orders still accepted during the stop (6 x 201): each exists once, exit 3 (live SKIP only)" bash -c '[ "$1" = PASS ] && [ "$2" = PASS ] && [ "$3" = 6 ] && [ "$4" = 3 ]' _ "$(verdict redis orders-2xx-in-db)" "$(verdict redis orders-without-2xx-answer)" "$(got redis orders-2xx-in-db)" "$RC"
  new_env; EXTRA="FAKE_SESSIONS_LOST=1" run "$s" $FLAG; EXTRA=""
  check "sessions lost with Redis (401 after the restart) is allowed and the row says which" bash -c '[ "$1" = PASS ] && [[ "$2" == 401* ]] && [ "$3" = PASS ] && [ "$4" = 3 ]' _ "$(verdict redis me-after-restart)" "$(got redis me-after-restart)" "$(verdict redis list-after-phase)" "$RC"
  check "sessions kept (200 after the restart): the row says so" bash -c '[[ "$1" == 200* ]]' _ "$(new_env; run "$s" $FLAG; got redis me-after-restart)"
  # The trap: the script fails while Redis is stopped (its own restart fails once): the trap starts Redis, api=1, worker=1.
  new_env; EXTRA="FAKE_UP_FAIL=once" run "$s" $FLAG; EXTRA=""
  check "the restart of Redis fails: exit non-zero, and the trap put Redis up, api=1, worker=1 and said so" bash -c '[ "$1" != 0 ] && [ "$(cat "$2/redis")" = up ] && [ "$(cat "$2/api")" = 1 ] && [ "$(cat "$2/worker")" = 1 ] && [[ "$3" == *"putting the stack back"* ]] && [[ "$3" != *"RESTORE FAILED"* ]]' _ "$RC" "$ST" "$ERR"
  new_env; EXTRA="FAKE_UP_FAIL=always" run "$s" $FLAG; EXTRA=""
  check "the trap cannot restore: exit 1 and RESTORE FAILED on stderr (never silent)" bash -c '[ "$1" = 1 ] && [[ "$2" == *"RESTORE FAILED"* ]] && [ "$(cat "$3/redis")" = stopped ]' _ "$RC" "$ERR" "$ST"
  new_env; EXTRA="FAKE_REDIS_STATUS=500" run "$s" $FLAG; EXTRA=""
  check "after a FAIL the stack is back too (redis up, api=1, worker=1)" bash -c '[ "$(cat "$1/redis")" = up ] && [ "$(cat "$1/api")" = 1 ] && [ "$(cat "$1/worker")" = 1 ]' _ "$ST"

  # 3. The customer does not exist yet: signed up with the worker stopped, code read from the outbox.
  new_env; rm -f "$ST/account"; run "$s" $FLAG
  check "no account: signed up through the API with the worker scaled to 0 first, then worker back to 1" bash -c 'grep -q -- "--scale worker=0" "$1" && grep -q "/v1/accounts" "$1" && [ "$(cat "$2/worker")" = 1 ] && [ "$3" = 3 ]' _ "$CALLS" "$ST" "$RC"
  check "no account: the code was read from the outbox (read only), not from a log" bash -c "grep -q \"payload->>'code'\" \"\$1\"" _ "$CALLS"

  # 4. Refused before anything runs.
  local case
  for case in noflag badflag extra missingpw emptypw notstaging otherhost badport nostagingenv; do
    new_env
    case "$case" in
      noflag) run "$s" ;;
      badflag) run "$s" --yes ;;
      extra) run "$s" $FLAG extra ;;
      missingpw) rm -f "$ROOT/secrets/staging-basic-password"; run "$s" $FLAG ;;
      emptypw) : > "$ROOT/secrets/staging-basic-password"; run "$s" $FLAG ;;
      notstaging) sed -i 's/^GOFAST_ENV=.*/GOFAST_ENV=production/' "$ROOT/secrets/restic.env"; run "$s" $FLAG ;;
      otherhost) sed -i 's/^STAGING_HOST=.*/STAGING_HOST=192.0.2.77/' "$ROOT/secrets/restic.env"; run "$s" $FLAG ;;
      nostagingenv) rm -f "$ROOT/secrets/staging.env"; run "$s" $FLAG ;;
      badport) printf "HTTPS_PORT=abc\n" >> "$ROOT/secrets/staging.env"; run "$s" $FLAG ;;
    esac
    case "$case" in noflag|badflag|extra) want=64 ;; *) want=2 ;; esac
    check "refused [$case]: exit $want, no docker, no curl, nothing restored" bash -c '[ "$1" = "$2" ] && ! grep -qE "^(docker|curl)" "$3"' _ "$RC" "$want" "$CALLS"
  done
  # The flag is only checked after the guard? A run from another machine: the guard refuses first and says nothing about hosts.
  check "refused: the reason names no host name or address" bash -c '! printf "%s" "$1" | grep -qF -e "'"$D"'" -e "'"$H"'"' _ "$ERR"
}

echo "== t59.sh"
suite "$REAL"
echo "== twins (each broken copy must fail the suite)"
# Each twin runs in a background subshell (at most T59_JOBS at once) and writes its result line to $RES/<n>; the lines are
# printed in the original order after the last twin, and pass/fail are counted from them.
RES=$(mktemp -d "$TMP/twins.XXXX"); ntwin=0; running=0; TWIN_NAMES=()
twin_run() { # name, sed program, result file
  local name="$1" prog="$2" res="$3" f="$T59_DIR/.twin-$1.sh" out
  sed "$prog" "$REAL" > "$f"
  if cmp -s "$REAL" "$f"; then echo "  FAIL twin $name: the sed program changed nothing" > "$res"; rm -f "$f"; return; fi
  out=$(VERBOSE=1 T59_SH="$f" bash "$0" --no-twins 2>&1 | grep -c '^  FAIL')
  rm -f "$f"
  if [ "$out" -gt 0 ]; then echo "  ok   twin $name fails the suite ($out checks)" > "$res"; else echo "  FAIL twin $name passed the suite" > "$res"; fi
}
twin() { # name, sed program: the broken copy goes next to the real one so the relative sourcing still works
  local jobs="${T59_JOBS:-$(nproc)}"
  if [ "$running" -ge "$jobs" ]; then wait -n; running=$((running - 1)); fi
  ntwin=$((ntwin + 1)); TWIN_NAMES+=("$1")
  twin_run "$1" "$2" "$RES/$ntwin" &
  running=$((running + 1))
}
twins_report() {
  local i line
  wait
  for ((i = 1; i <= ntwin; i++)); do
    line=$(cat "$RES/$i" 2>/dev/null) || line="  FAIL twin ${TWIN_NAMES[i-1]}: no result"
    [ -n "$line" ] || line="  FAIL twin ${TWIN_NAMES[i-1]}: no result"
    echo "$line"
    case "$line" in "  ok "*) pass=$((pass+1)) ;; *) fail=$((fail+1)) ;; esac
  done
}
if [ "${1:-}" != --no-twins ]; then
  twin no-guard '/MUT-guard/d'
  twin no-restore-trap 's/^  gcompose up -d --no-build --no-recreate --wait --scale api=1 --scale worker=1 redis api worker.*/  true/'
  twin single-copy 's/compose_up 2 1$/compose_up 1 1/'
  twin one-container-ok 's/\[ "\$after" -gt 0 \] \&\& seen=\$((seen + 1))/seen=2/'
  twin global-count 's/where a.phone_e164 = .\$PHONE.\"/\"/'
  twin write-db 's/default_transaction_read_only = on/default_transaction_read_only = off/'
  twin one-worker 's/compose_up 2 2$/compose_up 2 1/'
  twin unprocessed-passes "s/closed-after-one-attempt '1|t' \"\$got\"/closed-after-one-attempt '1|t' '1|t'/"
  twin sender-not-read 's/sender=\$((sender + \$(docker logs --since "\$since" "\$id" 2>&1 | grep -cE .*/sender=$((sender + 1))/'
  twin five-hundred-ok 's/\*) bad_o=\$((bad_o + 1)) ;;/*) ;;/'
  twin redis-not-waited 's/up -d --no-build --no-recreate --wait redis >&2 # MUT-wait/start redis >\&2/'
  twin delta-not-read '/orders-without-2xx-answer/s/"\$((after - before))"/"$n201"/'
  twin redis-not-stopped '/^  gcompose stop redis >&2$/d'
  twin db-count-skipped 's/dbn=\$(sql "select count(\*) from core.orders where id in (\$list)")/dbn=$n201/'
  twin restore-rc3 's/if \[ "\$rc" = 0 \] || \[ "\$rc" = 3 \]; then rc=1; fi.*/[ "$rc" -ne 0 ] || rc=1/'
  twin second-signal-cuts "/trap '' INT TERM/d"
  twin loose-route-grep "s/grep -c '\"route\":\"\/v1\/me\",\"status\":401'/grep -c '\/v1\/me'/"
  twin no-since-copies 's/docker logs --since "\$since" "\$id" 2>&1 | grep -c .\"route/docker logs "$id" 2>\&1 | grep -c '"'"'"route/'
  twin int-test-pins 's/"x":10.1,"y":36.8/"x":10.05,"y":36.05/'
  twin env-user-port 's/^unset STAGING_USER HTTPS_PORT/BASIC_USER=${STAGING_USER:-gofast}; PORT=${HTTPS_PORT:-443}/;s/^BASIC_USER=gofast; PORT=443$/true/;/STAGING_USER=?\*) BASIC_USER/d;/HTTPS_PORT=\*) PORT/d'
  twin user-port-from-restic-env 's|^done < "\$STAGINGENV"|done < "\$SEC/restic.env"|'
  twin password-in-argv 's/-K - -b/-u "$BASIC_USER:$PW" -b/'
  twins_report
fi
echo "t59.test.sh: $pass passed, $fail failed"
[ "$fail" = 0 ]
