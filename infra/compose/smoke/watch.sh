#!/usr/bin/env bash
# WC8 (#32): is the watch over the server awake? On the running smoke stack, whose worker is stopped (the smoke tests stop it when they end):
#   bash smoke/watch.sh smoke/smoke.env      (COMPOSE_FILE=compose.yaml:compose.monitoring.yaml, from infra/compose)
# 1. The stopped worker, and nothing else, raises ServiceDown, up to Alertmanager. 2. The figures of the api and the machine are read.
# 3. The worker started again: the alert ends. 4. The error tracker: a browser's report is told once, a name in it is nowhere, and the run
# leaves no error it did not make itself. Exit 0: all of it. Takes up to 8 minutes: ServiceDown waits 2 by design, Loki looks every minute.
# shellcheck disable=SC2015,SC2329 # ok and bad always succeed; functions are called through until_is
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2
envf=${1:?usage: watch.sh <env file>}
dc() { docker compose --env-file "$envf" "$@"; }
fail=0
ok() { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
get() { dc exec -T prometheus wget -q -O - "$1" 2> /dev/null; }
query() { get "http://127.0.0.1:9090/api/v1/query?query=$(jq -rn --arg q "$1" '$q|@uri')" | jq -r "[.data.result[]|$2]|sort|join(\" \")"; }
# What Alertmanager would tell the team: every alert it holds but the watchdog's own, and the errors of the code (part 4).
told() { get http://alertmanager:9093/api/v2/alerts | jq -r '[.[]|select(.labels.alertname!="Watchdog" and .labels.alertname!="NewError")|"\(.labels.alertname):\(.labels.service // "-")"]|sort|join(" ")'; }
until_is() { # seconds expected command...
  local end=$((SECONDS + $1)) want=$2 got; shift 2
  while got=$("$@"); [ "$got" != "$want" ]; do [ "$SECONDS" -lt "$end" ] || { echo "$got"; return 1; }; sleep 5; done
}

[ -z "$(dc ps -q --status running worker)" ] || { echo "the worker is running: stop it first"; exit 2; }
got=$(until_is 210 "ServiceDown:worker" told) && ok "the stopped worker is told, and only it" || bad "told: '$got' instead of 'ServiceDown:worker'"
got=$(query 'probe_success{job="service"} == 1' .metric.service)
[ "$got" = "api backoffice caddy clamav driver pgbouncer postgres redis s3 web ws" ] && ok "the eleven others answer" || bad "answering: $got"
got=$(query 'up{job="app"} == 1' .metric.service); [ "$got" = "api ws" ] && ok "the figures of api and ws are read" || bad "figures read: $got"
n=$(query 'sum(gofast_http_request_duration_seconds_count{route!="/v1/health"})' '.value[1]')
[ "${n:-0}" -gt 100 ] 2> /dev/null && ok "the api counted the calls of the tests ($n)" || bad "the api counted '$n' calls"
got=$(query 'count(node_memory_MemAvailable_bytes) + count(node_filesystem_avail_bytes{mountpoint="/etc/hosts"}) + count(count(node_cpu_seconds_total))' '.value[1]')
[ "$got" = 3 ] && ok "memory, disk and processor of the machine are read" || bad "figures of the machine: '$got'"
# /metrics is not on a public door: /ws/* goes to ws:4001 without its prefix.
port=$(dc port caddy 443 | sed 's/.*://')
for p in /metrics /v1/metrics /ws/metrics; do
  page=$(curl -sk "https://localhost:$port$p"); grep -q '^# HELP' <<< "$page" && bad "$p shows the figures to the public" || ok "$p shows no figure to the public"
done
code=$(curl -s -o /dev/null -w '%{http_code}' "http://$(dc port grafana 3000)/api/search")
[ "$code" = 401 ] && ok "Grafana asks for a password" || bad "Grafana without a password answers $code"

dc up -d --no-build --no-deps --wait --wait-timeout 90 worker > /dev/null 2>&1 || bad "the worker does not start"
got=$(until_is 90 "" query 'ALERTS{alertname="ServiceDown"}' .metric.service) && ok "the worker is back: the alert ends" || bad "still told after the worker is back: $got"
got=$(until_is 60 "0" query 'max(gofast_worker_job_failing)' '.value[1]') && ok "its jobs work" || bad "a job fails, or none is read: '$got'"
dc stop worker > /dev/null 2>&1

# --- The error tracker. A page name of this run only: its errors are new each time.
word="smoke-watch-$(tr -dc "[:lower:]" < /dev/urandom | head -c 8)"
name="Fatma $(tr -dc "[:lower:]" < /dev/urandom | head -c 10) Ben Ali"
title="TypeError: Cannot read properties of undefined (reading 'price') in /$word"
report() { # message -> HTTP code; through Caddy and its WAF, as a browser sends it
  jq -n --arg m "$1" --arg w "/$word" '{app:"web",name:"TypeError",message:$m,where:$w,frames:["total@0abc.js:1:2345"]}' |
    curl -sk -o /dev/null -w '%{http_code}' -H 'content-type: application/json' --data-binary @- "https://localhost:$port/v1/client-errors"
}
errors() { get http://alertmanager:9093/api/v2/alerts | jq -r '.[]|select(.labels.alertname=="NewError")|.labels.title'; }
rows() { # LogQL -> number of lines
  dc exec -T prometheus wget -q -O - "http://loki:3100/loki/api/v1/query_range?since=1h&limit=20&query=$(jq -rn --arg q "$1" '$q|@uri')" 2> /dev/null |
    jq '[.data.result[].values|length]|add // 0' 2> /dev/null || echo error
}
mine() { errors | grep -cxF "$title"; }
# The source maps are kept for where.sh, and never where a visitor could ask for them.
for app in web backoffice driver; do
  n=$(dc exec -T "$app" sh -c 'ls /sourcemaps | wc -l' < /dev/null); [ "${n:-0}" -gt 5 ] && ok "$app keeps its source maps ($n)" || bad "$app has '$n' source maps"
  got=$(dc exec -T "$app" sh -c 'find / -name "*.map" -not -path "/proc/*" -not -path "/sourcemaps/*" -not -path "*/node_modules/*" 2> /dev/null | head -3' < /dev/null)
  [ -z "$got" ] && ok "$app serves none" || bad "$app has maps among its files: $got"
done
message="Cannot read properties of undefined (reading 'price')"
got="$(report "$message") $(report "$message")"
[ "$got" = "204 204" ] && ok "a browser's error is accepted, twice" || bad "the report of an error answers $got"
n=$(until_is 150 1 mine) && ok "the new error is told, once" || bad "alerts with its title: $n"
n=$(until_is 30 1 rows "{kind=\"error\"} |= \"/$word\"") && ok "one line of it in the central logs" || bad "lines of it in the central logs: $n"
got=$(report "$name")
[ "$got" = 204 ] && ok "a report with a name in its message is accepted" || bad "the report with a name answers $got"
# Its line first (it has no sentence, so it is named by its place), else the name would be missing for having not arrived yet.
n=$(until_is 30 2 rows "{kind=\"error\"} |= \"/$word\"") && ok "twin: its line reached the central logs" || bad "lines of /$word: $n"
n=$(rows "{job=\"gofast\"} |= \"$name\"")
[ "$n" = 0 ] && ok "the name is nowhere in them" || bad "the name reached the central logs ($n)"
# Last, so that an error of anything above is in the list too: every error of the run but this script's own is a fault to look at.
unknown=$(errors | grep -v 'in /smoke-watch-' | sort)
[ -z "$unknown" ] && ok "no unknown error" || bad "errors of the run: $(tr '\n' ';' <<< "$unknown")"

[ "$fail" = 0 ] && echo "the watch is awake" || echo "the watch: FAILED"
exit "$fail"
