#!/usr/bin/env bash
# WC8 (#32): tests of the watch over the server, with the real programs in their pinned images. No stack needed, only Docker.
#   bash infra/compose/monitoring/test/monitoring.test.sh
# Each check has twins: a copy with one line broken, which must fail (they run side by side).
# shellcheck disable=SC2015,SC2016 # ok and bad always succeed; the sed expressions are not for the shell to expand
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 2 # infra/compose
C=compose.monitoring.yaml
image() { sed -n "s#^ *image: \($1@sha256:[0-9a-f]*\).*#\1#p" "$C"; }
PROM=$(image prom/prometheus); AM=$(image prom/alertmanager); FB=$(image fluent/fluent-bit); LOKI=$(image grafana/loki)
tmp=$(mktemp -d) || exit 2
run=wc8test-$$ # names the containers and networks of section 5
trap 'docker rm -f $(docker ps -aq --filter "name=$run-") > /dev/null 2>&1; docker network ls -q --filter "name=$run-" | xargs -r docker network rm > /dev/null 2>&1; rm -rf "$tmp"' EXIT
chmod 755 "$tmp"
fail=0
ok() { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: '$2' instead of '$3'"; fi; }
for i in "$PROM" "$AM" "$FB" "$LOKI"; do docker pull -q "$i" > /dev/null || { echo "cannot pull $i"; exit 2; }; done

# --- 1. The alert rules (alerts.test.yml).
rules() { docker run --rm --network none -v "$1:/etc/gofast:ro" -v "$PWD/monitoring/test:/t:ro" --entrypoint promtool "$PROM" test rules /t/alerts.test.yml > "$1.log" 2>&1; }
# --- 2. The redaction (redact.in, redact.out).
# A line marked <CADDY>, <PGBOUNCER>, <API>, <WS>, <WORKER>, <WEB> or <BACKOFFICE> comes from that service (mark.lua). The order of the keys changes from run to run.
# Fluent Bit 5.2.2 sometimes never ends after `exit_on_eof` (#713): when its engine has finished before its main thread begins to wait, that
# one sleeps for ever, with everything already written. Seen about once in 1,500 runs on a starved processor, with our script and without
# any. The server never stops at the end of a file. So: a limit, SIGTERM ends it, and what counts is what it wrote.
fb() { # docker options -- fluent-bit options; 124 = it was stopped
  local d=(); while [ "$1" != -- ]; do d+=("$1"); shift; done; shift
  timeout -k 5 60 docker run --rm --network none "${d[@]}" "$FB" /fluent-bit/bin/fluent-bit -q -f 0.2 -i tail -p path=/in -p read_from_head=true -p exit_on_eof=true "$@" 2>&1
}
redact() {
  fb -v "$1:/e:ro" -v "$tmp/in:/in:ro" -v "$PWD/monitoring/test/mark.lua:/mark.lua:ro" -- -F lua -p script=/mark.lua -p call=mark -m '*' \
    -F lua -p script=/e/redact.lua -p call=redact -m '*' -o stdout -p format=json_lines -p json_date_key=false | jq -Sc . > "$1.log" 2>&1
  cmp -s "$1.log" monitoring/test/redact.out
}
MARKS='CADDY|PGBOUNCER|API|WS|WORKER|WEB|BACKOFFICE'
{ sed -nE "/^<($MARKS)>/!{s/<ESC>/\x1b/g;p}" monitoring/test/redact.in
  for i in ${MARKS//|/ }; do grep "^<$i>" monitoring/test/redact.in; done; } > "$tmp/in"
# A twin: a copy of a folder with one sed applied. A sed that changes nothing is a broken twin.
twin() { # rules|redact file sed-expression label
  local d; d=$(mktemp -d "$tmp/twin.XXXXXX"); chmod 755 "$d"
  local from=monitoring/prometheus; [ "$1" = redact ] && from=monitoring/fluent-bit
  cp "$from"/* "$d/"; sed -i -E "$3" "$d/$2"; chmod 644 "$d"/*
  if cmp -s "$from/$2" "$d/$2"; then echo "FAIL  twin changes nothing: $4"; elif "$1" "$d"; then echo "FAIL  twin not seen: $4"; else echo "OK    twin seen: $4"; fi
}
if docker run --rm --network none -v "$PWD/monitoring/prometheus:/etc/gofast:ro" --entrypoint promtool "$PROM" check config /etc/gofast/prometheus.yml > "$tmp/check.log" 2>&1; then ok "prometheus.yml and alerts.yml are valid"; else bad "prometheus.yml"; tail -n 5 "$tmp/check.log"; fi
cp -R monitoring/prometheus "$tmp/rules"; cp -R monitoring/fluent-bit "$tmp/redact"
if rules "$tmp/rules"; then ok "the alert rules"; else bad "the alert rules"; tail -n 30 "$tmp/rules.log"; fi
if redact "$tmp/redact"; then ok "the redaction"; else bad "the redaction"; diff "$tmp/redact.log" monitoring/test/redact.out; fi
A=alerts.yml; R=redact.lua
T=(
  "rules|$A|s/(probe_success\{job=\"service\"\}) == 0/\1 == 2/|ServiceDown never fires"
  "rules|$A|0,/for: 2m/s//for: 15s/|ServiceDown fires during a deploy"
  "rules|$A|s/probe_success\{job=\"public\"\} == 0/vector(0) == 1/|the public address is not watched"
  "rules|$A|s/7 \* 86400/1 * 86400/|the certificate is told too late"
  "rules|$A|s/, route!=\"\/v1\/health\"//; s/\{route!=\"\/v1\/health\"\}//|the health check hides the errors"
  "rules|$A|s/> 0\.05/> 0.005/|one error in a hundred is told"
  "rules|$A|s/\)\) > 5\$/)) > 0/|a single error at night is told"
  "rules|$A|s/(\(gofast_worker_job_failing\)) == 1/\1 == 2/|a failing job is not told"
  "rules|$A|0,/for: 10m/s//for: 0m/|a job that failed once is told"
  "rules|$A|s/(state=\"waiting\"\}\)) > 0/\1 >= 0/|an empty queue is told"
  "rules|$A|s/> 3\$/> 0/|one restart is told"
  "rules|$A|s/up\{job!=\"service\", job!=\"public\"\}/up/|a probe is taken for a figure"
  "rules|$A|s/< 0\.15/< 0.01/|the disk fills in silence"
  "rules|$A|s/< 0\.1\$/< 0.5/|a healthy memory is told"
  "rules|$A|s/> 0\.9\$/> 0.99/|a busy processor is not told"
  "redact|$R|/^  s = s:gsub\(\"\[\^%s/d|e-mails stay"
  "redact|$R|/%\+%d\[/d|numbers after a + stay"
  "redact|$R|/%%2\[Bb\]/d|a telephone or an e-mail in an address stays"
  "redact|$R|s/\"00216\", //|00216 stays"
  "redact|$R|/one .. EIGHT/d|8 digits stay"
  "redact|$R|/%d%d%d\" .. G .. \"%d%d%d\"/d|20-123-456 stays"
  "redact|$R|/rep\(3\)/d|20-12-34-56 stays"
  "redact|$R|/\"%\(\[2-9\]/d|(20) 123 456 stays"
  "redact|$R|/Arabic digits\$/d|Arabic digits stay"
  "redact|$R|/1X%2/d|a size becomes a telephone"
  "redact|$R|s/ or nil end\)\$/ or \"[email]\" end)/|a program becomes an e-mail"
  "redact|$R|s/%\[data\[%w_\]\* /%[data_match_%d+ /|a quote cut by Docker stays"
  "redact|$R|s/%\[data\[%w_\]\* /%[data /|the quotes of several rules stay"
  "redact|$R|/\"Matched Data:\.\*/s/removed, line cut/&%0/|a quote in no known form stays"
  "redact|$R|/rest of a long line/d|the rest of a cut line stays"
  "redact|$R|s/(FROM, TO = )\"%f\[%w%-\]\", \"%f\[\^%w%-\]\"/\1\"\", \"\"/|dates and trace ids are cut"
  "redact|$R|/removed\\]\" .. q/d|query strings stay"
  "redact|$R|/s = waf\(s\)/d|the WAF's quotes stay"
  "redact|$R|s/net \.\. \"\.x\"/nil/|internet addresses stay"
  "redact|$R|s/and not \(net/and (net/|the middle of an internet address becomes a telephone"
  "redact|$R|/nrt/d|a telephone after an escaped line end stays"
  "redact|$R|/^local PHONES/s/\{.*\}/{}/|two telephones joined by a hyphen stay"
  "redact|$R|s/, 2\) ~= '\{\"'/, 1) ~= '{'/|a piece that starts with a visitor's brace stays"
  "redact|$R|/\[ipv6\]/d|IPv6 addresses stay"
  "redact|$R|s/NOISE\[record\[\"service\"\]\] or \{\}/NOISE.pgbouncer/|a visitor hides a line with another program's noise"
  "redact|$R|s/'\"msg\":\"key not/'key not/|a visitor hides a line with Caddy's noise"
  "redact|$R|s/\^\[2-9\]%d%/^%d%d%/|an internet address of four pairs stays"
  "redact|$R|s/'\[\^.{4}(.*severity', a)/'\1/|a visitor ends the WAF's quote early"
  "redact|$R|/key not found/d|the WAF's noise stays"
  "redact|$R|/nodb/d|PgBouncer's health checks stay"
  "redact|$R|/admin\.api/d|Caddy's health checks stay"
  "redact|$R|s/(\"route\":\"\/v1\/health\"),\"status\":200/\1/|a failed health check goes too"
  "redact|$R|/colours/d|colours stay"
  "redact|$R|s/return \"error\"/return \"info\"/|an error has no level"
  "redact|$R|s/kind = is_error and \"error\" or nil/kind = nil/|no line of the error tracker has its kind"
  "redact|$R|s/ERRORS\[record\[\"service\"\]\] and //|any program writes errors of the tracker"
  "redact|$R|s/s:sub\(1, #ERROR_START\) == ERROR_START/s:find(ERROR_START, 1, true)/|an error line quoted in a line is taken for one"
  "redact|$R|s/worker = true, //|the worker's errors are not seen"
  "redact|$R|s/not \(is_error and [^)]*\)\)/true/|the places in the code become e-mails"
  "redact|$R|s/is_error and d:find/is_error or d:find/|an e-mail in an error line stays"
  "rules|$A|s/> 15 \* 60/> 24 * 3600/|a stuck job is not told"
  "rules|$A|s/> 15 \* 60/> 0/|a pass that has just begun is told"
  "rules|$A|s/> 3 \* 3600/> 15 * 60/|a long campaign is told as stuck"
  "rules|$A|s/> 3 \* 3600/> 24 * 3600/|a campaign that hangs is not told"
  "rules|$A|/exported_job[=!]~/s/.proof_files//|the purge of the files is held to 15 minutes"
  "rules|$A|s/ > 0\) > ([0-9])/) > \\1/|a job with no pass in flight is told as stuck"
  "rules|$A|s/- min by/- max by/|a second worker hides the one that is stuck"
)
i=0
for t in "${T[@]}"; do
  IFS='|' read -r kind file expr label <<< "${t//\\|/$'\x01'}"
  i=$((i + 1)); twin "$kind" "$file" "$expr" "$label" > "$tmp/out.$(printf %02d "$i")" &
  [ $((i % 8)) = 0 ] && wait
done
wait
cat "$tmp"/out.*; ! grep -q '^FAIL' "$tmp"/out.* || fail=1
is "every twin ran" "$(cat "$tmp"/out.* | grep -c .)" "${#T[@]}"

# One request can hold 16 KB with no space in it, in several lines. Twins: two patterns that started again at each character.
{ for _ in 1 2 3; do head -c 16000 /dev/zero | tr '\0' a; echo; done
  for _ in $(seq 30); do printf '?'; head -c 15900 /dev/zero | tr '\0' '\134'; echo x; done
  for w in '[data \"' '@a' 'a@' '+1' '.aa-' '20' '"ip' '[data' '?a' '%2B' '\n2' '1.1'; do yes "$w" | head -n 16000 | tr -d '\n' | head -c 16000; echo; done; } > "$tmp/long"
seconds() { # redact.lua -> "<lines read> <seconds>"
  local t n rc f; f=$(mktemp "$tmp/read.XXXXXX")
  for _ in 1 2 3; do
    t=$SECONDS
    fb -v "$1:/e/redact.lua:ro" -v "$tmp/long:/in:ro" -- -p buffer_chunk_size=64k -p buffer_max_size=64k \
      -F lua -p script=/e/redact.lua -p call=redact -m '*' -o stdout -p format=json_lines > "$f"; rc=$?
    n=$(grep -c '"log"' "$f")
    [ "$rc" = 124 ] && [ "$n" = 45 ] || break # #713: everything read, but it did not end
  done
  echo "$n $((SECONDS - t))"
}
read -r n t <<< "$(seconds "$PWD/monitoring/fluent-bit/redact.lua")"; [ "$t" -le 6 ] && [ "$n" = 45 ] && ok "45 long words are read in $t s" || bad "$n of 45 long words read in $t s"
sed 's/^  s = s:gsub("\[^%s.*function(w)$/  s = s:gsub("[^%s]+@([%w-]+%.[%w.-]+)", function(w)/' monitoring/fluent-bit/redact.lua > "$tmp/slow1.lua"
sed 's/^    while q:byte(n).*/    n = n - #q:match("\\\\*$")/' monitoring/fluent-bit/redact.lua > "$tmp/slow2.lua"
chmod 644 "$tmp"/slow?.lua
for i in 1 2; do seconds "$tmp/slow$i.lua" > "$tmp/slow$i" & done; wait
for i in 1 2; do read -r n t < "$tmp/slow$i"; [ "$t" -gt 6 ] && [ "$n" = 45 ] && ok "twin seen: slow pattern $i takes $t s" || bad "twin not seen: slow pattern $i, $n lines in $t s"; done

# --- 3. Alertmanager's configuration, as the entrypoint writes it.
am() { # KEY=value ... -- command run after the entrypoint has written the file
  local e=(); while [ "$1" != -- ]; do e+=(-e "$1"); shift; done; shift
  docker run --rm --network none "${e[@]}" -v "$PWD/monitoring/alertmanager:/etc/gofast:ro" --entrypoint sh "$AM" -c "sh /etc/gofast/entrypoint.sh --version > /dev/null && $1" 2>&1
}
MAIL=("ALERT_EMAIL_TO=team@example.tn,second@example.tn" ALERT_EMAIL_FROM=alerts@example.tn ALERT_SMTP_HOST=smtp.example.tn:587 ALERT_SMTP_USER=user "ALERT_SMTP_PASSWORD=FAKE'pass: #1")
CHECK='amtool check-config /tmp/alertmanager.yml > /dev/null && echo valid'
is "no setting: a valid configuration, no e-mail" "$(am X=1 -- "$CHECK; grep -c -e email_configs -e webhook /tmp/alertmanager.yml")" "valid"$'\n'0
is "e-mail and watchdog: a valid configuration" "$(am "${MAIL[@]}" ALERT_WATCHDOG_URL=https://watch.example.tn/abc -- "$CHECK; grep -c -e email_configs -e webhook_configs /tmp/alertmanager.yml")" "valid"$'\n'3
is "the password and the watchdog's address are in files only the container reads" "$(am "${MAIL[@]}" ALERT_WATCHDOG_URL=https://watch.example.tn/abc -- 'grep -c -e FAKE -e watch.example /tmp/alertmanager.yml; cat /tmp/smtp-password; echo; stat -c %a /tmp/smtp-password')" "0"$'\n'"FAKE'pass: #1"$'\n'600
is "half the e-mail settings: refused" "$(am ALERT_EMAIL_TO=a@example.tn -- 'echo started')" "alertmanager: the five ALERT_* e-mail settings go together"
is "a quote in an address: refused" "$(am "ALERT_EMAIL_TO=a'b@example.tn" -- 'echo started')" "alertmanager: an ALERT_* setting holds a quote or a new line"
route() { am X=1 -- "amtool config routes test --config.file=/tmp/alertmanager.yml $1"; }
is "Watchdog goes to the watchdog only" "$(route alertname=Watchdog)" watchdog
is "ServiceDown goes to the team" "$(route 'alertname=ServiceDown service=api')" team
is "a new error goes to its own receiver" "$(route 'alertname=NewError app=api error=0123456789ab severity=warning')" errors
is "WorkerJobStuck goes to the team" "$(route 'alertname=WorkerJobStuck severity=warning')" team
# One e-mail per error, none again while it lasts, none when it ends; the others keep what they had. Alertmanager forgets what it sent after
# data.retention, so that must be longer than the repeat.
is "the e-mails of a new error: grouped by error, never repeated while kept, no Solved" "$(am "${MAIL[@]}" -- "sed -n '/receiver: errors/,/^inhibit/p' /tmp/alertmanager.yml | grep -E 'group_by|repeat'; sed -n '/name: team/,\$p' /tmp/alertmanager.yml | grep -E 'name:|send_resolved'")" \
  "      group_by: [alertname, error]"$'\n'"      repeat_interval: 336h"$'\n'"  - name: team"$'\n'"        send_resolved: true"$'\n'"  - name: errors"$'\n'"        send_resolved: false"
kept=$(sed -n 's/.*--data.retention=\([0-9]*\)h.*/\1/p' monitoring/alertmanager/entrypoint.sh)
[ "${kept:-0}" -gt 336 ] && ok "what was sent is kept longer than the repeat" || bad "data.retention is '${kept:-unset}' h, the repeat 336 h"
# A new error is told during an outage too: inhibition would only hold its e-mail back until the outage ends, it would save none.
held() { # folder of the entrypoint -> how many alerts hold NewError back while the database is down
  local c="$run-am-$RANDOM"
  docker run -d --name "$c" --network none -v "$1:/etc/gofast:ro" --entrypoint sh "$AM" /etc/gofast/entrypoint.sh > /dev/null
  for _ in $(seq 20); do docker exec "$c" wget -q -O /dev/null http://127.0.0.1:9093/-/ready 2> /dev/null && break; sleep 0.5; done
  docker exec "$c" amtool --alertmanager.url=http://127.0.0.1:9093 alert add alertname=ServiceDown service=postgres severity=critical
  docker exec "$c" amtool --alertmanager.url=http://127.0.0.1:9093 alert add alertname=NewError app=api error=0123456789ab severity=warning
  sleep 2
  docker exec "$c" wget -q -O - http://127.0.0.1:9093/api/v2/alerts | jq '[.[]|select(.labels.alertname=="NewError")|.status.inhibitedBy[]]|length'
  docker rm -f "$c" > /dev/null
}
is "a new error is told while the database is down" "$(held "$PWD/monitoring/alertmanager")" 0
mkdir "$tmp/inhibit"; cp monitoring/alertmanager/* "$tmp/inhibit/"; chmod -R a+rX "$tmp/inhibit"
sed -i 's/^inhibit_rules:$/&\n  - source_matchers: ['"'"'alertname = "ServiceDown"'"'"']\n    target_matchers: ['"'"'alertname = "NewError"'"'"']/' "$tmp/inhibit/entrypoint.sh"
is "twin seen: an inhibition is noticed" "$(held "$tmp/inhibit")" 1
render() { am X=1 -- "amtool template render --template.glob=/etc/gofast/mail.tmpl --template.text='{{ template \"$1\" . }}'"; }
is "the e-mail's subject" "$(render gofast.subject | grep -c '^\[Apex Delivery\] ')" 1
is "the e-mail's text gives the time of Tunis" "$(render gofast.text | grep -c '(Tunis)$' | sed 's/^[1-9][0-9]*$/some/')" some
is "the e-mail's page is whole" "$(render gofast.html | grep -c '</html>')" 1

# --- 4. The compose file: what it opens and what it mounts.
cfg() { docker compose -f compose.yaml -f "$C" --env-file .env.example "$@" config --format json; }
if ! cfg > "$tmp/off.json" || ! cfg --profile monitoring > "$tmp/on.json"; then bad "docker compose cannot read the files"; fi
WATCH='["alertmanager","blackbox","fluent-bit","grafana","loki","node-exporter","prometheus"]'
is "the main up starts none of the seven" "$(jq -c --argjson w "$WATCH" '[.services|keys[]|select(IN($w[]))]' "$tmp/off.json")" '[]'
is "the profile starts the seven" "$(jq -c --argjson w "$WATCH" '[.services|keys[]|select(IN($w[]))]' "$tmp/on.json")" "$WATCH"
is "two ports, on 127.0.0.1 only" "$(jq -r --argjson w "$WATCH" '.services|to_entries[]|select(.key|IN($w[]))|.key as $k|.value.ports//[]|.[]|"\($k) \(.host_ip) \(.target)/\(.protocol)"' "$tmp/on.json")" "fluent-bit 127.0.0.1 5140/udp"$'\n'"grafana 127.0.0.1 3000/tcp"
is "nothing of the machine is mounted, only these folders, read only" "$(jq -r --argjson w "$WATCH" --arg d "$PWD/monitoring/" '.services|to_entries[]|select(.key|IN($w[]))|.value.volumes//[]|.[]|select(.type=="bind" and (((.source|startswith($d))|not) or .read_only!=true))|.source' "$tmp/on.json")" ""
# Else Docker makes the folder itself, as root, when it is missing (a rollback to a release without it), and no later checkout can fill it.
is "a missing folder is never made by Docker" "$(jq -r --argjson w "$WATCH" '[.services|to_entries[]|select(.key|IN($w[]))|.value.volumes//[]|.[]|select(.type=="bind" and .bind.create_host_path!=true)]|length' "$tmp/on.json") $(grep -c 'create_host_path: false' "$C")" "6 6"
is "each is read only, without rights, with a memory limit" "$(jq -c --argjson w "$WATCH" '[.services|to_entries[]|select(.key|IN($w[]))|select(.value.read_only!=true or .value.cap_drop!=["ALL"] or .value.mem_limit==null or .value.security_opt!=["no-new-privileges:true"])|.key]' "$tmp/on.json")" '[]'
is "every other service sends its lines, under its own name" "$(jq -c --argjson w "$WATCH" '[.services|to_entries[]|select(.key|IN($w[])|not)|select(.key!="db-setup")|select(.value.logging.driver!="syslog" or .value.logging.options.tag!=.key)|.key]' "$tmp/on.json")" '[]'
is "every long-running service is asked whether it answers" "$(jq -r --argjson w "$WATCH" '.services|keys[]|select(IN($w[])|not)|select(IN("db-setup","migrate")|not)' "$tmp/on.json")" "$(sed -nE '/job_name: service$/,/relabel/s/.*labels: \{ service: ([a-z0-9-]+).*/\1/p' monitoring/prometheus/prometheus.yml | sort)"
# Every error of PostgreSQL otherwise quotes the row ("Key (phone_e164)=(+216...) already exists") and the statement.
is "PostgreSQL's lines quote no row and no statement" "$(jq -c '[.services.postgres.command[]|select(IN("log_error_verbosity=terse","log_min_error_statement=panic"))]' "$tmp/off.json")" '["log_error_verbosity=terse","log_min_error_statement=panic"]'
is "the dashboards are JSON and link to each other" "$(jq -r '"\(.uid)>\(.links[].url)"' monitoring/grafana/dashboards/gofast.json monitoring/grafana/dashboards/errors.json | tr '\n' ' ')" "gofast>/d/gofast-errors gofast-errors>/d/gofast "

# --- 5. The error tracker end to end, with the files of the repo: a line as Docker sends it, fluent-bit, Loki's ruler, Alertmanager.
if docker run --rm --network none -v "$PWD/monitoring/loki:/etc/gofast:ro" "$LOKI" -config.file=/etc/gofast/loki.yml -verify-config > "$tmp/loki.log" 2>&1; then ok "loki.yml is valid"; else bad "loki.yml"; tail -n 5 "$tmp/loki.log"; fi
# A network of its own for each, with no way out. The ruler looks every 10 s here instead of every minute.
pipeline() { # name, sed of fluent-bit.yaml, sed of errors.yml -> "<rules loaded> <health> | <NewError titles>"
  local n="$run-$1" d="$tmp/$1" got=""
  mkdir -p "$d"; cp -R monitoring/fluent-bit monitoring/loki monitoring/alertmanager "$d/"
  sed -i "$2" "$d/fluent-bit/fluent-bit.yaml"; sed -i "s/interval: 1m/interval: 10s/; $3" "$d/loki/rules/fake/errors.yml"; chmod -R a+rX "$d"
  docker network create --internal "$n-net" > /dev/null
  docker run -d --name "$n-am" --network "$n-net" --network-alias alertmanager -v "$d/alertmanager:/etc/gofast:ro" --entrypoint sh "$AM" /etc/gofast/entrypoint.sh > /dev/null
  docker run -d --name "$n-loki" --network "$n-net" --network-alias loki -v "$d/loki:/etc/gofast:ro" "$LOKI" -config.file=/etc/gofast/loki.yml > /dev/null
  docker run -d --name "$n-fb" --network "$n-net" --network-alias fluent-bit -v "$d/fluent-bit:/etc/gofast:ro" "$FB" /fluent-bit/bin/fluent-bit -c /etc/gofast/fluent-bit.yaml > /dev/null
  in_net() { docker exec "$n-am" "$@" 2> /dev/null; }
  for _ in $(seq 60); do in_net wget -q -O /dev/null http://loki:3100/ready && break; sleep 1; done
  send() { in_net sh -c "printf '%s' '<30>1 $(date -u +%Y-%m-%dT%H:%M:%S.000000Z) host api 1 api - $1' | nc -u -w 1 fluent-bit 5140"; }
  told() { in_net wget -q -O - http://127.0.0.1:9093/api/v2/alerts | jq -r '[.[]|select(.labels.alertname=="NewError")|.annotations.summary]|sort|join(";")'; }
  # A broken error, which has no field: the rule must leave it out. Then a whole one: when it is told, the first has been read too.
  send '{"event":"app_error",broken'
  # One from outside: the mail has no page (a stranger can write a sentence there) and no dot.
  send '{"event":"app_error","app":"web","error":"ba9876543210","title":"XError at a@b.js:1:2 in /call-us/now","times":1}'
  send '{"event":"app_error","app":"api","error":"0123456789ab","title":"Error at total@orders.service.ts","times":1}'
  for _ in $(seq 12); do
    sleep 5
    got=$(told); [ -n "$got" ] || continue
    sleep 12; got=$(told); break # Loki may have looked between two lines: one more look (every 10 s here) sees all of them
  done
  echo "$(in_net wget -q -O - http://loki:3100/prometheus/api/v1/rules | jq -r '[.data.groups[].rules[]|"\(.name) \(.health)"]|join(";")') | $got"
  docker rm -f "$n-am" "$n-loki" "$n-fb" > /dev/null; docker network rm "$n-net" > /dev/null
}
pipeline ok '' '' > "$tmp/p.ok" &
pipeline nolabel 's/,$kind\b//' '' > "$tmp/p.nolabel" &
pipeline norules '' 's/^groups:/group:/' > "$tmp/p.norules" &
pipeline loose '' 's/ | error!=""//' > "$tmp/p.loose" &
wait
is "an error line becomes an alert, though another line is broken" "$(cat "$tmp/p.ok")" "NewError ok | New error: Error at total@orders.service.ts;New error: XError at a@b·js:1:2"
is "twin seen: without the label no alert" "$(cat "$tmp/p.nolabel")" "NewError ok | "
is "twin seen: a broken rule file is not loaded" "$(sed 's/^ *|/none |/' "$tmp/p.norules")" "none | "
is "twin seen: a rule that keeps the broken line tells an error with no title" "$(grep -c 'New error: ;\|New error: $\|;New error:$\|New error:;' "$tmp/p.loose")" 1

[ "$fail" = 0 ] && echo "monitoring tests: all passed" || echo "monitoring tests: FAILED"
exit "$fail"
