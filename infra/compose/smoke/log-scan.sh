#!/usr/bin/env bash
# WC8 (#32, "no personal data in the logs"): looks for people in the logs of a running local stack, after the smoke tests have filled it.
#   bash smoke/log-scan.sh smoke/smoke.env      (COMPOSE_FILE=compose.yaml:compose.monitoring.yaml, from infra/compose)
# What is looked for: every name, telephone, e-mail, landmark and file name that the database holds, and anything shaped like a Tunisian
# telephone or an e-mail address. Where: 1. each container's own log; 2. the central logs (Loki).
# A search that cannot find proves nothing: a line planted first must be found in Loki, with its telephone and e-mail removed.
# The output names the service and the kind of value, never the value. Exit 0: nothing found.
# shellcheck disable=SC2015 # ok and bad always succeed
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2
envf=${1:?usage: log-scan.sh <env file>}
dc() { docker compose --env-file "$envf" "$@"; }
fail=0
ok() { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
tmp=$(mktemp -d) || exit 2
trap 'rm -rf "$tmp"' EXIT

SERVICES=(postgres pgbouncer redis s3 clamav migrate api ws worker web backoffice driver caddy)
# With the country code only: 8 digits alone are also a size or a duration. The numbers of the database are looked for without it too.
PHONE='(^|[^0-9A-Za-z])(\+|00)?216[ .-]?[2-9][0-9][ .-]?[0-9]{3}[ .-]?[0-9]{3}([^0-9A-Za-z]|$)'
EMAIL='[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}'
# A place in the code in a line of the error tracker (`total@0abc.js`) is shaped like an address and is none: no address ends like that.
PLACE='@[A-Za-z0-9._~-]+\.[mc]?[jt]sx?'
PLACE_GO='@[A-Za-z0-9._~-]+[.][mc]?[jt]sx?\\b'

# --- What the database knows of people. Shorter than 4 characters: too common to mean anything. `Agent` is the first name of a seeded
# account and the middle of every `User-Agent`.
kinds=(name phone email place file)
sql() {
  case "$1" in
    name) echo "select full_name from core.accounts union select first_name from core.accounts union select sender_name from core.orders union select name from core.recipients union select recipient_name from core.order_import_lines union select name from core.ticket_contacts union select full_name from core.driver_applications union select buyer_name from gestion.invoices union select legal_name from core.companies union select full_name from gestion.staff_files" ;;
    phone) echo "select phone_e164 from core.accounts union select sender_phone from core.orders union select phone_e164 from core.recipients union select phone_e164 from core.ticket_contacts union select phone_e164 from core.driver_applications union select phone_e164 from core.merchant_quotes" ;;
    email) echo "select email from core.accounts union select email from core.ticket_contacts union select email from core.merchant_quotes" ;;
    place) echo "select landmark from core.addresses union select buyer_address from gestion.invoices" ;;
    file) echo "select file_name from core.files union select file_name from core.order_imports union select file_name from gestion.bank_statements" ;;
  esac
}
for k in "${kinds[@]}"; do
  dc exec -T postgres psql -U postgres -d fastgo -v ON_ERROR_STOP=1 -Atc "select v from ($(sql "$k")) t(v) where length(v) >= 4 and v <> 'Agent'" > "$tmp/$k" ||
    { bad "cannot read the ${k}s of the database"; : > "$tmp/$k"; }
done
# also without the country code, as a person types it
sed -n 's/^+216//p' "$tmp/phone" > "$tmp/short"; cat "$tmp/short" >> "$tmp/phone"
[ -s "$tmp/name" ] && [ -s "$tmp/phone" ] && [ -s "$tmp/email" ] && ok "values to look for: $(cat "${kinds[@]/#/$tmp/}" | wc -l)" ||
  bad "the database holds no name, telephone or e-mail: run the smoke tests first"

# --- 1. Each container's own log.
for s in "${SERVICES[@]}"; do
  dc logs --no-color --no-log-prefix "$s" > "$tmp/log" 2> /dev/null || { bad "$s, own log: cannot be read"; continue; }
  n=$(wc -l < "$tmp/log"); hits=""
  [ "$n" -gt 0 ] || { bad "$s, own log: empty, so nothing was searched"; continue; } # each of them writes at its start
  for k in "${kinds[@]}"; do
    [ -s "$tmp/$k" ] || continue
    c=$(grep -cwFf "$tmp/$k" "$tmp/log"); [ "$c" = 0 ] || hits+=" $k:$c"
  done
  c=$(grep -cE "$PHONE" "$tmp/log"); [ "$c" = 0 ] || hits+=" shaped-like-a-phone:$c"
  c=$(sed -E "/^\{\"event\":\"app_error\"/s/$PLACE([^A-Za-z0-9]|$)/ \1/g" "$tmp/log" | grep -cE "$EMAIL"); [ "$c" = 0 ] || hits+=" shaped-like-an-email:$c"
  if [ -n "$hits" ]; then bad "$s, own log, $n lines:$hits"; else ok "$s, own log: nobody in $n lines"; fi
done
[ "$(dc logs --no-color api 2> /dev/null | grep -c http_request)" -gt 0 ] && ok "twin: the api's log is really read" || bad "twin: no request line in the api's log"

# --- 2. The central logs. Prometheus's container asks (Loki has no shell and no host port).
loki() { # LogQL -> number of lines, at most 20
  dc exec -T prometheus wget -q -O - "http://loki:3100/loki/api/v1/query_range?since=${SINCE:-24h}&limit=20&query=$(jq -rn --arg q "$1" '$q|@uri')" 2> /dev/null |
    jq '[.data.result[].values|length]|add // 0' 2> /dev/null || echo error
}
# Letters only: a mark with `123` in it, 1.5 % of the runs, looked like the telephone below.
mark="planted-$(tr 0-9 a-j <<< "$RANDOM$RANDOM")"
port=$(dc port --protocol udp fluent-bit 5140 | sed 's/.*://')
printf '<30>1 %s host api 1 api - %s call +216 20 123 456 or fatma.test@example.tn' "$(date -u +%Y-%m-%dT%H:%M:%S.000000Z)" "$mark" > "/dev/udp/127.0.0.1/${port:-0}" || bad "the log port is closed"
for _ in $(seq 1 20); do n=$(loki "{job=\"gofast\"} |= \"$mark\""); [ "$n" = 1 ] && break; sleep 1; done
[ "$n" = 1 ] && ok "twin: a planted line is found in the central logs" || bad "twin: the planted line is not in the central logs ($n)"
n=$(loki "{job=\"gofast\"} |= \"$mark\" |= \"[phone]\" |= \"[email]\" !~ \"123|fatma\""); [ "$n" = 1 ] && ok "its telephone and e-mail were removed" || bad "the planted telephone or e-mail reached the central logs"
# A long request that the WAF refuses: it quotes every field, Docker cuts that line at 16 KB, and each piece is redacted alone.
who="Zohra$RANDOM$RANDOM"
code=$(jq -n --arg w "$who" '[range(12)|{key:"name\(.)",value:("<script>alert(1)</script> \($w), rue de Carthage "*12)}]|from_entries' |
  curl -sk -o /dev/null -w '%{http_code}' -H 'content-type: application/json' --data-binary @- "https://localhost:$(dc port caddy 443 | sed 's/.*://')/v1/contact-messages")
own=$(dc logs --no-color --no-log-prefix caddy 2> /dev/null | grep -F "$who" | awk 'length > 16384' | wc -l)
[ "$code" = 403 ] && [ "$own" -gt 0 ] && ok "twin: a long request was refused, and its name is in the WAF's own log" || bad "twin: the long request: $code, $own long lines"
for _ in $(seq 1 20); do n=$(SINCE=1m loki '{service="caddy"} |= "rest of a long line removed"'); [ "$n" != 0 ] && break; sleep 1; done
sleep 3 # the last pieces
[ "$n" != 0 ] && [ "$n" != error ] && ok "its pieces reached the central logs" || bad "its pieces are not in the central logs ($n)"
n=$(loki "{job=\"gofast\"} |= \"$who\""); [ "$n" = 0 ] && ok "its name did not" || bad "the name of a long request reached the central logs ($n)"
for k in "${kinds[@]}"; do
  hits=0
  # Twenty values at a time: one address holds them all.
  while IFS= read -r re; do
    n=$(loki "{job=\"gofast\"} |~ $(jq -Rn --arg r "$re" '$r')"); [ "$n" = 0 ] || { [ "$n" = error ] && hits=error && break; hits=$((hits + n)); }
  done < <(sed -E 's/[][\.*+?(){}|^$]/\\&/g' "$tmp/$k" | sort -u | awk '{b=b (b==""?"":"|") $0} NR%20==0{print "(^|[^\\pL\\d])(" b ")([^\\pL\\d]|$)";b=""} END{if(b!="")print "(^|[^\\pL\\d])(" b ")([^\\pL\\d]|$)"}')
  [ "$hits" = 0 ] && ok "central logs: no $k of the database" || bad "central logs: $k found ($hits)"
done
n=$(loki "{job=\"gofast\"} |~ \`$PHONE\`"); [ "$n" = 0 ] && ok "central logs: nothing shaped like a telephone" || bad "central logs: shaped like a telephone ($n)"
n=$(loki "{job=\"gofast\", kind!=\"error\"} |~ \`$EMAIL\`")
[ "$n" != 0 ] || n=$(loki "{kind=\"error\"} | line_format \`{{ regexReplaceAll \"$PLACE_GO\" __line__ \" \" }}\` |~ \`$EMAIL\`"); [ "$n" = 0 ] && ok "central logs: nothing shaped like an e-mail" || bad "central logs: shaped like an e-mail ($n)"

[ "$fail" = 0 ] && echo "log scan: nobody found" || echo "log scan: FAILED"
exit "$fail"
