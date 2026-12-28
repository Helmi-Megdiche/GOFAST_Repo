#!/usr/bin/env bash
# T59 evidence on staging (H1, GH-235): "Une tâche est rejouée, deux copies de l'API tournent, puis Redis s'arrête
# -> Aucun doublon, les écrans restent à jour et aucune commande n'est perdue". Run ON the staging host, as root:
#   t59.sh --fake-data-only-confirmed
# Five phases, each prints TSV rows "phase, check, expected, got, result" (PASS or FAIL):
#   copies  two API containers answer through Caddy (two distinct container ids saw requests)
#   replay  10 orders, each sent twice with the same Idempotency-Key: one order per key, the customer's count moves by 10
#   worker  two workers, one SMS code: one outbox row closed after one attempt, the fake SMS sender got one message   (Task 2)
#   redis   Redis stopped for 30 s while orders are placed: no 5xx but 503, no order lost, none without a 2xx answer   (Task 3)
#   live    two API copies, a back-office screen on /v1/live (screen.py, python3): the event of each order, and again after Redis stops and returns
# Values come only from /opt/gofast/secrets/restic.env (guard, like the backup scripts), STAGING_USER, HTTPS_PORT and BACKOFFICE_PORT from staging.env, and the basic-auth password from
# /opt/gofast/secrets/staging-basic-password, which reaches curl through `-K -` (never argv, never a log).
# Exit codes: 0 every row passed   1 a row failed (or a step could not run)   2 refused (guard, flag, missing file or python3)
#             64 usage
# On ANY exit after the stack was touched, a trap puts it back: Redis up, one api, one worker, and says so on stderr; a dropped
# SSH session (HUP, a dead terminal) included.
# The screen is a temporary fake staff account (role agent, no password, one 15 minute session): the trap closes it too.
# The database is read by psql as postgres in a read-only session (no host port) and every order goes through the API. The only two
# direct writes are that account: written before the screen opens, closed in the trap.
# The fake customer is made through the API with the worker stopped (the code is read from the outbox, like smoke/seed.mjs).
# GOFAST_ROOT, T59_STOP_SECONDS, T59_INTERVAL and T59_WAIT (seconds, default 30, 2 and 20) exist for the tests.
set +x +a # no trace, and no variable exported by default
set -euo pipefail
# a name the caller exported stays exported when assigned here, and would carry our value into docker's or curl's environment
unset PW PASSWORD p SCREEN_COOKIE SCREEN_KEYS session value key keys reply code commands # MUT-exported

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=/dev/null  # ../lib/staging-only.sh, sourced at run time (CI runs shellcheck without -x)
. "$HERE/../lib/staging-only.sh"
# shellcheck source=/dev/null  # ../lib/backup-common.sh, sourced at run time (CI runs shellcheck without -x)
. "$HERE/../lib/backup-common.sh"

[ "$#" = 1 ] && [ "$1" = --fake-data-only-confirmed ] || { echo "usage: t59.sh --fake-data-only-confirmed" >&2; exit 64; }

umask 077
WORK=""; TOUCHED=0
ACCOUNT_OPEN=0; SCREEN_PID=""; SCREEN_KEYS=""; SCREEN_COOKIE=""; SCREEN_OUT=""; SCREENS=0; SAW=""; WHY=""
SCREEN_ID=5a0c0000-0000-4000-8000-000000000059 # reserved for this account (ZAP: 101, 2xx, 301; K6: 4xx)
SCREEN_NAME="T59 ecran"; SCREEN_EMAIL="t59.ecran@fastgo.example"
SESSION_MS=900000
fails=0

# ---- the screen's staff account: closed by the trap ----
redis() { gcompose exec -T redis redis-cli; }                                                   # commands on stdin, one per line
psql_write() { gcompose exec -T postgres psql -U postgres -d fastgo -v ON_ERROR_STOP=1 -AtqX; } # statements on stdin
stop_screen() {
  [ -n "$SCREEN_PID" ] || return 0
  kill "$SCREEN_PID" 2> /dev/null || true
  wait "$SCREEN_PID" 2> /dev/null || true
  SCREEN_PID=""
}
# shellcheck disable=SC2329  # runs through the EXIT trap
close_screen_account() { # sessions first (they are what still opens a door), then the account, as zap and k6 accounts.sh do
  local keys k commands="" reply out bad=0
  keys=$(echo "SMEMBERS sess-by:$SCREEN_ID" | redis) || bad=1
  for k in $keys $SCREEN_KEYS; do
    if [[ "$k" =~ ^sess:[A-Za-z0-9_-]{43}$ ]]; then commands="${commands}DEL $k"$'\n'; else bad=1; fi
  done
  reply=$(printf '%sDEL sess-by:%s\n' "$commands" "$SCREEN_ID" | redis) || bad=1
  if grep -qvxE '[0-9]+' <<< "$reply"; then bad=1; fi # redis-cli exits 0 on an error reply
  out=$(psql_write <<SQL
begin;
update core.accounts set status = 'closed', closed_at = coalesce(closed_at, now()), sessions_valid_from = now(), password_hash = null
 where id = '$SCREEN_ID' and role = 'agent' and full_name = '$SCREEN_NAME';
select 'left ' || count(*) from core.accounts where id = '$SCREEN_ID' and status <> 'closed';
commit;
SQL
  ) || bad=1
  grep -qx 'left 0' <<< "$out" || bad=1
  [ "$bad" = 0 ]
}

# ---- the restore trap: whatever happens after the stack was touched, one api, one worker, Redis up ----
# shellcheck disable=SC2329  # restore and cleanup run through the EXIT trap
restore() {
  gcompose up -d --no-build --no-recreate --wait --scale api=1 --scale worker=1 redis api worker # MUT-restore
}
# shellcheck disable=SC2329
cleanup() {
  local rc=$?
  # A dropped SSH session leaves a dead terminal: every write to it fails. No such failure may stop what follows.
  set +e; trap - ERR # MUT-errexit
  trap '' HUP INT QUIT TERM PIPE # a second Ctrl-C must not cut the restore
  # docker compose turns INT and TERM back on: a session of its own keeps the terminal's Ctrl-C away from it.
  docker() { setsid --wait docker "$@"; } # MUT-setsid
  trap - EXIT
  stop_screen
  if [ "$TOUCHED" = 1 ]; then
    echo "t59: putting the stack back: Redis up, api=1, worker=1" >&2
    restore > "$WORK/restore.log" 2>&1 # to a file: docker must not depend on the terminal
    local restored=$?
    cat "$WORK/restore.log" >&2
    if [ "$restored" != 0 ]; then
      echo "t59: RESTORE FAILED: look at 'docker compose -p $PROJECT ps' and fix it by hand" >&2
      if [ "$rc" = 0 ]; then rc=1; fi # MUT-restore-rc
    fi
  fi
  if [ "$ACCOUNT_OPEN" = 1 ]; then # MUT-close-account
    close_screen_account > "$WORK/close.log" 2>&1
    local closed=$?
    cat "$WORK/close.log" >&2
    if [ "$closed" != 0 ]; then
      echo "t59: THE SCREEN'S STAFF ACCOUNT IS STILL OPEN" >&2
      if [ "$rc" = 0 ]; then rc=1; fi
    fi
  fi
  [ -z "$WORK" ] || rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' HUP INT QUIT TERM
trap 'echo "t59: a command failed at line $LINENO" >&2' ERR

load_restic_env || exit 2
staging_only_guard "${STAGING_DOMAIN:-}" local # MUT-guard
command -v python3 > /dev/null 2>&1 || { echo "refused: python3 is missing (the screen of the live phase)" >&2; exit 2; }

PWFILE="$SEC/staging-basic-password"
[ -f "$PWFILE" ] || { echo "refused: $PWFILE is missing" >&2; exit 2; }
IFS= read -r PW < "$PWFILE" || true
[ -n "$PW" ] || { echo "refused: $PWFILE is empty" >&2; exit 2; }
# The user and the port come from staging.env, their source for deploy.sh (data, never sourced; the caller's environment
# never decides), else gofast and 443.
STAGINGENV="$SEC/staging.env"
[ -r "$STAGINGENV" ] || { echo "refused: $STAGINGENV is missing" >&2; exit 2; }
unset STAGING_USER HTTPS_PORT BACKOFFICE_PORT
BASIC_USER=gofast; PORT=443
BO_PORT=18444
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    STAGING_USER=?*) BASIC_USER=${line#*=} ;;
    HTTPS_PORT=*) PORT=${line#*=} ;;
    BACKOFFICE_PORT=?*) BO_PORT=${line#*=} ;;
  esac
done < "$STAGINGENV"
[[ "$BASIC_USER" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "refused: STAGING_USER in staging.env has an odd shape" >&2; exit 2; }
[[ "$PORT" =~ ^[0-9]{1,5}$ ]] || { echo "refused: HTTPS_PORT in staging.env must be a number" >&2; exit 2; }
[[ "$BO_PORT" =~ ^[0-9]{1,5}$ ]] || { echo "refused: BACKOFFICE_PORT in staging.env must be a number" >&2; exit 2; }
STOP_SECONDS="${T59_STOP_SECONDS:-30}"; INTERVAL="${T59_INTERVAL:-2}"; WAIT="${T59_WAIT:-20}"
[[ "$STOP_SECONDS" =~ ^[0-9]+$ && "$INTERVAL" =~ ^[0-9]+$ && "$WAIT" =~ ^[0-9]+$ ]] || { echo "refused: T59_STOP_SECONDS, T59_INTERVAL and T59_WAIT must be whole numbers" >&2; exit 2; }
BASE="https://$STAGING_DOMAIN:$PORT"
BO="https://localhost:$BO_PORT" # the back office's own door: staff are refused on the public host

WORK=$(mktemp -d "$ROOT/t59-tmp.XXXXXX")
JAR="$WORK/jar"

# Fake accounts of this proof (Tunisian format). Public values: this repo is public and staging holds fake data only.
PHONE="+21620000059"; PASSWORD="t59-fake-password-1"; NAME="Client T59"
[[ "$PHONE" =~ ^\+216[0-9]{8}$ ]] || exit 2 # the phone goes into SQL

# ---- output ----
printf 'phase\tcheck\texpected\tgot\tresult\n'
row() { # phase check expected got [verdict]: PASS when expected = got, unless a verdict is given
  local res=${5:-}
  if [ -z "$res" ]; then if [ "$3" = "$4" ]; then res=PASS; else res=FAIL; fi; fi
  if [ "$res" = FAIL ]; then fails=$((fails + 1)); fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$res"
}
stop_here() { # a step that later steps depend on has failed: say so, the trap restores, exit 1
  echo "t59: $1" >&2; exit 1
}

# ---- HTTP through Caddy: sets CODE, the body is in $WORK/body ----
curlcfg() { local p=${PW//\\/\\\\}; p=${p//\"/\\\"}; printf 'user = "%s:%s"\n' "$BASIC_USER" "$p"; }
api() { # method path [json-file] [idempotency-key]
  local args=(-s -o "$WORK/body" -w '%{http_code}' --max-time 20 -K - -b "$JAR" -c "$JAR" -X "$1"
    -H "Origin: https://$STAGING_DOMAIN" -H 'Accept: application/json')
  [ -z "${3:-}" ] || args+=(-H 'Content-Type: application/json' --data-binary "@$3")
  [ -z "${4:-}" ] || args+=(-H "Idempotency-Key: $4")
  : > "$WORK/body"
  CODE=$(curlcfg | curl "${args[@]}" "$BASE$2" 2> /dev/null) || true
  [[ "$CODE" =~ ^[0-9]{3}$ ]] || CODE=000
}
jfield() { # file key: the first string value of "key" in a JSON file
  grep -om1 "\"$2\":\"[^\"]*\"" "$1" | cut -d'"' -f4 || true
}
newkey() { cat /proc/sys/kernel/random/uuid; }

# ---- database, read only ----
sql() { # statement -> stdout, one row per line
  gcompose exec -T postgres psql -q -U postgres -d fastgo -v ON_ERROR_STOP=1 -At \
    -c 'set default_transaction_read_only = on' -c "$1"
}
orders_of() { # the number of orders of the fake customer (never a global count)
  sql "select count(*) from core.orders o join core.accounts a on a.id = o.owner_account_id where a.phone_e164 = '$PHONE'"
}

compose_up() { # api=N worker=M: only these two services are scaled, nothing is rebuilt or recreated
  TOUCHED=1
  gcompose up -d --no-build --no-recreate --wait --scale "api=$1" --scale "worker=$2" api worker >&2
}

# ---- the fake customer: sign in, else sign up with the worker stopped ----
write_json() { printf '%s' "$2" > "$1"; }
sign_in() {
  write_json "$WORK/in.json" "{\"identifier\":\"$PHONE\",\"password\":\"$PASSWORD\"}"
  api POST /v1/sessions "$WORK/in.json"
}
ensure_customer() {
  sign_in
  [ "$CODE" = 201 ] && return 0
  [ "$CODE" = 401 ] || stop_here "sign-in answered $CODE"
  compose_up 2 0 # the worker is stopped: the code stays in the outbox instead of going to the sender
  write_json "$WORK/pc.json" "{\"phone\":\"$PHONE\",\"purpose\":\"signUp\"}"
  api POST /v1/phone-checks "$WORK/pc.json"; [ "$CODE" = 202 ] || stop_here "phone check answered $CODE"
  local code
  code=$(sql "select payload->>'code' from core.outbox where topic = 'sms.code' and processed_at is null and payload->>'phone' = '$PHONE' and payload->>'purpose' = 'signUp' order by created_at desc limit 1")
  [[ "$code" =~ ^[0-9]+$ ]] || stop_here "no code waits in the outbox for the fake customer"
  write_json "$WORK/vf.json" "{\"phone\":\"$PHONE\",\"purpose\":\"signUp\",\"code\":\"$code\"}"
  api POST /v1/phone-checks/verify "$WORK/vf.json"; [ "$CODE" = 200 ] || stop_here "verify answered $CODE"
  local check; check=$(jfield "$WORK/body" phone_check_id)
  write_json "$WORK/su.json" "{\"kind\":\"customer\",\"name\":\"$NAME\",\"phone\":\"$PHONE\",\"phone_check_id\":\"$check\",\"password\":\"$PASSWORD\",\"locale\":\"fr\",\"terms_accepted\":true}"
  api POST /v1/accounts "$WORK/su.json"; [ "$CODE" = 201 ] || stop_here "sign-up answered $CODE"
  compose_up 2 1
}

# Pins: staging holds only the Grand Tunis zones (apps/api/migrations/0009_zones_grand_tunis.sql), the int-test squares near
# 10.05/36.05 are outside them (R201). Departure 10.1/36.8 is the pin of the web tests (pricing.test.ts) and lies inside a 0009
# zone; arrival 10.17/36.87 lies inside another one (both checked point-in-polygon against the migration's GeoJSON).
# ---- an order, as the order form sends it (body shapes of apps/api/src/int/orders.api.int.test.ts; the pins are NOT its squares) ----
quote_and_body() { # writes $WORK/order.json from a fresh quote; sets CODE of the quote
  write_json "$WORK/q.json" '{"service":"standard","parcel_type":"small","parcels":[{"weight_g":1000}],"departure":{"text":"12 Rue du Test","pin":{"x":10.1,"y":36.8}},"arrival":{"text":"34 Avenue du Test","pin":{"x":10.17,"y":36.87}}}'
  api POST /v1/quotes "$WORK/q.json"
  [ "$CODE" = 201 ] || return 0
  local id total; id=$(jfield "$WORK/body" id)
  total=$(grep -om1 '"total_millimes":[0-9]*' "$WORK/body" | cut -d: -f2 || true)
  [ -n "$id" ] && [ -n "$total" ] || { CODE=000; return 0; }
  order_body_for "$id" "$total" "$WORK/order.json"
}
order_body_for() { # quote-id total file
  local s e; s=$(date -u -d '+24 hours' +%Y-%m-%dT%H:%M:%S.000Z); e=$(date -u -d '+26 hours' +%Y-%m-%dT%H:%M:%S.000Z)
  write_json "$3" "{\"quote_id\":\"$1\",\"accepted_total_millimes\":$2,\"sender\":{\"name\":\"Expediteur T59\",\"phone\":\"$PHONE\",\"address\":{\"text\":\"12 Rue du Test\",\"pin\":{\"x\":10.1,\"y\":36.8}},\"slot\":{\"start_at\":\"$s\",\"end_at\":\"$e\"}},\"recipient\":{\"name\":\"Destinataire T59\",\"phone\":\"+21620999001\",\"address\":{\"text\":\"34 Avenue du Test\",\"pin\":{\"x\":10.17,\"y\":36.87}},\"instructions\":\"\",\"sms_locale\":\"fr\",\"save\":false},\"parcel\":{\"type\":\"small\",\"parcels\":[{\"weight_g\":1000}],\"content\":\"Documents\",\"fragile\":false,\"packaging\":false},\"service\":{\"code\":\"standard\"},\"payment_mode\":\"cashPickup\",\"terms_accepted\":true}"
}

list_has() { # order id: the customer's list (newest first) holds it
  api GET "/v1/orders?limit=20"
  [ "$CODE" = 200 ] && grep -q "\"$1\"" "$WORK/body"
}

# ---- fake data: nothing marks a fake account in the database, so the operator confirms it (the flag) ----
# [À FIXER] (plan): nothing marks the smoke or fake accounts (seed.mjs only uses the +21620/+21621 phone ranges), so the
# flag stands in for "core.orders holds fake data only"; GOFAST_ENV=staging is already enforced by the guard.

# ================= phase 1: two API copies =================
phase_copies() {
  compose_up 2 1
  local ids n id since before after total=0 seen=0 bad=0 i
  ids=$(gcompose ps -q api | sort -u)
  n=$(printf '%s\n' "$ids" | grep -c . || true)
  row copies api-containers 2 "$n"
  [ "$n" = 2 ] || stop_here "need two api containers to go on"
  # /v1/me without a session (401): the container healthchecks hit /v1/health every 5 s, so health lines say nothing about Caddy.
  # The request log line (apps/api/src/http/request-log.ts) is JSON: ..."route":"/v1/me","status":401,... Only this route with
  # this status counts, and only lines logged since just before the 40 calls.
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  for ((i = 0; i < 40; i++)); do
    api GET /v1/me; [ "$CODE" = 401 ] || bad=$((bad + 1))
  done
  row copies answers-401 40 "$((40 - bad))"
  for id in $ids; do
    after=$(docker logs --since "$since" "$id" 2>&1 | grep -c '"route":"/v1/me","status":401' || true)
    total=$((total + after))
    [ "$after" -gt 0 ] && seen=$((seen + 1))
  done
  row copies containers-that-answered 2 "$seen"
  row copies requests-in-the-logs 40 "$total" "$([ "$total" -ge 40 ] && echo PASS || echo FAIL)"
}

# ================= phase 2: idempotent replays =================
phase_replay() {
  ensure_customer
  local before after i key id1 id2 same=0 ok201=0 last=""
  before=$(orders_of)
  for ((i = 0; i < 10; i++)); do
    quote_and_body; [ "$CODE" = 201 ] || stop_here "quote answered $CODE"
    key=$(newkey)
    api POST /v1/orders "$WORK/order.json" "$key"; [ "$CODE" = 201 ] && ok201=$((ok201 + 1)); id1=$(jfield "$WORK/body" id)
    api POST /v1/orders "$WORK/order.json" "$key"; [ "$CODE" = 201 ] && ok201=$((ok201 + 1)); id2=$(jfield "$WORK/body" id)
    if [ -n "$id1" ] && [ "$id1" = "$id2" ]; then same=$((same + 1)); fi
    last=$id1
  done
  LAST_ORDER=$last
  after=$(orders_of)
  row replay answers-201 20 "$ok201"
  row replay same-order-id-per-key 10 "$same"
  row replay orders-delta 10 "$((after - before))"
  if [ -n "$last" ] && list_has "$last"; then row replay list-after-phase "last order listed" "last order listed"
  else row replay list-after-phase "last order listed" "missing ($CODE)"; fi
}

# ================= phase 3: one SMS job, two workers racing for the row =================
# The replay proof is `for update skip locked` in outbox-worker.ts: with two workers polling every 2 s, one outbox row is
# taken by one of them only. This phase never writes the database and never resets a row: it reads the row the sign-up phone
# check made (found by id: a closed row has an empty payload, no phone), and the sender's own log. The sender is the
# FakeSmsSender (SMS_PROVIDER=fake; with textbee too, an unlisted phone goes to it): it logs "sms to <masked phone>" and sends nothing.
PHONE3="+21620000058"
phase_worker() {
  compose_up 2 2
  local ids n since before after new count="" got="n/a" sender=0 id i
  ids=$(gcompose ps -q worker | sort -u)
  n=$(printf '%s\n' "$ids" | grep -c . || true)
  row worker worker-containers 2 "$n"
  [ "$n" = 2 ] || stop_here "need two worker containers to go on"
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  before=$(sql "select id from core.outbox where topic = 'sms.code' order by id")
  write_json "$WORK/pc3.json" "{\"phone\":\"$PHONE3\",\"purpose\":\"signUp\"}"
  api POST /v1/phone-checks "$WORK/pc3.json"
  [ "$CODE" = 202 ] || stop_here "the phone check of the worker phase answered $CODE"
  for ((i = 0; i <= WAIT; i++)); do
    after=$(sql "select id from core.outbox where topic = 'sms.code' order by id")
    new=$(comm -13 <(printf '%s\n' "$before" | sort) <(printf '%s\n' "$after" | sort))
    count=$(printf '%s\n' "$new" | grep -c . || true)
    if [ "$count" = 1 ]; then
      got=$(sql "select o.attempts, (o.processed_at is not null) from core.outbox o where o.id in ('$new')")
      [ "$got" = '1|t' ] && break
    fi
    [ "$i" = "$WAIT" ] || sleep 1
  done
  row worker new-outbox-rows 1 "$count"
  row worker closed-after-one-attempt '1|t' "$got" # attempts and processed_at: the row was taken, once; an open row is never a pass
  for id in $ids; do
    sender=$((sender + $(docker logs --since "$since" "$id" 2>&1 | grep -cE 'sms to \+216 20 [^ ]+ 058' || true)))
  done
  row worker sender-messages 1 "$sender"
  if list_has "$LAST_ORDER"; then row worker list-after-phase "last order listed" "last order listed"
  else row worker list-after-phase "last order listed" "missing ($CODE)"; fi
}

# ================= phase 4: Redis stops =================
# Sessions and rate limits live in Redis; the orders are in PostgreSQL. With Redis stopped for STOP_SECONDS an order call may
# answer 201 (the order exists once), 401 or 503; any other answer (a 500, no answer, a 429) is a FAIL. After the restart:
# every 201 id is in the database exactly once, the customer has no order more than the 201s explain, and /v1/me answers 200
# (sessions survived) or 401 (sessions lost with Redis): both are allowed, the row says which.
phase_redis() {
  ensure_customer
  local n i key before after code oc="" mc="" bad_o=0 bad_m=0 n201=0 ids="" id dbn me="" t
  declare -A ocount=() mcount=()
  n=$((STOP_SECONDS / (INTERVAL > 0 ? INTERVAL : 1)))
  for ((i = 0; i < n; i++)); do # the quotes first: the calls during the stop are only the order and /v1/me
    quote_and_body; [ "$CODE" = 201 ] || stop_here "quote answered $CODE"
    cp "$WORK/order.json" "$WORK/o$i.json"
  done
  before=$(orders_of)
  TOUCHED=1
  gcompose stop redis >&2
  for ((i = 0; i < n; i++)); do
    key=$(newkey)
    api POST /v1/orders "$WORK/o$i.json" "$key"; code=$CODE
    ocount[$code]=$(( ${ocount[$code]:-0} + 1 ))
    case "$code" in 201) id=$(jfield "$WORK/body" id); ids="$ids$id"$'\n'; n201=$((n201 + 1)) ;; 401 | 503) ;; *) bad_o=$((bad_o + 1)) ;; esac # MUT-allowed
    api GET /v1/me
    mcount[$CODE]=$(( ${mcount[$CODE]:-0} + 1 ))
    case "$CODE" in 200 | 401 | 503) ;; *) bad_m=$((bad_m + 1)) ;; esac
    [ "$INTERVAL" = 0 ] || sleep "$INTERVAL"
  done
  gcompose up -d --no-build --no-recreate --wait redis >&2 # MUT-wait
  after=$(orders_of)
  oc=$(for t in "${!ocount[@]}"; do printf '%sx%s\n' "$t" "${ocount[$t]}"; done | sort | tr '\n' ' ' | sed 's/ $//')
  mc=$(for t in "${!mcount[@]}"; do printf '%sx%s\n' "$t" "${mcount[$t]}"; done | sort | tr '\n' ' ' | sed 's/ $//')
  row redis order-answers "201, 401 or 503 only" "$oc" "$([ "$bad_o" = 0 ] && echo PASS || echo FAIL)"
  row redis me-answers "200, 401 or 503 only" "$mc" "$([ "$bad_m" = 0 ] && echo PASS || echo FAIL)"
  # every 201 order exists once (ids are checked for their shape before they go into SQL)
  local list="" distinct
  for id in $ids; do [[ "$id" =~ ^[0-9a-f-]{36}$ ]] && list="$list${list:+,}'$id'"; done
  distinct=$(printf '%s' "$ids" | sort -u | grep -c . || true)
  if [ -n "$list" ]; then dbn=$(sql "select count(*) from core.orders where id in ($list)"); else dbn=0; fi
  row redis orders-2xx-in-db "$n201" "$dbn" "$([ "$dbn" = "$n201" ] && [ "$distinct" = "$n201" ] && echo PASS || echo FAIL)"
  row redis orders-without-2xx-answer "$n201" "$((after - before))" # the customer's count moved by exactly the 201s
  # sessions after the restart: wait for the api to talk to Redis again, then say which
  for ((i = 0; i <= WAIT; i++)); do
    api GET /v1/me
    case "$CODE" in 200) me="200 (sessions kept)"; break ;; 401) me="401 (sessions lost with Redis)"; break ;; esac
    [ "$i" = "$WAIT" ] || sleep 1
  done
  [ -n "$me" ] || me="$CODE"
  row redis me-after-restart "200 or 401" "$me" "$([[ "$me" == 200* || "$me" == 401* ]] && echo PASS || echo FAIL)"
  [ "$CODE" = 200 ] || sign_in
  local last; last=$(printf '%s' "$ids" | tail -1); [ -n "$last" ] || last=$LAST_ORDER
  if list_has "$last"; then row redis list-after-phase "last order listed" "last order listed"
  else row redis list-after-phase "last order listed" "missing ($CODE)"; fi
}

# ================= phase 5: a back-office screen stays up to date =================
# `order.status` goes to staff roles only, so the screen is a back-office one. Staging refuses staff on the public host, so it
# uses the back office's own door on this host: no basic-auth password goes there, and its certificate is Caddy's own.
# The screen is screen.py, not curl: the gateway cuts a client that does not answer its pings.
bo_api() { # path: a GET with the screen's cookie (through -K -, never argv); sets CODE, the body is in $WORK/body
  : > "$WORK/body"
  CODE=$(printf 'cookie = "%s"\n' "$SCREEN_COOKIE" |
    curl -s -k -o "$WORK/body" -w '%{http_code}' --max-time 20 -K - -H "Origin: $BO" -H 'Accept: application/json' "$BO$1" 2> /dev/null) || true
  [[ "$CODE" =~ ^[0-9]{3}$ ]] || CODE=000
}
b64url() { base64 | tr '+/' '-_' | tr -d '=\n'; }
new_session() { # valid-from: a fixed session in Redis, written as k6/accounts.sh does; sets SCREEN_COOKIE
  local session key now value reply
  session=$(head -c 32 /dev/urandom | b64url)
  key="sess:$(printf '%s' "$session" | openssl dgst -sha256 -binary | b64url)"
  now=$(date +%s%3N)
  # fixed: the api never lengthens it, so it ends by itself even if the trap never runs
  value="{\"accountId\":\"$SCREEN_ID\",\"createdAt\":$now,\"lastRefresh\":$now,\"fixed\":true,\"validFrom\":\"$1\"}"
  SCREEN_KEYS="$SCREEN_KEYS $key"
  SCREEN_COOKIE="$COOKIE=$session"
  reply=$(printf "SET %s '%s' PX %s\nSADD sess-by:%s %s\nPEXPIRE sess-by:%s %s\n" \
    "$key" "$value" "$SESSION_MS" "$SCREEN_ID" "$key" "$SCREEN_ID" "$SESSION_MS" | redis) || true
  grep -qx OK <<< "$reply" || { WHY="redis did not take the session"; return 1; } # redis-cli exits 0 on an error reply
}
make_screen_account() { # the account and its first session; on failure WHY says which step
  local others env_of_api out ours
  ours="kind = 'staff' and role = 'agent' and full_name = '$SCREEN_NAME' and email = '$SCREEN_EMAIL'"
  # read first: a row that is not ours is never written, and its sessions never deleted
  others=$(sql "select count(*) from core.accounts where id = '$SCREEN_ID' and not coalesce($ours, false)") || others=""
  [ "$others" = 0 ] || { WHY="reserved id not free"; return 1; }
  env_of_api=$(gcompose exec -T api printenv NODE_ENV < /dev/null) || { WHY="api environment not read"; return 1; }
  COOKIE=session; [ "$env_of_api" != production ] || COOKIE=__Host-session
  ACCOUNT_OPEN=1 # before the first write: from here the trap closes it
  out=$(psql_write <<SQL
begin;
do \$\$ begin
  if exists (select 1 from core.accounts where id = '$SCREEN_ID' and not coalesce($ours, false))
  then raise exception 't59: a row on the reserved id is not ours'; end if;
end \$\$;
insert into core.accounts (id, kind, role, full_name, email, sessions_valid_from) values
('$SCREEN_ID', 'staff', 'agent', '$SCREEN_NAME', '$SCREEN_EMAIL', now())
on conflict (id) do update set sessions_valid_from = excluded.sessions_valid_from, password_hash = null, status = 'active', closed_at = null;
select 'valid ' || s.valid_from from core.session_account('$SCREEN_ID') s;
commit;
SQL
  ) || { WHY="account not written"; return 1; }
  VALID_FROM=$(sed -n 's/^valid //p' <<< "$out")
  [ -n "$VALID_FROM" ] || { WHY="no session facts"; return 1; }
  new_session "$VALID_FROM"
}
start_screen() { # sets SAW: "ready", or what came instead
  local i
  SCREENS=$((SCREENS + 1)); SCREEN_OUT="$WORK/screen$SCREENS"; : > "$SCREEN_OUT"
  python3 "$HERE/screen.py" "$BO/v1/live" "$BO" < <(printf '%s\n' "$SCREEN_COOKIE") > "$SCREEN_OUT" &
  SCREEN_PID=$!
  for ((i = 0; i <= WAIT * 5; i++)); do
    [ ! -s "$SCREEN_OUT" ] || break
    sleep 0.2
  done
  SAW=$(head -n 1 "$SCREEN_OUT")
  case "$SAW" in *'"type":"ready"'*) SAW=ready ;; "") SAW="nothing within $WAIT s" ;; esac
}
screen_closed() { grep -q '^closed ' "$SCREEN_OUT"; }
has_event() { # order id: the screen got its order.status event
  grep -F '"type":"event"' "$SCREEN_OUT" | grep -F '"name":"order.status"' |
    grep -F "\"order_id\":\"$1\"" > /dev/null # MUT-orderid
}
wait_events() { # order ids: sets SEEN, the number of them on the screen, waiting WAIT seconds at most for all
  local i id
  for ((i = 0; i <= WAIT * 5; i++)); do
    SEEN=0
    for id in "$@"; do if has_event "$id"; then SEEN=$((SEEN + 1)); fi; done
    if [ "$SEEN" = "$#" ] || screen_closed; then break; fi
    sleep 0.2
  done
}
list_row() { # check order-id: the screen reads again by REST, as an agent
  bo_api "/v1/orders?limit=20"
  if [ -n "$2" ] && [ "$CODE" = 200 ] && grep -qF "\"$2\"" "$WORK/body"; then row live "$1" "last order listed" "last order listed"
  else row live "$1" "last order listed" "missing ($CODE)"; fi
}
phase_live() {
  local i id since took=0 n last="" mark pause after="" want="resync or signed in again" verdict=FAIL
  local ids=()
  compose_up 2 1
  if make_screen_account; then start_screen; else SAW=$WHY; fi
  row live screen-open ready "$SAW"
  [ "$SAW" = ready ] || stop_here "the screen is not open"

  ensure_customer
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  for ((i = 0; i < 10; i++)); do
    quote_and_body
    [ "$CODE" = 201 ] || { row live orders-placed 10 "${#ids[@]}"; stop_here "quote answered $CODE"; }
    api POST /v1/orders "$WORK/order.json" "$(newkey)"
    if [ "$CODE" = 201 ]; then last=$(jfield "$WORK/body" id); ids+=("$last"); fi
    api GET /v1/me # a third call: the copies take turns, so with a quote and an order each time one copy would take every order # MUT-thirdcall
  done
  row live orders-placed 10 "${#ids[@]}"
  for id in $(gcompose ps -q api | sort -u); do
    n=$(docker logs --since "$since" "$id" 2>&1 | grep -c '"method":"POST","route":"/v1/orders","status":201' || true)
    if [ "$n" -gt 0 ]; then took=$((took + 1)); fi
  done
  row live copies-that-took-them 2 "$took"
  wait_events "${ids[@]}"
  n=$SEEN
  row live events-on-screen 10 "$n"
  list_row screen-list "$last"

  # Redis stops and returns: the same socket gets a `resync`. Its session is in Redis too, and may be lost with it.
  mark=$(wc -l < "$SCREEN_OUT")
  gcompose stop redis >&2 || { row live screen-after-redis "$want" "redis did not stop"; stop_here "redis did not stop"; } # MUT-live-stop
  pause=$((INTERVAL < 3 ? INTERVAL : 3))
  [ "$pause" = 0 ] || sleep "$pause"
  gcompose up -d --no-build --no-recreate --wait redis >&2 || { row live screen-after-redis "$want" "redis did not come back"; stop_here "redis did not come back"; }
  for ((i = 0; i <= WAIT * 5; i++)); do # until the api talks to Redis again
    bo_api /v1/me
    case "$CODE" in 200 | 401) break ;; esac
    sleep 0.2
  done
  case "$CODE" in
    200)
      for ((i = 0; i <= WAIT * 5; i++)); do
        if tail -n "+$((mark + 1))" "$SCREEN_OUT" | grep -F '"type":"resync"' > /dev/null || screen_closed; then break; fi
        sleep 0.2
      done
      if tail -n "+$((mark + 1))" "$SCREEN_OUT" | grep -F '"type":"resync"' > /dev/null && ! screen_closed; then # MUT-resync
        after="resync, same connection"; verdict=PASS
      else
        after=$(grep '^closed ' "$SCREEN_OUT" || true)
        [ -n "$after" ] || after="no resync within $WAIT s"
      fi ;;
    401) # the session is really gone: sign in again, a new screen
      stop_screen
      if new_session "$VALID_FROM"; then start_screen; else SAW=$WHY; fi
      if [ "$SAW" = ready ]; then after="signed in again"; verdict=PASS; else after="session lost, then: $SAW"; fi ;;
    *) after="GET /v1/me answered $CODE" ;;
  esac
  row live screen-after-redis "$want" "$after" "$verdict"

  api GET /v1/me
  [ "$CODE" = 200 ] || ensure_customer
  quote_and_body
  [ "$CODE" = 201 ] || { row live event-after-redis 1 0; stop_here "quote answered $CODE"; }
  api POST /v1/orders "$WORK/order.json" "$(newkey)"
  last=""; [ "$CODE" != 201 ] || last=$(jfield "$WORK/body" id)
  n=0
  if [ -n "$last" ]; then wait_events "$last"; n=$SEEN; fi
  row live event-after-redis 1 "$n"
  list_row list-after-redis "$last"
  stop_screen
}

phase_copies
phase_replay
phase_worker
phase_redis
phase_live

[ "$fails" = 0 ] || exit 1
exit 0
