#!/usr/bin/env bash
# T59 evidence on staging (H1, GH-235): "Une tâche est rejouée, deux copies de l'API tournent, puis Redis s'arrête
# -> Aucun doublon, les écrans restent à jour et aucune commande n'est perdue". Run ON the staging host, as root:
#   t59.sh --fake-data-only-confirmed
# Four phases, each prints TSV rows "phase, check, expected, got, result" (PASS, FAIL, SKIP or INFO):
#   copies  two API containers answer through Caddy (two distinct container ids saw requests)
#   replay  10 orders, each sent twice with the same Idempotency-Key: one order per key, the customer's count moves by 10
#   worker  two workers, one SMS code: one outbox row closed after one attempt, the fake SMS sender got one message   (Task 2)
#   redis   Redis stopped for 30 s while orders are placed: no 5xx but 503, no order lost, none without a 2xx answer   (Task 3)
# Values come only from /opt/gofast/secrets/restic.env (guard, like the backup scripts), STAGING_USER and HTTPS_PORT from staging.env, and the basic-auth password from
# /opt/gofast/secrets/staging-basic-password, which reaches curl through `-K -` (never argv, never a log).
# Exit codes: 0 every row passed   1 a row failed (or a step could not run)   2 refused (guard, flag, missing file)
#             3 no row failed but a row was skipped (the live screens, phase 2d: a SKIP is never a pass)   64 usage
# On ANY exit after the stack was touched, a trap puts it back: Redis up, one api, one worker, and says so on stderr.
# The database is only read (psql as postgres in a read-only session, no host port); every write goes through the API.
# The fake customer is made through the API with the worker stopped (the code is read from the outbox, like smoke/seed.mjs).
# GOFAST_ROOT, T59_STOP_SECONDS, T59_INTERVAL and T59_WAIT (seconds, default 30, 2 and 20) exist for the tests.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=/dev/null  # ../lib/staging-only.sh, sourced at run time (CI runs shellcheck without -x)
. "$HERE/../lib/staging-only.sh"
# shellcheck source=/dev/null  # ../lib/backup-common.sh, sourced at run time (CI runs shellcheck without -x)
. "$HERE/../lib/backup-common.sh"

[ "$#" = 1 ] && [ "$1" = --fake-data-only-confirmed ] || { echo "usage: t59.sh --fake-data-only-confirmed" >&2; exit 64; }

umask 077
WORK=""; TOUCHED=0
fails=0; skips=0

# ---- the restore trap: whatever happens after the stack was touched, one api, one worker, Redis up ----
# shellcheck disable=SC2329  # restore and cleanup run through the EXIT trap
restore() {
  gcompose up -d --no-build --no-recreate --wait --scale api=1 --scale worker=1 redis api worker # MUT-restore
}
# shellcheck disable=SC2329
cleanup() {
  local rc=$?
  trap '' INT TERM # a second Ctrl-C must not cut the restore
  trap - EXIT
  if [ "$TOUCHED" = 1 ]; then
    echo "t59: putting the stack back: Redis up, api=1, worker=1" >&2
    if ! restore >&2; then
      echo "t59: RESTORE FAILED: look at 'docker compose -p $PROJECT ps' and fix it by hand" >&2
      if [ "$rc" = 0 ] || [ "$rc" = 3 ]; then rc=1; fi # a skipped row (3) does not hide a stack left broken
    fi
  fi
  [ -z "$WORK" ] || rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
trap 'echo "t59: a command failed at line $LINENO" >&2' ERR

load_restic_env || exit 2
staging_only_guard "${STAGING_DOMAIN:-}" local # MUT-guard

PWFILE="$SEC/staging-basic-password"
[ -f "$PWFILE" ] || { echo "refused: $PWFILE is missing" >&2; exit 2; }
IFS= read -r PW < "$PWFILE" || true
[ -n "$PW" ] || { echo "refused: $PWFILE is empty" >&2; exit 2; }
# The user and the port come from staging.env, their source for deploy.sh (data, never sourced; the caller's environment
# never decides), else gofast and 443.
STAGINGENV="$SEC/staging.env"
[ -r "$STAGINGENV" ] || { echo "refused: $STAGINGENV is missing" >&2; exit 2; }
unset STAGING_USER HTTPS_PORT
BASIC_USER=gofast; PORT=443
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    STAGING_USER=?*) BASIC_USER=${line#*=} ;;
    HTTPS_PORT=*) PORT=${line#*=} ;;
  esac
done < "$STAGINGENV"
[[ "$BASIC_USER" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "refused: STAGING_USER in staging.env has an odd shape" >&2; exit 2; }
[[ "$PORT" =~ ^[0-9]{1,5}$ ]] || { echo "refused: HTTPS_PORT in staging.env must be a number" >&2; exit 2; }
STOP_SECONDS="${T59_STOP_SECONDS:-30}"; INTERVAL="${T59_INTERVAL:-2}"; WAIT="${T59_WAIT:-20}"
[[ "$STOP_SECONDS" =~ ^[0-9]+$ && "$INTERVAL" =~ ^[0-9]+$ && "$WAIT" =~ ^[0-9]+$ ]] || { echo "refused: T59_STOP_SECONDS, T59_INTERVAL and T59_WAIT must be whole numbers" >&2; exit 2; }
BASE="https://$STAGING_DOMAIN:$PORT"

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
  case "$res" in FAIL) fails=$((fails + 1)) ;; SKIP*) skips=$((skips + 1)) ;; esac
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
  row copies requests-logged-by-both 40 "$total" "$([ "$total" -ge 40 ] && echo PASS || echo FAIL)"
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
# FakeSmsSender (SMS_PROVIDER=fake, the only provider): it logs "sms to <masked phone>" and sends nothing.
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

phase_copies
phase_replay
phase_worker
phase_redis

# the live screens (WebSocket /v1/live) are phase 2d: nothing to prove yet, never a pass
row live screens-update-live "ws updates" "not built (phase 2d)" "SKIP (phase 2d: no /v1/live route yet)"

[ "$fails" = 0 ] || exit 1
[ "$skips" = 0 ] || exit 3
exit 0
