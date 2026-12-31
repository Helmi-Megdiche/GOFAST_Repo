#!/usr/bin/env bash
# The fake accounts of the ZAP scan (#235): one per role, no password, one short session each written straight into Redis.
#   accounts.sh on staging|local | zap.sh staging|local ...      then, always:      accounts.sh off staging|local
# staging: run ON the server as root (values from /opt/gofast/secrets, like the backups). local: the smoke stack.
# `on` prints "name<TAB>kind<TAB>value" lines and refuses a terminal. `off` closes the accounts and fails (1) if the scan
# queued a message. Only hashes reach a command line: ids, keys and passwords travel on pipes.
# Exit codes: 0 done   1 a step failed, or `off` found a queued message   2 refused   64 usage
set +x
set -euo pipefail
umask 077

case "$#:${1:-}:${2:-}" in 2:on:staging | 2:on:local | 2:off:staging | 2:off:local) ;; *) echo "usage: accounts.sh on|off staging|local" >&2; exit 64 ;; esac
CMD=$1; WHERE=$2
if [ "$CMD" = on ] && [ -t 1 ]; then echo "zap: refused: stdout is a terminal, pipe it into zap.sh" >&2; exit 2; fi # MUT-tty

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=/dev/null  # sourced at run time (CI runs shellcheck without -x)
. "$HERE/targets.sh"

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

ROLES=(individual merchant driver agent operations logistics customer_service accountant management admin cashier hr)
COMPANY=5a0c0000-0000-4000-8000-000000000101
KEY_ID=5a0c0000-0000-4000-8000-000000000301
TTL_MS=14400000 # longer than the 3 h limit of a full active scan (plan.mjs)
declare -A ID=()
n=0; wanted=""
for r in "${ROLES[@]}"; do
  n=$((n + 1)); ID[$r]=$(printf '5a0c0000-0000-4000-8000-%012d' $((200 + n)))
  wanted="$wanted${wanted:+,}('${ID[$r]}'::uuid,'$r')"
done

if [ "$CMD" = off ]; then
  # sessions first: they are what still opens a door
  keys=$(for r in "${ROLES[@]}"; do echo "SMEMBERS sess-by:${ID[$r]}"; done | redis)
  {
    for k in $keys; do if [[ "$k" =~ ^sess:[A-Za-z0-9_-]{43}$ ]]; then echo "DEL $k"; fi; done
    for r in "${ROLES[@]}"; do echo "DEL sess-by:${ID[$r]}"; done
  } | redis > /dev/null # MUT-sessions
  # The messages are counted before the accounts are closed: the closing's own file erasures are not the scan's.
  queued=$(sql <<SQL
begin;
select 'open' from core.api_keys where id = '$KEY_ID';
select o.topic || E'\t' || count(*) from core.outbox o join core.api_keys k on k.id = '$KEY_ID'
 where o.created_at >= k.created_at and o.topic <> 'live' group by o.topic order by o.topic;
update core.accounts a set status = 'closed', closed_at = coalesce(a.closed_at, now()), sessions_valid_from = now(),
  password_hash = null,
  full_name = case when a.kind = 'staff' then a.full_name end,
  phone_e164 = case when a.kind = 'staff' then a.phone_e164 end,
  phone_verified_at = case when a.kind = 'staff' then a.phone_verified_at end,
  email = case when a.kind = 'staff' then a.email end,
  google_sub = case when a.kind = 'staff' then a.google_sub end
  from (values $wanted) w(id, role) where a.id = w.id and a.role = w.role;
update core.driver_devices set removed_at = greatest(now(), enrolled_at) where driver_id = '${ID[driver]}' and removed_at is null;
delete from core.api_keys where id = '$KEY_ID';
commit;
SQL
  ) || { echo "zap: the accounts could not be closed" >&2; exit 1; }
  if [ "${queued%%$'\n'*}" != open ]; then # the key's date says since when to count
    echo "zap: no scan was open: the accounts are closed, but nothing could be checked for messages" >&2; exit 1 # MUT-open
  fi
  queued=$(sed 1d <<< "$queued")
  if [ -n "$queued" ]; then
    printf '%s\n' "$queued"
    echo "zap: a message was queued during the scan" >&2; exit 1 # MUT-queued
  fi
  exit 0
fi

# ---- on ----
env_of_api=$(compose exec -T api printenv NODE_ENV < /dev/null) || { echo "zap: cannot read the api's environment" >&2; exit 1; }
COOKIE=session; [ "$env_of_api" != production ] || COOKIE=__Host-session
if [ "$WHERE" = staging ]; then # read before anything is written
  IFS= read -r PW < "$SEC/staging-basic-password" || true
  [ -n "${PW:-}" ] || zap_refuse "the staging basic-auth password file is missing or empty"
  BASIC_USER=gofast
  while IFS= read -r line || [ -n "$line" ]; do case "$line" in STAGING_USER=?*) BASIC_USER=${line#*=} ;; esac; done < "$SEC/staging.env"
  [[ "$BASIC_USER" =~ ^[A-Za-z0-9._-]+$ ]] || zap_refuse "STAGING_USER in staging.env has an odd shape"
fi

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
sha_hex() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
session_key() { printf 'sess:%s' "$(printf '%s' "$1" | openssl dgst -sha256 -binary | b64url)"; }

KEY="fg_test_$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
rows=""; n=0
for r in "${ROLES[@]}"; do
  n=$((n + 1)); kind=staff; phone=null; email="'zap.$r@fastgo.example'"; verified=null
  case "$r" in
    individual | merchant) kind=customer; [ "$r" = individual ] || kind=merchant; phone=$(printf "'+216200009%02d'" "$n"); email=null; verified='now()' ;;
    driver) phone=$(printf "'+216200009%02d'" "$n"); email=null ;;
  esac
  rows="$rows${rows:+,
}('${ID[$r]}', '$kind', '$r', 'ZAP $r', $phone, $verified, $email)"
done

# One transaction. A row on one of the reserved ids that is not ours stops everything (a closed customer of ours has no name).
out=$(sql <<SQL
begin;
do \$\$ begin
  if exists (select 1 from core.accounts a join (values $wanted) w(id, role) on a.id = w.id
              where a.role <> w.role or not (coalesce(a.full_name like 'ZAP %', false) or (a.status = 'closed' and a.full_name is null)))
     or exists (select 1 from core.companies where id = '$COMPANY' and legal_name <> 'ZAP Boutique')
  then raise exception 'zap: a row on a reserved id is not a ZAP account'; end if; -- MUT-row
  if exists (select 1 from core.api_keys where id = '$KEY_ID') then raise exception 'zap: a scan is open, run off first'; end if; -- MUT-again
end \$\$;
insert into core.accounts (id, kind, role, full_name, phone_e164, phone_verified_at, email) values
$rows
on conflict (id) do update set full_name = excluded.full_name, phone_e164 = excluded.phone_e164,
  phone_verified_at = excluded.phone_verified_at, email = excluded.email, password_hash = null, status = 'active', closed_at = null;
insert into core.companies (id, legal_name) values ('$COMPANY', 'ZAP Boutique')
  on conflict (id) do update set status = 'active';
insert into core.company_members (company_id, account_id, role) values ('$COMPANY', '${ID[merchant]}', 'admin')
  on conflict (company_id, account_id) do update set role = 'admin', removed_at = null;
update core.driver_devices set removed_at = greatest(now(), enrolled_at) where driver_id = '${ID[driver]}' and removed_at is null;
with d as (insert into core.driver_devices (driver_id, device_hash, pin_hash, enrolled_at)
  values ('${ID[driver]}', '$(random)', '!zap-no-pin', now()) returning id)
select 'device ' || id from d;
insert into core.api_keys (id, company_id, created_by, name, mode, key_hash, last4, created_at)
  values ('$KEY_ID', '$COMPANY', '${ID[merchant]}', 'ZAP scan', 'test', '$(sha_hex "$KEY")', '${KEY: -4}', now());
select w.role || ' ' || s.valid_from from (values $wanted) w(id, role), lateral core.session_account(w.id) s;
commit;
SQL
) || { echo "zap: the accounts could not be written (nothing was changed)" >&2; exit 1; }

declare -A VALID=() SESSION=()
DEVICE=""
while read -r a b; do
  if [ "$a" = device ]; then DEVICE=$b; elif [ -n "$a" ]; then VALID[$a]=$b; fi
done <<< "$out"
[ -n "$DEVICE" ] || { echo "zap: no driver device came back" >&2; exit 1; }

now=$(date +%s%3N)
commands=""
for r in "${ROLES[@]}"; do
  [ -n "${VALID[$r]:-}" ] || { echo "zap: no session facts came back for $r" >&2; exit 1; }
  SESSION[$r]=$(random)
  k=$(session_key "${SESSION[$r]}")
  # fixed: the api never lengthens it, so a forgotten `off` leaves nothing open after TTL_MS
  extra=""
  if [ "$r" = driver ]; then extra=",\"deviceId\":\"$DEVICE\",\"bearer\":false"; fi
  value="{\"accountId\":\"${ID[$r]}\",\"createdAt\":$now,\"lastRefresh\":$now,\"fixed\":true,\"validFrom\":\"${VALID[$r]}\"$extra}"
  commands="${commands}SET $k '$value' PX $TTL_MS
SADD sess-by:${ID[$r]} $k
PEXPIRE sess-by:${ID[$r]} $TTL_MS
"
done
reply=$(printf '%s' "$commands" | redis)
# redis-cli exits 0 on an error reply: every SET must answer OK
[ "$(grep -cx OK <<< "$reply")" = "${#ROLES[@]}" ] || { echo "zap: redis did not take the sessions" >&2; exit 1; } # MUT-redis

for r in "${ROLES[@]}"; do printf '%s\tcookie\t%s=%s\n' "$r" "$COOKIE" "${SESSION[$r]}"; done
printf 'partner\tbearer\t%s\n' "$KEY"
if [ "$WHERE" = staging ]; then printf 'site\tbasic\t%s:%s\n' "$BASIC_USER" "$PW"; fi
