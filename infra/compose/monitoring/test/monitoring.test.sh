#!/usr/bin/env bash
# WC8 (#32): tests of the watch over the server, with the real programs in their pinned images. No stack needed, only Docker.
#   bash infra/compose/monitoring/test/monitoring.test.sh
# Each check has twins: a copy with one line broken, which must fail (they run side by side).
# shellcheck disable=SC2015 # ok and bad always succeed
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 2 # infra/compose
C=compose.monitoring.yaml
image() { sed -n "s#^ *image: \($1@sha256:[0-9a-f]*\).*#\1#p" "$C"; }
PROM=$(image prom/prometheus); AM=$(image prom/alertmanager); FB=$(image fluent/fluent-bit)
tmp=$(mktemp -d) || exit 2
trap 'rm -rf "$tmp"' EXIT
chmod 755 "$tmp"
fail=0
ok() { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: '$2' instead of '$3'"; fi; }
for i in "$PROM" "$AM" "$FB"; do docker pull -q "$i" > /dev/null || { echo "cannot pull $i"; exit 2; }; done

# --- 1. The alert rules (alerts.test.yml).
rules() { docker run --rm --network none -v "$1:/etc/gofast:ro" -v "$PWD/monitoring/test:/t:ro" --entrypoint promtool "$PROM" test rules /t/alerts.test.yml > "$1.log" 2>&1; }
# --- 2. The redaction (redact.in, redact.out).
# A line marked <CADDY>, <PGBOUNCER> or <API> comes from that service. The inputs run side by side; the order of the keys changes from run to run.
redact() {
  local i f
  for i in any caddy pgbouncer api; do
    f=(); [ "$i" != any ] && f=(-F modify -p "add=service $i" -m '*')
    docker run --rm --network none -v "$1:/e:ro" -v "$tmp/in.$i:/in:ro" "$FB" /fluent-bit/bin/fluent-bit -q -f 0.2 -i tail -p path=/in \
      -p read_from_head=true -p exit_on_eof=true "${f[@]}" -F lua -p script=/e/redact.lua -p call=redact -m '*' -o stdout -p format=json_lines -p json_date_key=false 2>&1 |
      jq -Sc . > "$1.$i" 2>&1 &
  done
  wait
  cat "$1.any" "$1.caddy" "$1.pgbouncer" "$1.api" > "$1.log"
  cmp -s "$1.log" monitoring/test/redact.out
}
sed -nE '/^<(CADDY|PGBOUNCER|API)>/!{s/<ESC>/\x1b/g;p}' monitoring/test/redact.in > "$tmp/in.any"
for i in caddy pgbouncer api; do sed -n "s/^<${i^^}>//p" monitoring/test/redact.in > "$tmp/in.$i"; done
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
  local t=$SECONDS n
  n=$(docker run --rm --network none -v "$1:/e/redact.lua:ro" -v "$tmp/long:/in:ro" "$FB" /fluent-bit/bin/fluent-bit -q -f 0.2 -i tail -p path=/in -p buffer_chunk_size=64k -p buffer_max_size=64k \
    -p read_from_head=true -p exit_on_eof=true -F lua -p script=/e/redact.lua -p call=redact -m '*' -o stdout -p format=json_lines 2>&1 | grep -c '"log"')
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
is "e-mail and watchdog: a valid configuration" "$(am "${MAIL[@]}" ALERT_WATCHDOG_URL=https://watch.example.tn/abc -- "$CHECK; grep -c -e email_configs -e webhook_configs /tmp/alertmanager.yml")" "valid"$'\n'2
is "the password and the watchdog's address are in files only the container reads" "$(am "${MAIL[@]}" ALERT_WATCHDOG_URL=https://watch.example.tn/abc -- 'grep -c -e FAKE -e watch.example /tmp/alertmanager.yml; cat /tmp/smtp-password; echo; stat -c %a /tmp/smtp-password')" "0"$'\n'"FAKE'pass: #1"$'\n'600
is "half the e-mail settings: refused" "$(am ALERT_EMAIL_TO=a@example.tn -- 'echo started')" "alertmanager: the five ALERT_* e-mail settings go together"
is "a quote in an address: refused" "$(am "ALERT_EMAIL_TO=a'b@example.tn" -- 'echo started')" "alertmanager: an ALERT_* setting holds a quote or a new line"
route() { am X=1 -- "amtool config routes test --config.file=/tmp/alertmanager.yml $1"; }
is "Watchdog goes to the watchdog only" "$(route alertname=Watchdog)" watchdog
is "ServiceDown goes to the team" "$(route 'alertname=ServiceDown service=api')" team
render() { am X=1 -- "amtool template render --template.glob=/etc/gofast/mail.tmpl --template.text='{{ template \"$1\" . }}'"; }
is "the e-mail's subject" "$(render gofast.subject | grep -c '^\[GOFAST\] ')" 1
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
is "the dashboard is JSON" "$(jq -r .uid monitoring/grafana/dashboards/gofast.json)" gofast

[ "$fail" = 0 ] && echo "monitoring tests: all passed" || echo "monitoring tests: FAILED"
exit "$fail"
