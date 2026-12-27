#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies and fake scripts are meant to expand in the child shell
# Tests for infra/proof/t59/t59.sh (H1 T59, #235). Fake docker, curl, python3, getent and ip on PATH; no network, no real host, no docker daemon.
# screen.py itself is tested once, against a small WebSocket server on 127.0.0.1 (needs a real python3).
# Run: bash infra/proof/test/t59.test.sh
# RV-12: the suite also runs against broken copies of t59.sh ("twins"); each one MUST make it fail (it stops at its first FAIL).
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
  else fail=$((fail+1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"
    [ -z "${T59_TWIN:-}" ] || exit 1 # a twin is caught: nothing more to run
  fi
  return 0; }

# The fake stack. State lives in files under $ST: api, worker (replica counts), redis (up|stopped), orders.ids (one id per
# order), keys/<key> (the order id an Idempotency-Key got), outbox (id TAB phone TAB code TAB attempts TAB processed),
# log.<container id> (what that container logged). The live screen: staff_account, staff_sessions/<redis key>, sessby, screen_out
# (the file the fake screen's stdout goes to: the fake gateway appends its frames there), screen_pid, screen_dead.
# FAKE_* variables pick a broken behaviour.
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
  cat > "$BIN/python3" <<'EOF2'
#!/usr/bin/env bash
# fake screen.py: the cookie on stdin, one "ready" line, then it only stays alive; the fake gateway writes the other frames
echo "python3 $*" >> "$CALLS"
[ -z "${ENVLOG:-}" ] || env >> "$ENVLOG"
IFS= read -r cookie || true
printf '%s\n' "$cookie" >> "$ST/screen_cookie"
[ -z "${FAKE_SCREEN_REFUSED:-}" ] || { echo "refused $FAKE_SCREEN_REFUSED"; exit 0; }
echo '{"type":"ready","at":"2026-12-26T10:00:00.000Z","heartbeat_seconds":25}'
readlink "/proc/$$/fd/1" > "$ST/screen_out"
echo "$$" > "$ST/screen_pid"; rm -f "$ST/screen_dead"
exec sleep 60
EOF2
  cat > "$BIN/docker" <<'EOF2'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
read -r _ _ _ _ _ sid _ < "/proc/$$/stat"; echo "$sid $*" >> "$ST/sids" # the terminal session of this call
[ -z "${ENVLOG:-}" ] || env >> "$ENVLOG"
case " $* " in *" up "* | *" exec -T redis "* | *" -AtqX "*) echo " Container gofast  Running" >&2 || exit 1 ;; esac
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
    case "$args" in *" redis "*)
      if [ "$(cat "$ST/redis")" = stopped ]; then
        : > "$ST/redis_restarted"
        if [ -f "$ST/screen_out" ]; then # the gateway after its Redis connection returns
          : > "$ST/live_restarted"
          if [ -n "${FAKE_STAFF_LOST:-}" ]; then rm -rf "$ST/staff_sessions" "$ST/sessby"
          elif [ ! -f "$ST/screen_dead" ] && [ -z "${FAKE_NO_RESYNC:-}" ]; then echo '{"type":"resync","at":"2026-12-26T10:01:00.000Z"}' >> "$(cat "$ST/screen_out")"; fi
        fi
      fi
      echo up > "$ST/redis" ;;
    esac ;;
  *" stop redis"*)
    echo stopped > "$ST/redis"
    if [ -f "$ST/screen_out" ] && [ -n "${FAKE_CLOSE_AT_STOP:-}" ]; then echo "closed 1006" >> "$(cat "$ST/screen_out")"; : > "$ST/screen_dead"; fi ;;
  *" exec -T api printenv NODE_ENV"*) echo "${FAKE_NODE_ENV:-production}" ;;
  *" exec -T redis redis-cli"*)
    while IFS= read -r line; do
      echo "$line" >> "$ST/redis_stdin"
      read -r cmd k rest <<< "$line"
      case "$cmd" in
        SET)
          if [ -n "${FAKE_REDIS_REFUSE:-}" ]; then echo "ERR refused"
          else mkdir -p "$ST/staff_sessions"; printf '%s\n' "$rest" > "$ST/staff_sessions/$k"; echo OK; fi ;;
        SADD) echo "$rest" >> "$ST/sessby"; echo 1 ;;
        PEXPIRE) echo 1 ;;
        SMEMBERS) cat "$ST/sessby" 2> /dev/null || echo ;;
        DEL)
          if [[ "$k" == sess-by:* ]]; then rm -f "$ST/sessby"; else rm -f "$ST/staff_sessions/$k"; fi
          echo 1 ;;
      esac
    done ;;
  *" ps -q api"*)
    n=$(cat "$ST/api"); [ -z "${FAKE_ONE_CONTAINER:-}" ] || n=1
    for ((i = 1; i <= n; i++)); do echo "api-$i"; done ;;
  *" ps -q worker"*)
    n=$(cat "$ST/worker"); for ((i = 1; i <= n; i++)); do echo "worker-$i"; done ;;
  *" psql "*)
    case "$args" in *" -c "*) ;; *) # statements on stdin: the account of the screen, written then closed
      stmts=$(cat); printf '%s\n' "$stmts" >> "$ST/psql_stdin"
      case "$stmts" in
        *"insert into core.accounts"*)
          [ -z "${FAKE_WRITE_FAIL:-}" ] || exit 3
          : > "$ST/staff_account"; echo "valid 2026-12-26 10:00:00.000000+00" ;;
        *"status = 'closed'"*)
          [ -z "${FAKE_CLOSE_FAIL:-}" ] || exit 3
          [ -n "${FAKE_CLOSE_NOTHING:-}" ] || rm -f "$ST/staff_account"
          n=0; [ ! -f "$ST/staff_account" ] || n=1; echo "left $n" ;;
      esac
      exit 0 ;;
    esac
    sqlq="${*: -1}"
    case "$sqlq" in
      *"from core.accounts where id = '5a0c0000-0000-4000-8000-000000000059'"*) echo "${FAKE_FOREIGN:-0}" ;;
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
[ -z "${ENVLOG:-}" ] || env >> "$ENVLOG"
out=""; method=GET; url=""; key=""; data=""; prev=""
for a in "$@"; do
  case "$prev" in -o) out="$a" ;; -X) method="$a" ;; --data-binary) data="${a#@}" ;; esac
  case "$a" in https://*) url="$a" ;; Idempotency-Key:*) key="${a#Idempotency-Key: }" ;; esac
  prev="$a"
done
IFS= read -r -d '' cfg || true; cfg=${cfg%$'\n'}; printf '%s\n' "$cfg" >> "$CFGLOG"
path="/${url#https://*/}"; path="/${url#https://*:443/}"
body=""; code=200
answer() { code="$1"; body="${2:-}"; }
redis=$(<"$ST/redis")
if [[ "$url" == https://localhost:* ]]; then # the back office's own door: a staff session cookie, nothing else
  printf '%s\n%s\n' "$url" "$cfg" >> "$ST/bo_cfg"
  path="/${url#https://*/}"
  v=$(printf '%s' "$cfg" | sed -n 's/^cookie = "[^=]*=\(.*\)"$/\1/p')
  k="sess:$(printf '%s' "$v" | openssl dgst -sha256 -binary | base64 | tr '+/' '-_' | tr -d '=\n')"
  if [ "$redis" = stopped ]; then answer=503; body=""
  elif [ -z "$v" ] || [ ! -f "$ST/staff_sessions/$k" ]; then answer=401; body=""
  else
    answer=200
    case "$path" in
      /v1/me) body='{"name":"T59 ecran"}' ;;
      "/v1/orders?"*)
        body='{"items":[]}'
        [ -n "${FAKE_STAFF_LIST_MISSING:-}" ] || body="{\"items\":[$(sed 's/.*/{"id":"&"}/' "$ST/orders.ids" | tr '\n' ',' | sed 's/,$//')]}" ;;
      *) answer=404; body="" ;;
    esac
  fi
  [ -z "$out" ] || printf '%s' "$body" > "$out"
  printf '%s' "$answer"; exit 0
fi
screen_on() { [ -f "$ST/screen_out" ] && [ ! -f "$ST/screen_dead" ]; }
newid() { printf '%08x-0000-4000-8000-%012x' "$RANDOM$RANDOM" "$((RANDOM * RANDOM))"; }
# the copies take turns over every call, as behind the real Caddy
n=$(<"$ST/api"); rr=0; [ ! -f "$ST/rr" ] || rr=$(<"$ST/rr"); c=$(( rr % n + 1 )); echo $(( rr + 1 )) > "$ST/rr"
case "$method $path" in
  "GET /v1/me")
    if [ "$redis" = stopped ]; then answer "${FAKE_REDIS_STATUS:-503}"
    elif [ -f "$ST/session" ] && { [ ! -f "$ST/redis_restarted" ] || [ -z "${FAKE_SESSIONS_LOST:-}" ]; }; then answer 200 '{"name":"Client T59"}'
    else answer 401; fi
    # which container saw it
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
  "POST /v1/quotes")
    if [ -n "${FAKE_HOLD:-}" ] && [ -f "$ST/screen_out" ]; then # wait here, the screen open, until the terminal is gone
      : > "$ST/holding"; for _ in $(seq 1 600); do [ -f "$ST/go" ] && break; sleep 0.05; done
    fi
    if [ -n "${FAKE_LIVE_QUOTE_FAIL:-}" ] && [ -f "$ST/screen_out" ]; then answer 500
    else answer 201 "{\"id\":\"$(newid)\",\"total_millimes\":48500}"; fi ;;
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
      if [ -f "$ST/screen_out" ]; then # the screen is open: which copy took the order, and the event the gateway sends
        np=$(( $(cat "$ST/rr_post" 2> /dev/null || echo 0) + 1 )); echo "$np" > "$ST/rr_post" # orders so far
        [ -z "${FAKE_ONE_TAKES:-}" ] || c=1
        echo "[Nest] LOG [http] {\"event\":\"http_request\",\"method\":\"POST\",\"route\":\"/v1/orders\",\"status\":201,\"ms\":9}" >> "$ST/log.api-$c"
        eid=$id; [ -z "${FAKE_OTHER_ORDER_EVENT:-}" ] || eid=$(newid)
        if screen_on && [ "$np" != "${FAKE_NO_EVENT_FOR:-0}" ] && { [ ! -f "$ST/live_restarted" ] || [ -z "${FAKE_NO_EVENT_AFTER:-}" ]; }; then
          echo "{\"type\":\"event\",\"id\":\"$(newid)\",\"name\":\"order.status\",\"at\":\"2026-12-26T10:00:01.000Z\",\"data\":{\"order_id\":\"$eid\",\"status\":\"received\"}}" >> "$(cat "$ST/screen_out")"
        fi
      fi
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
  check "ok: exit 0, every row is a PASS (no FAIL, no SKIP)" bash -c '[ "$1" = 0 ] && ! printf "%s\n" "$2" | tail -n +2 | grep -qv "	PASS$"' _ "$RC" "$OUT"
  check "ok: header, then every row has 5 tab-separated cells" bash -c 'printf "%s\n" "$1" | head -1 | grep -qx "phase	check	expected	got	result" && ! printf "%s\n" "$1" | awk -F"\t" "NF != 5 { bad = 1 } END { exit !bad }"' _ "$OUT"
  check "ok: two api containers, 40 answers, both containers saw requests" bash -c '[ "$1" = PASS ] && [ "$2" = 2 ]' _ "$(verdict copies api-containers)" "$(got copies api-containers)"
  check "ok: the 40 requests reached both containers" bash -c '[ "$1" = PASS ] && [ "$2" = 2 ] && [ "$3" = PASS ]' _ "$(verdict copies containers-that-answered)" "$(got copies containers-that-answered)" "$(verdict copies requests-in-the-logs)"
  check "ok: compose scales api to 2 with --no-build --no-recreate, in the project gofast with the staging override" bash -c 'grep "^docker compose" "$1" | grep -q -- "-p gofast .*compose.staging.yaml .*up -d --no-build --no-recreate --wait --scale api=2 --scale worker=1 api worker"' _ "$CALLS"
  check "ok: replay: 20 answers 201, one order id per key, count delta 10" bash -c '[ "$1" = PASS ] && [ "$2" = PASS ] && [ "$3" = PASS ] && [ "$4" = 10 ]' _ "$(verdict replay answers-201)" "$(verdict replay same-order-id-per-key)" "$(verdict replay orders-delta)" "$(got replay orders-delta)"
  check "ok: the DB holds the 10 orders of the replay and the 11 of the live phase" test "$(orders_in_db)" = 21
  check "ok: the list read after the phase holds the last order" test "$(verdict replay list-after-phase)" = PASS
  check "ok: worker: two worker containers, one new code row, closed after one attempt, one message in the sender log" bash -c '[ "$1" = PASS ] && [ "$2" = 2 ] && [ "$3" = PASS ] && [ "$4" = PASS ] && [ "$5" = PASS ] && [ "$6" = 1 ]' _ "$(verdict worker worker-containers)" "$(got worker worker-containers)" "$(verdict worker new-outbox-rows)" "$(verdict worker closed-after-one-attempt)" "$(verdict worker sender-messages)" "$(got worker sender-messages)"
  check "ok: worker: scaled to worker=2 with --no-recreate" has_call "--scale api=2 --scale worker=2 api worker"
  check "ok: redis: only 2xx, 401 or 503 during the stop, every 2xx order once in the DB, none without a 2xx, session read after" bash -c '[ "$1" = PASS ] && [ "$2" = PASS ] && [ "$3" = PASS ] && [ "$4" = PASS ] && [ "$5" = PASS ] && [ "$6" = PASS ]' _ "$(verdict redis order-answers)" "$(verdict redis me-answers)" "$(verdict redis orders-2xx-in-db)" "$(verdict redis orders-without-2xx-answer)" "$(verdict redis me-after-restart)" "$(verdict redis list-after-phase)"
  check "ok: redis was stopped, then started again and waited for, in the project gofast" bash -c 'grep -q "compose .* stop redis" "$1" && grep "^docker compose" "$1" | grep -q "up -d --no-build --no-recreate --wait redis"' _ "$CALLS"
  check "ok: during the stop the 503s were counted (6 order calls, 6 /v1/me calls)" bash -c '[ "$1" = "503x6" ] && [ "$2" = "503x6" ]' _ "$(got redis order-answers)" "$(got redis me-answers)"
  check "ok: the count is the customer by phone, never a global count" bash -c 'grep -q "a.phone_e164 = .+21620000059." "$1" && ! grep -q "select count(\*) from core.orders\"" "$1"' _ "$CALLS"
  check "ok: psql is read-only except two calls (the screen's account), as the postgres role, no host port" bash -c '[ "$(grep "^docker compose.* psql " "$1" | grep -vc "default_transaction_read_only = on")" = 2 ] && ! grep "^docker compose.* psql " "$1" | grep -qv -- "-U postgres" && ! grep -E "psql .*( -h | -p )" "$1"' _ "$CALLS"
  check "ok: the two writes are one transaction each, on the reserved account only" bash -c '[ "$(grep -c "^begin;" "$1")" = 2 ] && [ "$(grep -c "^commit;" "$1")" = 2 ] && [ "$(grep -cE "^(insert|update|delete)" "$1")" = 2 ] && grep -q "^insert into core.accounts .*" "$1" && grep -q "^update core.accounts set status = .closed." "$1" && grep -q "5a0c0000-0000-4000-8000-000000000059" "$1" && grep -q "T59 ecran" "$1" && grep -q "t59.ecran@fastgo.example" "$1"' _ "$ST/psql_stdin"
  check "ok: the basic-auth password reaches curl through -K - only (not in argv, not in the output)" bash -c '! grep -qF -e "fake-basic" "$1" && grep "^curl" "$1" | grep -q -- "-K -" && ! printf "%s" "$2" | grep -qF "fake-basic" && grep -q "user = \"gofast:fake-basic-\\\\\"pw\\\\\"" "$3"' _ "$CALLS" "$OUT$ERR" "$CFGLOG"
  check "ok: the sign-up password never appears in argv" bash -c '! grep "^curl" "$1" | grep -q "t59-fake-password"' _ "$CALLS"
  check "ok: the trap put the stack back (api=1 worker=1 redis up), and said so" bash -c '[ "$(cat "$1/api")" = 1 ] && [ "$(cat "$1/worker")" = 1 ] && [ "$(cat "$1/redis")" = up ] && [[ "$2" == *"putting the stack back"* ]]' _ "$ST" "$ERR"
  check "ok: the clean-up's docker calls run outside the terminal's session (compose turns Ctrl-C back on), the others inside" awk 'NR == 1 { term = $1 } / --scale api=1 --scale worker=1 / { cleanup = 1 } cleanup { n++ } (cleanup && $1 == term) || (!cleanup && $1 != term) { bad = 1 } END { exit bad || n < 4 }' "$ST/sids"
  check "ok: the work directory is removed" bash -c '! ls "$1"/ | grep -q t59-tmp' _ "$ROOT"
  check "ok: every compose call names the project with -p gofast" bash -c '! grep "^docker compose" "$1" | grep -qv "^docker compose -p gofast --project-directory"' _ "$CALLS"

  check "ok: every docker logs call is limited with --since (lines of the 40 calls only)" bash -c 'grep "^docker logs" "$1" | grep -qv -- "--since" && exit 1; grep -q "^docker logs --since" "$1"' _ "$CALLS"
  new_env; EXTRA="FAKE_DECOY=1" run "$s" $FLAG; EXTRA=""
  check "decoy log lines (/v1/me/orders 401, /v1/me 200) are not counted: one container answered, FAIL" bash -c '[ "$1" = FAIL ] && [ "$2" = 1 ]' _ "$(verdict copies containers-that-answered)" "$(got copies containers-that-answered)"
  new_env; EXTRA="FAKE_UP_FAIL=restore" run "$s" $FLAG; EXTRA=""
  check "only the final restore fails after a normal run (would exit 0): exit 1 and RESTORE FAILED" bash -c '[ "$1" = 1 ] && [[ "$2" == *"RESTORE FAILED"* ]] && ! printf "%s\n" "$3" | grep -q "	FAIL$"' _ "$RC" "$ERR" "$OUT"
  # a second signal during the restore must not cut it short (the work directory is still removed, the exit code is the run's)
  new_env
  ( env -i PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" CALLS="$CALLS" CFGLOG="$CFGLOG" ST="$ST" FAKE_GETENT="$H" FAKE_IP="$H" T59_STOP_SECONDS=6 T59_INTERVAL=0 T59_WAIT=1 FAKE_SLOW_RESTORE=1 \
      bash "$s" $FLAG > "$T/out" 2> "$T/err" & echo $! > "$T/pid"; wait $!; echo $? > "$T/rc" ) > /dev/null 2>&1 &
  for _ in $(seq 1 100); do [ -f "$ST/restoring" ] && break; sleep 0.1; done
  kill -TERM "$(cat "$T/pid")" 2> /dev/null; for _ in $(seq 1 100); do [ -f "$T/rc" ] && break; sleep 0.1; done
  check "a TERM during the restore does not cut it: work directory removed, Redis up, api=1, worker=1, account closed, exit 0" bash -c '! ls "$1"/ | grep -q t59-tmp && [ "$(cat "$2/redis")" = up ] && [ "$(cat "$2/api")" = 1 ] && [ ! -f "$2/staff_account" ] && [ "$(cat "$3/rc")" = 0 ]' _ "$ROOT" "$ST" "$T"
  # Ctrl-\ while the staff account is open: it ends the run as Ctrl-C does. A shell starts a background job with QUIT ignored, hence python.
  new_env
  ( env -i PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" CALLS="$CALLS" CFGLOG="$CFGLOG" ST="$ST" FAKE_GETENT="$H" FAKE_IP="$H" T59_STOP_SECONDS=6 T59_INTERVAL=0 T59_WAIT=1 \
      "$(command -v python3)" -c 'import os, signal, sys; signal.signal(signal.SIGQUIT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' \
      bash "$s" $FLAG > "$T/out" 2> "$T/err" & echo $! > "$T/pid"; wait $!; echo $? > "$T/rc" ) > /dev/null 2>&1 &
  for _ in $(seq 1 300); do [ -f "$ST/staff_account" ] && break; sleep 0.05; done
  open=0; [ -f "$ST/staff_account" ] && open=1
  kill -QUIT "$(cat "$T/pid")" 2> /dev/null; for _ in $(seq 1 100); do [ -f "$T/rc" ] && break; sleep 0.1; done
  check "a QUIT with the staff account open: it is closed, api=1, work directory removed, exit 130" bash -c '[ "$1" = 1 ] && [ "$(cat "$4/rc")" = 130 ] && ! ls "$2"/ | grep -q t59-tmp && [ "$(cat "$3/api")" = 1 ] && [ ! -f "$3/staff_account" ]' _ "$open" "$ROOT" "$ST" "$T"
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
  check "orders still accepted during the stop (6 x 201): each exists once, exit 0" bash -c '[ "$1" = PASS ] && [ "$2" = PASS ] && [ "$3" = 6 ] && [ "$4" = 0 ]' _ "$(verdict redis orders-2xx-in-db)" "$(verdict redis orders-without-2xx-answer)" "$(got redis orders-2xx-in-db)" "$RC"
  new_env; EXTRA="FAKE_SESSIONS_LOST=1" run "$s" $FLAG; EXTRA=""
  check "sessions lost with Redis (401 after the restart) is allowed and the row says which" bash -c '[ "$1" = PASS ] && [[ "$2" == 401* ]] && [ "$3" = PASS ] && [ "$4" = 0 ]' _ "$(verdict redis me-after-restart)" "$(got redis me-after-restart)" "$(verdict redis list-after-phase)" "$RC"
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
  check "no account: signed up through the API with the worker scaled to 0 first, then worker back to 1" bash -c 'grep -q -- "--scale worker=0" "$1" && grep -q "/v1/accounts" "$1" && [ "$(cat "$2/worker")" = 1 ] && [ "$3" = 0 ]' _ "$CALLS" "$ST" "$RC"
  check "no account: the code was read from the outbox (read only), not from a log" bash -c "grep -q \"payload->>'code'\" \"\$1\"" _ "$CALLS"

  # 4. The live phase: a back-office screen on /v1/live.
  new_env; printf 'BACKOFFICE_PORT=19444\n' >> "$ROOT/secrets/staging.env"; EXTRA="BACKOFFICE_PORT=7777" run "$s" $FLAG; EXTRA=""
  check "live: every row PASS, in order, with the expected and seen values" bash -c '[ "$1" = 0 ] && [ "$(printf "%s\n" "$2" | awk -F"\t" "\$1 == \"live\" { printf \"%s=%s=%s;\", \$2, \$4, \$5 }")" = "screen-open=ready=PASS;orders-placed=10=PASS;copies-that-took-them=2=PASS;events-on-screen=10=PASS;screen-list=last order listed=PASS;screen-after-redis=resync, same connection=PASS;event-after-redis=1=PASS;list-after-redis=last order listed=PASS;" ]' _ "$RC" "$OUT"
  check "live: the screen runs screen.py against the back office's own door and port (from staging.env), with its Origin" bash -c '[ "$(grep -c "^python3 " "$1")" = 1 ] && grep -q "^python3 .*/screen.py https://localhost:19444/v1/live https://localhost:19444$" "$1"' _ "$CALLS"
  check "live: the back office is never sent the basic-auth password, certificate not verified, cookie through -K" bash -c 'grep -q "^https://localhost:19444/v1/me" "$1" && grep -q "^cookie = \"__Host-session=" "$1" && ! grep -qE "fake-basic|^user" "$1" && ! grep "^curl.*https://localhost:" "$2" | grep -qvE "^curl -s -k .*-K - " && ! grep "^curl.*https://localhost:" "$2" | grep -qE " -u | -b "' _ "$ST/bo_cfg" "$CALLS"
  check "live: the screen's session value is in no argv, output, log or statement" bash -c 'v=$(head -1 "$1/screen_cookie"); v=${v#*=}; [ "${#v}" -ge 40 ] && ! printf "%s" "$2" | grep -qF -e "$v" && ! grep -qF -e "$v" "$3" "$1/redis_stdin" "$1/psql_stdin"' _ "$ST" "$OUT$ERR" "$CALLS"
  check "live: the session is fixed and lasts 15 minutes" bash -c 'grep -q "^SET sess:[A-Za-z0-9_-]\{43\} .*\"accountId\":\"5a0c0000-0000-4000-8000-000000000059\".*\"fixed\":true,\"validFrom\":\"2026-12-26 10:00:00.000000+00\".* PX 900000$" "$1" && grep -q "^PEXPIRE sess-by:5a0c0000-0000-4000-8000-000000000059 900000$" "$1"' _ "$ST/redis_stdin"
  check "live: after a good run the session is deleted, the account closed and the screen stopped" bash -c '[ ! -f "$1/staff_account" ] && [ -z "$(ls "$1/staff_sessions" 2> /dev/null)" ] && [ ! -f "$1/sessby" ] && ! kill -0 "$(cat "$1/screen_pid")"' _ "$ST"
  check "live: ten orders and one more, taken by both copies; redis stopped twice in the run" bash -c '[ "$(cat "$1/rr_post")" = 11 ] && [ "$(grep -c "compose .* stop redis" "$2")" = 2 ]' _ "$ST" "$CALLS"
  new_env; EXTRA="FAKE_NODE_ENV=test" run "$s" $FLAG; EXTRA=""
  check "live: outside production the cookie is named session" bash -c '[ "$1" = 0 ] && grep -q "^session=" "$2"' _ "$RC" "$ST/screen_cookie"

  # red cases: live_red <env> <row> <got> <name>: exit 1, that row FAIL with that value, the account closed and no session left
  live_red() {
    new_env; EXTRA="$1" run "$s" $FLAG; EXTRA=""
    check "live: $4" bash -c '[ "$1" = 1 ] && [ "$2" = FAIL ] && [[ "$3" == $4 ]] && [ ! -f "$5/staff_account" ] && [ -z "$(ls "$5/staff_sessions" 2> /dev/null)" ]' _ "$RC" "$(verdict live "$2")" "$(got live "$2")" "$3" "$ST"
  }
  live_red FAKE_SCREEN_REFUSED=403 screen-open "refused 403" "a refused screen (403) is a FAIL and stops the phase"
  check "live: nothing is ordered behind a refused screen" test -z "$(verdict live orders-placed)"
  live_red FAKE_NO_EVENT_FOR=3 events-on-screen 9 "no event for one order: FAIL"
  live_red FAKE_ONE_TAKES=1 copies-that-took-them 1 "one copy took every order: FAIL"
  live_red FAKE_OTHER_ORDER_EVENT=1 events-on-screen 0 "events for other order ids only: FAIL"
  live_red FAKE_NO_RESYNC=1 screen-after-redis "*" "no resync after Redis returns: FAIL"
  live_red FAKE_CLOSE_AT_STOP=1 screen-after-redis "*closed 1006*" "the connection closed at the Redis stop: FAIL, and the row shows it"
  live_red FAKE_NO_EVENT_AFTER=1 event-after-redis 0 "no event after Redis returns: FAIL"
  live_red FAKE_STAFF_LIST_MISSING=1 screen-list "*" "the order is missing from the staff list: FAIL"
  check "live: and again after Redis" test "$(verdict live list-after-redis)" = FAIL
  live_red FAKE_REDIS_REFUSE=1 screen-open "*" "Redis does not take the session: FAIL"
  check "live: and no screen is started" bash -c '! grep -q "^python3" "$1"' _ "$CALLS"
  live_red FAKE_WRITE_FAIL=1 screen-open "*" "the account cannot be written: FAIL"
  live_red FAKE_LIVE_QUOTE_FAIL=1 orders-placed 0 "a failure in the middle (a quote) leaves the row, and the account is closed"
  check "live: a failure in the middle also stops the screen" bash -c '! kill -0 "$(cat "$1/screen_pid")"' _ "$ST"
  new_env; EXTRA="FAKE_FOREIGN=1" run "$s" $FLAG; EXTRA=""
  check "live: a row on the reserved id that is not ours stops everything: FAIL row, exit 1, nothing written or deleted" bash -c '[ "$1" = 1 ] && [ "$2" = FAIL ] && [ ! -f "$3/psql_stdin" ] && [ ! -f "$3/redis_stdin" ] && ! grep -q "^python3" "$4"' _ "$RC" "$(verdict live screen-open)" "$ST" "$CALLS"
  new_env; EXTRA="FAKE_STAFF_LOST=1" run "$s" $FLAG; EXTRA=""
  check "live: the staff session lost with Redis, signed in again: PASS, two screens, exit 0, nothing left open" bash -c '[ "$1" = 0 ] && [ "$2" = PASS ] && [ "$3" = "signed in again" ] && [ "$(grep -c "^python3 " "$4")" = 2 ] && [ ! -f "$5/staff_account" ] && [ -z "$(ls "$5/staff_sessions" 2> /dev/null)" ]' _ "$RC" "$(verdict live screen-after-redis)" "$(got live screen-after-redis)" "$CALLS" "$ST"
  local broken
  for broken in FAKE_CLOSE_FAIL=1 FAKE_CLOSE_NOTHING=1; do
    new_env; EXTRA="$broken" run "$s" $FLAG; EXTRA=""
    check "live: closing the account fails [$broken]: exit 1 and STILL OPEN, after the stack was put back" bash -c '[ "$1" = 1 ] && [[ "$2" == *"putting the stack back"*"t59: THE SCREEN'\''S STAFF ACCOUNT IS STILL OPEN"* ]]' _ "$RC" "$ERR"
  done

  # names the caller exported must not carry the script's secrets into docker's, curl's or the screen's environment
  new_env; EXTRA="ENVLOG=$T/env PW=x PASSWORD=x p=x SCREEN_COOKIE=x SCREEN_KEYS=x session=x value=x key=x keys=x reply=x code=x commands=x" run "$s" $FLAG; EXTRA=""
  check "exported names: no secret in the environment of docker, curl or the screen" bash -c '[ "$1" = 0 ] && grep -q "^ST=" "$2" && ! grep -qE "^(PW|PASSWORD|p|SCREEN_COOKIE|SCREEN_KEYS|session|value|key|keys|reply|code|commands)=" "$2" && ! grep -qF -e "fake-basic" -e "t59-fake-password" "$2" && v=$(head -1 "$3") && ! grep -qF -e "${v#*=}" "$2"' _ "$RC" "$T/env" "$ST/screen_cookie"

  # the SSH session drops while the screen is open: the terminal is gone (every write to it fails), HUP or not, with and without tee
  local how wrap hup want
  for how in plain tee no-signal; do
    new_env; hup=hup; want=130
    wrap='trap : HUP; bash "$1" "$2"; echo $? > "$3"'
    case "$how" in
      tee) wrap='trap : HUP; { trap : HUP; bash "$1" "$2"; echo $? > "$3"; } | tee "$4" > /dev/null' ;;
      no-signal) hup=none; want=1 ;; # only the writes fail
    esac
    env -i PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" CALLS="$CALLS" CFGLOG="$CFGLOG" ST="$ST" FAKE_GETENT="$H" FAKE_IP="$H" \
      T59_STOP_SECONDS=2 T59_INTERVAL=0 T59_WAIT=1 FAKE_HOLD=1 \
      "$(command -v python3)" -I "$TMP/hangup.py" "$ST" "$hup" bash -c "$wrap" _ "$s" "$FLAG" "$T/rc" "$T/tee" > /dev/null 2>&1
    check "terminal lost [$how]: account closed, session deleted, api=1, worker=1, redis up, no work directory, exit $want" bash -c '[ -f "$1/holding" ] && [ ! -f "$1/staff_account" ] && [ -z "$(ls "$1/staff_sessions" 2> /dev/null)" ] && [ ! -f "$1/sessby" ] && [ "$(cat "$1/api")" = 1 ] && [ "$(cat "$1/worker")" = 1 ] && [ "$(cat "$1/redis")" = up ] && ! ls "$2"/ | grep -q t59-tmp && [ "$(cat "$3/rc")" = "$4" ]' _ "$ST" "$ROOT" "$T" "$want"
  done

  # only the reader of the rows goes away (tee killed, the terminal alive): a run cut short never exits 0
  local line
  new_env
  env -i PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" CALLS="$CALLS" CFGLOG="$CFGLOG" ST="$ST" FAKE_GETENT="$H" FAKE_IP="$H" T59_STOP_SECONDS=2 T59_INTERVAL=0 T59_WAIT=1 \
    bash "$s" $FLAG 2> "$T/err" |
    while IFS= read -r line; do case "$line" in *screen-open*) break ;; esac; done # read, not awk: it reads line by line
  RC=${PIPESTATUS[0]}
  check "reader of the rows gone: exit 141 (1 where SIGPIPE is ignored, as on the CI runner), account closed, session deleted, api=1, redis up" bash -c '{ [ "$1" = 141 ] || [ "$1" = 1 ]; } && [ ! -f "$2/staff_account" ] && [ -z "$(ls "$2/staff_sessions" 2> /dev/null)" ] && [ -f "$2/screen_pid" ] && [ "$(cat "$2/api")" = 1 ] && [ "$(cat "$2/redis")" = up ]' _ "$RC" "$ST"

  # 5. Refused before anything runs.
  printf 'command() { if [ "$1 $2" = "-v python3" ]; then return 1; fi; builtin command "$@"; }\n' > "$TMP/nopython"
  new_env; EXTRA="BASH_ENV=$TMP/nopython" run "$s" $FLAG; EXTRA=""
  check "refused [no python3]: exit 2, the stack is not touched" bash -c '[ "$1" = 2 ] && [[ "$2" == *python3* ]] && ! grep -qE "^(docker|curl)" "$3"' _ "$RC" "$ERR" "$CALLS"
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

# ---- screen.py against a small WebSocket server (plain http, 127.0.0.1, one connection, one scenario) ----
screen_tests() {
  local py="$T59_DIR/screen.py" d="$TMP/ws" mode port out rc spid
  mkdir -p "$d"
  cat > "$d/server.py" <<'EOF2'
import base64, hashlib, os, socket, struct, sys, time
mode, log = sys.argv[1], sys.argv[2]
srv = socket.socket(); srv.bind(("127.0.0.1", 0)); srv.listen(1); srv.settimeout(10)
print(srv.getsockname()[1], flush=True)
c, _ = srv.accept(); c.settimeout(10)
req = b""
while b"\r\n\r\n" not in req:
    req += c.recv(4096)
open(log, "wb").write(req)
def cmdline(pid):
    try:
        return open("/proc/%s/cmdline" % pid, "rb").read()
    except OSError:
        return b""
# screen.py is running now: its command line, as any user of the host would see it
open(log + ".argv", "wb").write(b"".join(a for a in map(cmdline, filter(str.isdigit, os.listdir("/proc"))) if b"screen.py\0http" in a))
key = [l.split(b":", 1)[1].strip() for l in req.split(b"\r\n") if l.lower().startswith(b"sec-websocket-key:")][0]
accept = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
head = b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n"
def frame(op, data, fin=True):
    n = len(data)
    h = bytes([(0x80 if fin else 0) | op]) + (bytes([n]) if n < 126 else b"\x7e" + struct.pack(">H", n))
    return h + data
def send(b):
    c.sendall(b); time.sleep(0.05)
def read(n):
    b = b""
    while len(b) < n:
        d = c.recv(n - len(b))
        if not d: raise SystemExit(0)
        b += d
    return b
def client_frame():
    a, b = read(2); n = b & 127
    if n == 126: n = struct.unpack(">H", read(2))[0]
    mask = read(4) if b & 128 else b""
    data = read(n)
    if mask: data = bytes(x ^ mask[i % 4] for i, x in enumerate(data))
    return a & 15, bool(b & 128), data
def close(code):
    send(frame(8, struct.pack(">H", code) + b"bye"))
if mode == "403":
    send(b"HTTP/1.1 403 ACCESS_DENIED\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}")
elif mode == "ready":  # the first frame in the same packet as the 101
    send(head + frame(1, b'{"type":"ready"}')); close(1000)
elif mode == "split":
    send(head); f = frame(1, b'{"type":"split"}')
    for i in (0, 1, 3): send(f[i:{0: 1, 1: 3, 3: None}[i]])
    close(1000)
elif mode == "two":
    send(head); send(frame(1, b'{"n":1}') + frame(1, b'{"n":2}')); close(1000)
elif mode == "long":
    send(head); f = frame(1, b'{"long":"' + b"x" * 300 + b'"}'); send(f[:3]); send(f[3:]); close(1000)
elif mode == "fragments":  # a ping between the two halves
    send(head); send(frame(1, b'{"frag":', False)); send(frame(9, b"mid")); send(frame(0, b'1}'))
    client_frame(); close(1000)
elif mode == "ping":
    send(head); send(frame(9, b"are-you-there"))
    op, masked, data = client_frame()
    send(frame(1, ("pong %d %d %s" % (op, masked, data.decode())).encode())); close(1000)
elif mode == "4401":
    send(head); close(4401)
elif mode == "drop":
    send(head + frame(1, b'{"type":"ready"}')); c.close()
EOF2
  screen() { # mode [host]: one server, one screen.py with the cookie on stdin; sets out and rc, the request is in $d/req
    mode=$1; : > "$d/port"; : > "$d/req"
    python3 -I "$d/server.py" "$mode" "$d/req" > "$d/port" 2> "$d/server.err" & spid=$!
    for _ in $(seq 1 100); do [ -s "$d/port" ] && break; sleep 0.05; done
    port=$(cat "$d/port")
    printf '%s\n' 'session=fake-screen-cookie' | timeout 8 python3 -I "$py" "http://${2:-127.0.0.1}:$port/v1/live" "https://localhost:18444" > "$d/out" 2> "$d/err"
    rc=$?; out=$(cat "$d/out")
    kill "$spid" 2> /dev/null; wait "$spid" 2> /dev/null
  }
  same() { [ "$out" = "$1" ]; }
  screen ready
  check "screen.py: a ready frame in the same packet as the 101, then closed 1000" same $'{"type":"ready"}\nclosed 1000'
  check "screen.py: the cookie and the Origin are in the handshake, the cookie in no argv" bash -c 'grep -q "^Cookie: session=fake-screen-cookie" "$1" && grep -q "^Origin: https://localhost:18444" "$1" && grep -q "^GET /v1/live HTTP/1.1" "$1" && grep -qa "screen.py" "$2" && ! grep -qa "fake-screen-cookie" "$2"' _ "$d/req" "$d/req.argv"
  screen split; check "screen.py: a frame split over several reads" same $'{"type":"split"}\nclosed 1000'
  screen two; check "screen.py: two frames in one read" same $'{"n":1}\n{"n":2}\nclosed 1000'
  screen long; check "screen.py: a payload over 125 bytes (16-bit length)" same "{\"long\":\"$(printf 'x%.0s' $(seq 1 300))\"}"$'\nclosed 1000'
  screen fragments; check "screen.py: a fragmented message, with a ping in the middle, is one line" same $'{"frag":1}\nclosed 1000'
  screen ping; check "screen.py: a ping gets a masked pong with the same payload" same $'pong 10 1 are-you-there\nclosed 1000'
  screen 403; check "screen.py: no 101: refused 403" same "refused 403"
  screen 4401; check "screen.py: the close code is printed (4401)" same "closed 4401"
  screen drop; check "screen.py: a dropped connection is closed 1006" same $'{"type":"ready"}\nclosed 1006'
  screen ready 127.0.0.2
  check "screen.py: another host is refused, nothing is sent to it" bash -c '[ "$1" = 2 ] && [ -z "$2" ] && [ ! -s "$3" ]' _ "$rc" "$out" "$d/req"
  check "screen.py: stops by itself after 15 minutes" grep -qE '^LIMIT_SECONDS = 15 \* 60' "$py"
}

# a terminal that goes away: runs a command on a pty and closes it once the fake stack is holding ($1/holding)
cat > "$TMP/hangup.py" <<'EOF2'
import os, pty, select, signal, sys, time
st, forward, cmd = sys.argv[1], sys.argv[2] == "hup", sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    for s in (signal.SIGHUP, signal.SIGPIPE):  # as a login shell has them
        signal.signal(s, signal.SIG_DFL)
    os.execvp(cmd[0], cmd)
deadline = time.monotonic() + 60
def late():
    if time.monotonic() > deadline:
        os.killpg(pid, signal.SIGKILL)
        sys.exit(1)
while not os.path.exists(st + "/holding"):
    late()
    if os.waitpid(pid, os.WNOHANG)[0]:
        sys.exit(1)
    if select.select([fd], [], [], 0.02)[0]:
        try:
            os.read(fd, 65536)
        except OSError:
            time.sleep(0.02)
os.close(fd)  # every write to the terminal now fails
if forward:  # the kernel signals the session leader only; a login shell passes HUP on to its jobs
    os.killpg(pid, signal.SIGHUP)
open(st + "/go", "w").close()
while not os.waitpid(pid, os.WNOHANG)[0]:
    late()
    time.sleep(0.02)
EOF2

if [ -z "${T59_TWIN:-}" ]; then echo "== screen.py"; screen_tests; fi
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
  out=$(T59_TWIN=1 T59_SH="$f" bash "$0" --no-twins 2>&1 | grep -m1 '^  FAIL')
  rm -f "$f"
  if [ -n "$out" ]; then echo "  ok   twin $name fails the suite (first:${out#  FAIL})" > "$res"; else echo "  FAIL twin $name passed the suite" > "$res"; fi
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
  twin restore-failure-hidden '/# MUT-restore-rc$/d'
  twin second-signal-cuts "/trap '' HUP INT QUIT TERM PIPE/d"
  twin quit-not-caught "s/^trap 'exit 130' HUP INT QUIT TERM/trap 'exit 130' HUP INT TERM/"
  twin cleanup-in-terminal '/# MUT-setsid$/d'
  twin loose-route-grep "s/grep -c '\"route\":\"\/v1\/me\",\"status\":401'/grep -c '\/v1\/me'/"
  twin no-since-copies 's/docker logs --since "\$since" "\$id" 2>&1 | grep -c .\"route/docker logs "$id" 2>\&1 | grep -c '"'"'"route/'
  twin int-test-pins 's/"x":10.1,"y":36.8/"x":10.05,"y":36.05/'
  twin env-user-port 's/^unset STAGING_USER HTTPS_PORT/BASIC_USER=${STAGING_USER:-gofast}; PORT=${HTTPS_PORT:-443}/;s/^BASIC_USER=gofast; PORT=443$/true/;/STAGING_USER=?\*) BASIC_USER/d;/HTTPS_PORT=\*) PORT/d'
  twin user-port-from-restic-env 's|^done < "\$STAGINGENV"|done < "\$SEC/restic.env"|'
  twin password-in-argv 's/-K - -b/-u "$BASIC_USER:$PW" -b/'
  twin events-not-read 's/row live events-on-screen 10 "\$n"/row live events-on-screen 10 10/'
  twin any-order-id 's/.*# MUT-orderid$/    grep . > \/dev\/null # MUT-orderid/'
  twin resync-not-needed 's/.*# MUT-resync$/  if true; then # MUT-resync/'
  twin live-redis-not-stopped '/# MUT-live-stop$/d'
  twin account-not-closed 's/.*# MUT-close-account$/  if false; then # MUT-close-account/'
  twin even-calls '/# MUT-thirdcall$/d'
  twin one-copy-enough 's/row live copies-that-took-them 2 "\$took"/row live copies-that-took-them 2 2/'
  twin errexit-in-cleanup '/# MUT-errexit$/d'
  twin exported '/# MUT-exported$/d'
  twin after-event-not-read 's/row live event-after-redis 1 "\$n"/row live event-after-redis 1 1/'
  twins_report
fi
echo "t59.test.sh: $pass passed, $fail failed"
[ "$fail" = 0 ]
