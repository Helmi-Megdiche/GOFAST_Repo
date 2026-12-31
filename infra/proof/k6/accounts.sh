#!/usr/bin/env bash
# The fake accounts of the load test (ZC5, #235): 20 customers and one agent, no password, one session each written into Redis.
#   accounts.sh on staging|local | load.sh staging|local ...      then, always:      accounts.sh off staging|local
# staging: run ON the server as root. local: the smoke stack. `on` prints "name<TAB>kind<TAB>value" lines, never on a terminal.
# `on` refuses unless nothing it makes can be sent or offered to anyone. `off` fails (1) on an open order or a sender that is real.
# Exit codes: 0 done   1 a step failed, or `off` found something   2 refused   64 usage
set +x
set -euo pipefail
unset PW ca commands value SESSION # a name the caller exported would carry our value into docker's environment: MUT-exported
umask 077

case "$#:${1:-}:${2:-}" in 2:on:staging | 2:on:local | 2:off:staging | 2:off:local) ;; *) echo "usage: accounts.sh on|off staging|local" >&2; exit 64 ;; esac
CMD=$1; WHERE=$2
export PROOF_NAME=k6
if [ "$CMD" = on ] && [ -t 1 ]; then echo "k6: refused: stdout is a terminal, pipe it into load.sh" >&2; exit 2; fi # MUT-tty

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=/dev/null  # sourced at run time (CI runs shellcheck without -x)
. "$HERE/../zap/targets.sh"

if [ "$WHERE" = local ]; then
  zap_local_checks # MUT-localcheck
  compose() { zap_local_compose "$@"; }
else
  # shellcheck source=/dev/null
  . "$HERE/../lib/backup-common.sh"
  load_restic_env || exit 2
  staging_only_guard "${STAGING_DOMAIN:-}" local # MUT-guard
  compose() { gcompose "$@"; }
fi
sql() { compose exec -T postgres psql -U postgres -d fastgo -v ON_ERROR_STOP=1 -AtqX; } # statements on stdin
redis() { compose exec -T redis redis-cli; }                                           # commands on stdin, one per line

CUSTOMERS=20
TTL_MS=14400000
AGENT=5a0c0000-0000-4000-8000-000000000451
ZAP_KEY=5a0c0000-0000-4000-8000-000000000301
declare -A ID=()
NAMES=()
wanted="('$AGENT'::uuid,'agent')"
for ((n = 1; n <= CUSTOMERS; n++)); do
  name=$(printf 'customer%02d' "$n"); NAMES+=("$name")
  ID[$name]=$(printf '5a0c0000-0000-4000-8000-%012d' $((400 + n)))
  wanted="$wanted,('${ID[$name]}'::uuid,'individual')"
done
ID[agent]=$AGENT; NAMES+=(agent)
ids="select id from (values $wanted) w(id, role)"

# Nothing a test order writes may reach a real person. Prints the NAME of a variable that is not safe, never its value.
senders_fake() {
  local service out line name value services=(api)
  [ "$WHERE" != staging ] || services+=(worker) # MUT-worker
  for service in "${services[@]}"; do
    if [ "$service" = worker ]; then
      out=$(compose ps --status running --services < /dev/null 2> /dev/null) || { echo "cannot ask docker which services run"; return 1; }
      grep -qx worker <<< "$out" || { echo "the worker is not running"; return 1; } # MUT-running
    fi
    # shellcheck disable=SC2016  # expands in the container
    out=$(compose exec -T "$service" sh -c 'env | grep -E "^([A-Za-z0-9_]*_PROVIDER|TTN_MODE|NODE_ENV)="; echo END' < /dev/null 2> /dev/null) ||
      { echo "no answer from the $service container"; return 1; }
    if [ "${out##*$'\n'}" != END ] || ! grep -q '^NODE_ENV=' <<< "$out"; then echo "no answer from the $service container"; return 1; fi # MUT-answer
    while IFS= read -r line; do
      name=${line%%=*}; value=${line#*=}
      case "$name" in
        *_PROVIDER) case "$value" in '' | fake | off) ;; *) echo "$name of $service is not fake"; return 1 ;; esac ;; # MUT-provider
        TTN_MODE) case "$value" in '' | off | fake) ;; *) echo "$name of $service is not off"; return 1 ;; esac ;; # MUT-ttn
        NODE_ENV) if [ "$WHERE" = staging ] && [ "${value,,}" = production ]; then echo "$name of $service is production"; return 1; fi ;; # MUT-prod
      esac
    done <<< "$out"
  done
}

if [ "$CMD" = off ]; then
  # sessions first: they are what still opens a door
  keys=$(for r in "${NAMES[@]}"; do echo "SMEMBERS sess-by:${ID[$r]}"; done | redis)
  {
    for k in $keys; do if [[ "$k" =~ ^sess:[A-Za-z0-9_-]{43}$ ]]; then echo "DEL $k"; fi; done
    for r in "${NAMES[@]}"; do echo "DEL sess-by:${ID[$r]}"; done
  } | redis > /dev/null # MUT-sessions
  out=$(sql <<SQL
begin;
select 'open ' || count(*) from core.accounts a join (values $wanted) w(id, role) on a.id = w.id and a.role = w.role
 where a.status = 'active' and a.full_name like 'K6 %';
select 'orders ' || count(*) from core.orders where owner_account_id in ($ids) and status in ('received', 'confirmed', 'assigned', 'pickup_failed');
select 'dispatch ' || case when count(*) = 1 and bool_and(auto_dispatch_lead_minutes is null) then 'off' else 'on' end from core.pricing_settings;
select 'outbox ' || count(*) from core.outbox where processed_at is null and created_at >=
  (select min(a.sessions_valid_from) from core.accounts a join (values $wanted) w(id, role) on a.id = w.id
    where a.status = 'active' and a.full_name like 'K6 %');
update core.accounts a set status = 'closed', closed_at = coalesce(a.closed_at, now()), sessions_valid_from = now(),
  password_hash = null,
  full_name = case when a.kind = 'staff' then a.full_name end,
  phone_e164 = case when a.kind = 'staff' then a.phone_e164 end,
  phone_verified_at = case when a.kind = 'staff' then a.phone_verified_at end,
  email = case when a.kind = 'staff' then a.email end
  from (values $wanted) w(id, role) where a.id = w.id and a.role = w.role and a.full_name like 'K6 %';
commit;
SQL
  ) || { echo "k6: the accounts could not be closed" >&2; exit 1; }
  declare -A FACT=()
  while read -r a b; do [ -z "$a" ] || FACT[$a]=$b; done <<< "$out"
  [[ "${FACT[open]:-}" =~ ^[0-9]+$ && "${FACT[orders]:-}" =~ ^[0-9]+$ && "${FACT[outbox]:-}" =~ ^[0-9]+$ ]] ||
    { echo "k6: the database did not answer: nothing was checked" >&2; exit 1; }
  echo "k6: outbox messages not processed since the run started: ${FACT[outbox]}"
  rc=0
  if [ "${FACT[open]}" = 0 ]; then echo "k6: no run was open: nothing was checked for this run" >&2; rc=1; fi # MUT-notopen
  if [ "${FACT[orders]}" != 0 ]; then
    echo "k6: ${FACT[orders]} orders of the run are still open: run accounts.sh on, load.sh --sweep, accounts.sh off" >&2; rc=1 # MUT-left
  fi
  if [ "${FACT[dispatch]:-}" != off ]; then echo "k6: automatic dispatch was turned on: a test order may have been offered to a driver" >&2; rc=1; fi # MUT-offdispatch
  why=$(senders_fake) || { echo "k6: the senders are no longer proved fake: $why" >&2; rc=1; } # MUT-offsenders
  exit "$rc"
fi

# ---- on: every check before anything is written ----
why=$(senders_fake) || zap_refuse "$why" # MUT-senders
env_of_api=$(compose exec -T api printenv NODE_ENV < /dev/null) || zap_refuse "cannot read the api's environment"
COOKIE=session; [ "$env_of_api" != production ] || COOKIE=__Host-session
if [ "$WHERE" = staging ]; then
  PW=""; [ ! -r "$SEC/staging-basic-password" ] || IFS= read -r PW < "$SEC/staging-basic-password" || true
  [ -n "$PW" ] || zap_refuse "the staging basic-auth password file is missing or empty"
  BASIC_USER=gofast
  while IFS= read -r line || [ -n "$line" ]; do case "$line" in STAGING_USER=?*) BASIC_USER=${line#*=} ;; esac; done < "$SEC/staging.env"
  [[ "$BASIC_USER" =~ ^[A-Za-z0-9._-]+$ ]] || zap_refuse "STAGING_USER in staging.env has an odd shape"
fi
ca=$(compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt < /dev/null 2> /dev/null) || zap_refuse "cannot read Caddy's root certificate"
[[ "$ca" == *"BEGIN CERTIFICATE"* ]] || zap_refuse "Caddy's root certificate is not a certificate"

facts=$(sql <<SQL
select 'dispatch ' || case when count(*) = 1 and bool_and(auto_dispatch_lead_minutes is null) then 'off' else 'on' end from core.pricing_settings;
select 'zap ' || count(*) from core.api_keys where id = '$ZAP_KEY';
select 'active ' || count(*) from core.accounts a join (values $wanted) w(id, role) on a.id = w.id
 where a.status = 'active' and a.full_name like 'K6 %';
select 'foreign ' || count(*) from core.accounts a join (values $wanted) w(id, role) on a.id = w.id
 where a.role <> w.role or not (coalesce(a.full_name like 'K6 %', false) or (a.status = 'closed' and a.full_name is null));
select 'orders ' || count(*) from core.orders;
SQL
) || zap_refuse "cannot ask the database"
declare -A FACT=()
while read -r a b; do [ -z "$a" ] || FACT[$a]=$b; done <<< "$facts"
[ "${FACT[dispatch]:-}" = off ] || zap_refuse "automatic dispatch is on: test orders could be offered to drivers" # MUT-dispatch
[ "${FACT[zap]:-}" = 0 ] || zap_refuse "a ZAP scan is open, run its off first" # MUT-zap
[ "${FACT[active]:-}" = 0 ] || zap_refuse "a run is open, run off first" # MUT-again
[ "${FACT[foreign]:-}" = 0 ] || zap_refuse "a row on a reserved id is not a K6 account" # MUT-row
[[ "${FACT[orders]:-}" =~ ^[0-9]+$ ]] || zap_refuse "cannot count the orders"

b64url() { base64 | tr '+/' '-_' | tr -d '=\n'; }
# As the api's randomToken: never two hyphens in a row, or the firewall takes the session for SQL (942100) and refuses that account (#697).
random() {
  local token
  while :; do
    token=$(head -c 32 /dev/urandom | b64url) || return 1
    [[ "$token" == *--* ]] || break # MUT-hyphens
  done
  printf '%s' "$token"
}
session_key() { printf 'sess:%s' "$(printf '%s' "$1" | openssl dgst -sha256 -binary | b64url)"; }

rows="('$AGENT', 'staff', 'agent', 'K6 agent', null, null, 'k6.agent@fastgo.example', now())"
for ((n = 1; n <= CUSTOMERS; n++)); do
  name=$(printf 'customer%02d' "$n")
  rows="$rows,
('${ID[$name]}', 'customer', 'individual', 'K6 charge ${name#customer}', '+216200007${name#customer}', now(), null, now())"
done
out=$(sql <<SQL
begin;
insert into core.accounts (id, kind, role, full_name, phone_e164, phone_verified_at, email, sessions_valid_from) values
$rows
on conflict (id) do update set full_name = excluded.full_name, phone_e164 = excluded.phone_e164,
  phone_verified_at = excluded.phone_verified_at, email = excluded.email, sessions_valid_from = excluded.sessions_valid_from,
  password_hash = null, status = 'active', closed_at = null;
select w.id || ' ' || s.valid_from from (values $wanted) w(id, role), lateral core.session_account(w.id) s;
commit;
SQL
) || { echo "k6: the accounts could not be written (nothing was changed)" >&2; exit 1; }

declare -A VALID=() SESSION=()
while read -r a b; do [ -z "$a" ] || VALID[$a]=$b; done <<< "$out"
now=$(date +%s%3N)
commands=""
for r in "${NAMES[@]}"; do
  [ -n "${VALID[${ID[$r]}]:-}" ] || { echo "k6: no session facts came back for $r" >&2; exit 1; }
  SESSION[$r]=$(random)
  k=$(session_key "${SESSION[$r]}")
  # fixed: the api never lengthens it, so a forgotten `off` leaves nothing open after TTL_MS
  value="{\"accountId\":\"${ID[$r]}\",\"createdAt\":$now,\"lastRefresh\":$now,\"fixed\":true,\"validFrom\":\"${VALID[${ID[$r]}]}\"}"
  commands="${commands}SET $k '$value' PX $TTL_MS
SADD sess-by:${ID[$r]} $k
PEXPIRE sess-by:${ID[$r]} $TTL_MS
"
done
reply=$(printf '%s' "$commands" | redis)
# redis-cli exits 0 on an error reply: every SET must answer OK
[ "$(grep -cx OK <<< "$reply")" = "${#NAMES[@]}" ] || { echo "k6: redis did not take the sessions" >&2; exit 1; } # MUT-redis

for r in "${NAMES[@]}"; do printf '%s\tcookie\t%s=%s\n' "$r" "$COOKIE" "${SESSION[$r]}"; done
if [ "$WHERE" = staging ]; then printf 'site\tbasic\t%s:%s\n' "$BASIC_USER" "$PW"; fi
printf 'caddy\tca\t%s\n' "$(printf '%s\n' "$ca" | base64 | tr -d '\n')"
printf 'senders\tfake\tyes\norders\tcount\t%s\n' "${FACT[orders]}"
