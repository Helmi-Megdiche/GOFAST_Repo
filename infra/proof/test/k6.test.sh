#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies and fake scripts are meant to expand in the child shell
# Tests for infra/proof/k6/load.sh (ZC5, #235). Fake docker, getent and node on PATH: no network, no daemon, no real host. The
# scripts run from a copy in a temp tree. plan.mjs runs for real. Run: bash infra/proof/test/k6.test.sh
# RV-12: the suite also runs against broken copies ("twins"); each one MUST make it fail. Fake values only.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
PROOF=$(cd "$HERE/.." && pwd)
REAL_NODE=$(command -v node)
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0

check() { local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); echo "  ok   $name"
  else fail=$((fail+1)); echo "  FAIL $name"; fi
  return 0; }

T="$TMP/repo"; K="$T/infra/proof/k6"
mkdir -p "$K" "$T/infra/proof/zap" "$T/infra/proof/lib" "$T/infra/compose/smoke"
cp "$PROOF"/k6/load.sh "$PROOF"/k6/plan.mjs "$PROOF"/k6/report.mjs "$PROOF"/k6/script.js "$K/"
cp "$PROOF"/zap/targets.sh "$T/infra/proof/zap/"
cp "$PROOF"/lib/staging-only.sh "$T/infra/proof/lib/"
[ -z "${TWIN_FILE:-}" ] || sed -i "$TWIN_SED" "$K/$TWIN_FILE"
printf 'SITE_URL=https://localhost:18443\nCOMPOSE_PROFILES=setup\n' > "$T/infra/compose/smoke/smoke.env"

BIN="$TMP/bin"; mkdir -p "$BIN"
cat > "$BIN/getent" <<'EOF2'
#!/usr/bin/env bash
for pair in $FAKE_DNS; do
  if [ "${pair%%=*}" = "$2" ]; then echo "${pair#*=} STREAM $2"; exit 0; fi
done
exit 2
EOF2
# records argv and env; plays the smoke stack and k6 (stdin, the summary it writes, a stop)
cat > "$BIN/docker" <<'EOF2'
#!/usr/bin/env bash
echo "docker $*" >> "$STATE/calls"; env >> "$STATE/env"
case "$1" in
  compose)
    case " $* " in
      *" ps -q caddy "*) echo cid-caddy ;;
      *" ps "*) printf '%s\n' ${FAKE_SERVICES:-caddy api redis} ;;
      *" exec -T api "*) printf 'development\n\n' ;;
    esac ;;
  inspect) echo "${FAKE_IP-172.30.0.7}" ;;
  run)
    cat > "$STATE/stdin"
    out=""; for a in "$@"; do case "$a" in *:/out:rw) out=${a%:/out:rw} ;; esac; done
    stat -c '%a' "$out/.." "$out" > "$STATE/modes"
    cp -rp "$TMPDIR/." "$STATE/snap"
    if [ "${FAKE_K6:-}" = hang ]; then
      : > "$STATE/running"
      for _ in $(seq 100); do [ ! -f "$STATE/killed" ] || break; /bin/sleep 0.1; done
    fi
    [ -z "${FAKE_SUMMARY:-}" ] || cp "$FAKE_SUMMARY" "$out/summary.json"
    [ ! -f "$STATE/leak" ] || cat "$STATE/leak" >> "$out/summary.json"
    exit "${FAKE_K6_RC:-0}" ;;
  kill) : > "$STATE/killed" ;;
esac
exit 0
EOF2
# plan.mjs is the real one; report.mjs is recorded, or real when FAKE_REPORT=real
cat > "$BIN/node" <<EOF2
#!/usr/bin/env bash
echo "node \$*" >> "\$STATE/calls"
case "\$1" in
  *report.mjs)
    [ "\${FAKE_REPORT:-}" != real ] || exec "$REAL_NODE" "\$@"
    echo summary > "\$3/summary.md"; exit "\${FAKE_REPORT_RC:-0}" ;;
  *) exec "$REAL_NODE" "\$@" ;;
esac
EOF2
chmod +x "$BIN"/*

H=100.64.0.10; VPN=10.9.8.7
SITE=staging.gofast.test; BO=bo.gofast.test
DNS="$SITE=$H driver.$SITE=$H $BO=$VPN"
PW_FAKE='fake-pw-"q"\x-98765'
CA_FAKE=$(printf -- '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n' | base64 | tr -d '\n')
creds() { # [name to leave out]
  local n name
  for ((n = 1; n <= 20; n++)); do
    name=$(printf 'customer%02d' "$n")
    [ "$name" = "${1:-}" ] || printf '%s\tcookie\tsession=FAKEsid-%s-0123456789\n' "$name" "$name"
  done
  [ "${1:-}" = agent ] || printf 'agent\tcookie\tsession=FAKEsid-agent-0123456789\r\n'
  [ "${1:-}" = site ] || printf 'site\tbasic\tgofast:%s\n' "$PW_FAKE"
  [ "${1:-}" = caddy ] || printf 'caddy\tca\t%s\n' "$CA_FAKE"
  [ "${1:-}" = senders ] || printf 'senders\tfake\tyes\n'
  [ "${1:-}" = orders ] || printf 'orders\tcount\t42\n'
}
creds > "$TMP/creds"
SECRETS="$TMP/patterns"
{ printf 'FAKEsid\nfake-pw\n'; printf 'gofast:%s' "$PW_FAKE" | base64; } > "$SECRETS"

# the summary of a run that went well, for the real report
PLAN_FILE="$PROOF/k6/plan.mjs" "$REAL_NODE" --input-type=module -e '
  const { pathToFileURL } = await import("node:url");
  const { plan } = await import(pathToFileURL(process.env.PLAN_FILE).href);
  const p = plan({ orders_per_hour: 600, minutes: 2, p95_ms: 5000 }), m = {};
  const c = (n) => ({ values: { count: n } });
  for (const o of p.operations) Object.assign(m, { [`t_${o}`]: { values: { med: 1, "p(95)": 2, max: 3 } }, [`ok_${o}`]: c(1), [`refused_${o}`]: c(0), [`error_${o}`]: c(0) });
  for (const [n, s] of Object.entries(p.scenarios)) for (const k of ["began", "ran"]) m[`${k}_${n}`] = c(s.expected);
  Object.assign(m, { load_ms: { values: { value: 120001 } }, orders_left: c(0), setup_done: c(1), teardown_done: c(1) });
  console.log(JSON.stringify({ metrics: m }));
' > "$TMP/summary.json" || exit 1

# run <case> [VAR=value ...] -- <load.sh args>: stdin is the credential file; sets RC, STATE, OUTDIR and REST (unread stdin)
run() {
  local envs=()
  STATE="$TMP/run/$1"; shift; rm -rf "$STATE"; mkdir -p "$STATE/tmp"; : > "$STATE/calls"; : > "$STATE/env"
  while [ "$1" != -- ]; do envs+=("$1"); shift; done; shift
  OUTDIR="$STATE/out"
  { env -i PATH="$BIN:$PATH" HOME="$TMP" STATE="$STATE" TMPDIR="$STATE/tmp" FAKE_DNS="$DNS" ${envs[@]+"${envs[@]}"} \
      bash ${BASHX:+"$BASHX"} "$K/load.sh" "$@" > "$STATE/stdout" 2> "$STATE/stderr"; RC=$?; cat > "$STATE/rest"; } < "${CREDS:-$TMP/creds}"
}
STG=(GOFAST_ENV=staging "STAGING_DOMAIN=$SITE" "STAGING_HOST=$H" "DRIVER_DOMAIN=driver.$SITE" "BACKOFFICE_DOMAIN=$BO:8443" "VPN_ADDRESS=$VPN")
FIG=(--orders-per-hour 600 --minutes 2 --p95-ms 5000)
not_started() { ! grep -q "^docker run" "$STATE/calls"; }
no_secret() {
  check "$1: no secret in any argv, env, stdout or stderr" bash -c '! grep -aqF -f "$2" "$1/calls" "$1/env" "$1/stdout" "$1/stderr"' _ "$STATE" "$SECRETS"
}

suite_args() {
  local one out="$TMP/run/a/out"
  for one in orders-per-hour minutes p95-ms; do
    local args=("${FIG[@]}") i kept=()
    for ((i = 0; i < ${#args[@]}; i += 2)); do [ "${args[i]}" = "--$one" ] || kept+=("${args[i]}" "${args[i + 1]}"); done
    run a -- local "${kept[@]}" --out "$out"
    check "missing --$one: exit 64, named, nothing run, stdin not read" bash -c '[ "$1" = 64 ] && grep -q "missing --$2" "$3/stderr" && [ ! -s "$3/calls" ] && cmp -s "$3/rest" "$4"' _ "$RC" "$one" "$STATE" "$TMP/creds"
  done
  run a -- local "${FIG[@]}"; check "no --out: exit 64" test "$RC" = 64
  run a -- https://shop.gofast.test "${FIG[@]}" --out "$out"; check "a URL as target: exit 64" test "$RC" = 64
  run a -- local --sweep --out x; check "--sweep takes nothing else" test "$RC" = 64
  run a -- local --orders-per-hour 601 --minutes 2 --p95-ms 5000 --out "$out"
  check "above the ceiling: exit 2, no docker, stdin not read" bash -c '[ "$1" = 2 ] && ! grep -q "^docker" "$2/calls" && cmp -s "$2/rest" "$3"' _ "$RC" "$STATE" "$TMP/creds"
  mkdir -p "$TMP/full"; : > "$TMP/full/.kept"
  run a -- local "${FIG[@]}" --out "$TMP/full"
  check "--out not empty: exit 2, no docker" bash -c '[ "$1" = 2 ] && ! grep -q "^docker" "$2/calls" && [ -f "$3/.kept" ]' _ "$RC" "$STATE" "$TMP/full"
  BASHX=-x run x -- local "${FIG[@]}" --out "$TMP/run/x/out"
  check "bash -x: exit 2, nothing run, stdin not read, no secret traced" bash -c '[ "$1" = 2 ] && [ ! -s "$2/calls" ] && cmp -s "$2/rest" "$3" && ! grep -aqF -f "$4" "$2/stderr"' _ "$RC" "$STATE" "$TMP/creds" "$SECRETS"
}
suite_guard() {
  local one
  run g -- local "${FIG[@]}" --out "$TMP/run/g/out"; check "the smoke stack passes" test "$RC" = 0
  run g "FAKE_SERVICES=caddy api worker" -- local "${FIG[@]}" --out "$TMP/run/g/out"
  check "local with a worker: exit 2, nothing started, stdin not read, said as k6" bash -c '[ "$1" = 2 ] && ! grep -q "^docker run" "$2/calls" && cmp -s "$2/rest" "$3" && grep -q "^k6: refused: " "$2/stderr"' _ "$RC" "$STATE" "$TMP/creds"
  run g "${STG[@]}" STAGING_DOMAIN=gofast.tn "FAKE_DNS=gofast.tn=$H $DNS" -- staging "${FIG[@]}" --out "$TMP/run/g/out"
  check "a .tn site: exit 2, docker never called" bash -c '[ "$1" = 2 ] && ! grep -q "^docker" "$2/calls"' _ "$RC" "$STATE"
  run g "${STG[@]}" GOFAST_ENV= -- staging --sweep; check "staging without GOFAST_ENV, sweep too: exit 2" bash -c '[ "$1" = 2 ] && ! grep -q "^docker" "$2/calls"' _ "$RC" "$STATE"
  for one in customer01 customer20 agent caddy senders orders; do
    creds "$one" > "$TMP/short"
    CREDS="$TMP/short" run c -- local "${FIG[@]}" --out "$TMP/run/c/out"
    check "no line for $one: exit 2, k6 not started" bash -c '[ "$1" = 2 ] && ! grep -q "^docker run" "$2"' _ "$RC" "$STATE/calls"
  done
  sed 's/^senders\tfake\tyes$/senders\tfake\tno/' "$TMP/creds" > "$TMP/short"
  CREDS="$TMP/short" run c -- local "${FIG[@]}" --out "$TMP/run/c/out"; check "senders not fake: exit 2" bash -c '[ "$1" = 2 ]' _ "$RC"
  creds site > "$TMP/short"
  CREDS="$TMP/short" run c "${STG[@]}" -- staging "${FIG[@]}" --out "$TMP/run/c/out"
  check "no basic line on staging: exit 2, k6 not started" bash -c '[ "$1" = 2 ] && ! grep -q "^docker run" "$2"' _ "$RC" "$STATE/calls"
  run c FAKE_IP=caddy -- local "${FIG[@]}" --out "$TMP/run/c/out"; check "no address for caddy: exit 2, k6 not started" bash -c '[ "$1" = 2 ] && ! grep -q "^docker run" "$2"' _ "$RC" "$STATE/calls"
}
suite_run() {
  local i run_line
  run s "${STG[@]}" -- staging "${FIG[@]}" --out "$TMP/run/s/out"
  check "a correct staging run passes" test "$RC" = 0
  no_secret "staging run"
  run_line=$(grep "^docker run " "$STATE/calls")
  for i in "--rm --name k6-" "--network bridge " "--cap-drop ALL " "--security-opt no-new-privileges " "--read-only " \
    "--tmpfs /work:rw,noexec,nosuid,nodev,size=4m,mode=0700,uid=12345,gid=12345 " "script.js:/k6/script.js:ro " \
    "-e K6_NO_USAGE_REPORT=true -e K6_AUTO_EXTENSION_RESOLUTION=false " "-e HTTPS_PROXY= " \
    "grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e -c " \
    "export SSL_CERT_DIR=/work/ca; exec k6 run --quiet --no-usage-report /k6/script.js"; do
    check "k6 is run with: $i" grep -qF -- "$i" <<< "$run_line"
  done
  check "no REST API address, no cloud, no TLS skip, the usage report off" bash -c '! grep -Eq -- "--address|K6_ADDRESS| cloud |insecure" <<< "$1"' _ "$run_line"
  check "stdin: the certificate on the first line, then the config as JSON with the pinned addresses" "$REAL_NODE" -e '
      const [ca, config] = require("fs").readFileSync(process.argv[1], "utf8").split("\n"), c = JSON.parse(config);
      const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) { console.error(a, b); process.exit(1); } };
      eq(ca, process.argv[2]); eq(c.staging, true); eq(c.basic, "gofast:" + process.argv[3]);
      eq([c.site, c.backoffice], [{ origin: "https://staging.gofast.test" }, { origin: "https://bo.gofast.test:8443" }]);
      eq(c.hosts, { "staging.gofast.test:443": "100.64.0.10:443", "bo.gofast.test:8443": "10.9.8.7:8443" });
      eq([c.customers.length, c.customers[0], c.agent], [20, "session=FAKEsid-customer01-0123456789", "session=FAKEsid-agent-0123456789"]);
      eq([c.plan.orders_per_hour, c.plan.minutes, c.plan.p95_ms], [600, 2, 5000]);
    ' "$STATE/stdin" "$CA_FAKE" "$PW_FAKE"
  check "no host file of the work dir holds a secret, and it is gone" bash -c '! grep -rqaF -f "$2" "$1/snap" && [ -z "$(ls -A "$1/tmp")" ]' _ "$STATE" "$SECRETS"
  check "--out: 0700, its raw directory writable by k6" bash -c '[ "$(tr "\n" " " < "$1")" = "700 777 " ]' _ "$STATE/modes"
  check "the report is told the exit, the plan, the target and the orders before" grep -Eq "report.mjs run .*/out 0 \{\"orders_per_hour\":600.* staging 42 " "$STATE/calls"
  run l -- local "${FIG[@]}" --out "$TMP/run/l/out"
  check "local: caddy's address on the compose network, no basic" bash -c 'grep -q -- "--network gofast_default " "$1/calls" && grep -qF "\"hosts\":{\"localhost:18443\":\"172.30.0.7:443\",\"localhost:18444\":\"172.30.0.7:8443\"}" "$1/stdin" && grep -qF "\"basic\":null" "$1/stdin"' _ "$STATE"
  run l FAKE_REPORT=real "FAKE_SUMMARY=$TMP/summary.json" -- local "${FIG[@]}" --out "$TMP/run/l/out"
  check "the real report on a good summary: PASS, summary.md and result.json" bash -c '[ "$1" = 0 ] && head -1 "$2/summary.md" | grep -q PASS && grep -q "\"exit\": 0" "$2/result.json"' _ "$RC" "$OUTDIR"
  run l FAKE_REPORT=real -- local "${FIG[@]}" --out "$TMP/run/l/out"
  check "no summary: exit 3, the sweep named" bash -c '[ "$1" = 3 ] && grep -q "\-\-sweep" "$2/stderr"' _ "$RC" "$STATE"
  run l FAKE_REPORT=real FAKE_K6_RC=107 "FAKE_SUMMARY=$TMP/summary.json" -- local "${FIG[@]}" --out "$TMP/run/l/out"; check "k6 failed: exit 3" test "$RC" = 3
  run l CONFIG=x SECRETS=x CRED=x BASIC=x basic_json=x cookies=x -- local "${FIG[@]}" --out "$TMP/run/l/out"
  check "names the caller exported: no secret in docker's environment" bash -c '[ "$1" = 0 ] && ! grep -qaF -f "$3" "$2/env"' _ "$RC" "$STATE" "$SECRETS"
  check "k6 is stopped before the verdict, even when its client died" bash -c 'grep -n "^docker stop --signal=INT -t 120 k6-\|report.mjs run" "$1" | head -1 | grep -q "docker stop"' _ "$STATE/calls"
  run l FAKE_REPORT_RC=1 -- local "${FIG[@]}" --out "$TMP/run/l/out"; check "too slow: exit 1" test "$RC" = 1
  run l FAKE_REPORT_RC=9 -- local "${FIG[@]}" --out "$TMP/run/l/out"; check "a crashed report is incomplete" test "$RC" = 3
  run w FAKE_REPORT=real "FAKE_SUMMARY=$TMP/summary.json" -- local --sweep
  check "sweep: exit 0, no plan, nothing left behind" bash -c '[ "$1" = 0 ] && grep -qF "\"plan\":null" "$2/stdin" && [ -z "$(ls -A "$2/tmp")" ] && ! grep -q plan.mjs "$2/calls"' _ "$RC" "$STATE"
  run w FAKE_REPORT=real -- local --sweep; check "sweep with no answer from k6: exit 3" test "$RC" = 3
}
suite_leak() {
  local one
  for one in "FAKEsid-agent-0123456789" "$PW_FAKE" "$(printf 'gofast:%s' "$PW_FAKE" | base64)"; do
    STATE="$TMP/run/k"; rm -rf "$STATE"; mkdir -p "$STATE/tmp"; : > "$STATE/calls"; printf '%s\n' "$one" > "$STATE/leak"
    env -i PATH="$BIN:$PATH" STATE="$STATE" TMPDIR="$STATE/tmp" FAKE_DNS="$DNS" "FAKE_SUMMARY=$TMP/summary.json" "${STG[@]}" \
      bash "$K/load.sh" staging "${FIG[@]}" --out "$STATE/out" < "$TMP/creds" > "$STATE/stdout" 2> "$STATE/stderr"; RC=$?
    check "a leak (${one:0:7}): exit 4, the report's files deleted, said without the value" bash -c '[ "$1" = 4 ] && [ -z "$(find "$2/out" -type f)" ] && grep -q "a secret was in the report" "$2/stderr" && ! grep -qaF -f "$3" "$2/stderr"' _ "$RC" "$STATE" "$SECRETS"
  done
}
# TERM and INT while k6 runs: k6 is stopped once, the run never passes
suite_stop() {
  local sig pid i
  for sig in TERM INT; do
    STATE="$TMP/run/i$sig"; rm -rf "$STATE"; mkdir -p "$STATE/tmp"; : > "$STATE/calls"
    env --default-signal=INT -i PATH="$BIN:$PATH" STATE="$STATE" TMPDIR="$STATE/tmp" FAKE_DNS="$DNS" FAKE_K6=hang FAKE_SUMMARY="$TMP/summary.json" \
      bash "$K/load.sh" local "${FIG[@]}" --out "$STATE/out" < "$TMP/creds" > "$STATE/stdout" 2> "$STATE/stderr" &
    pid=$!
    for ((i = 0; i < 100; i++)); do [ -f "$STATE/running" ] && break; sleep 0.1; done
    kill -"$sig" "$pid"; wait "$pid"; RC=$?
    check "$sig: exit 3, the sweep named" bash -c '[ "$1" = 3 ] && grep -q "\-\-sweep" "$2/stderr"' _ "$RC" "$STATE"
    check "$sig: k6 is sent one INT" bash -c '[ "$(grep -c "^docker kill --signal=INT k6-" "$1")" = 1 ]' _ "$STATE/calls"
    check "$sig: the report is not told that k6 ended well" grep -Eq "report.mjs run .*/out 130 " "$STATE/calls"
    check "$sig: the work dir is gone" bash -c '[ -z "$(ls -A "$1/tmp")" ]' _ "$STATE"
  done
}

GROUPS_ALL="args guard run leak stop"
if [ "${1:-}" = --no-twins ]; then
  "suite_$2" # a twin runs the one group that must see its break
else
  echo "== load.sh"
  for g in $GROUPS_ALL; do "suite_$g"; done
  echo "== twins (each broken copy must fail the suite)"
  twin() { # group name sed
    local g=$1; shift
    (
      f="$PROOF/k6/load.sh"
      if cmp -s "$f" <(sed "$2" "$f"); then echo "  FAIL twin $1: the sed program changed nothing"
      else
        n=$(TWIN_FILE=load.sh TWIN_SED=$2 bash "$0" --no-twins "$g" 2>&1 | grep -c '^  FAIL')
        if [ "$n" -gt 0 ]; then echo "  ok   twin $1 fails the suite ($n checks)"; else echo "  FAIL twin $1 passed the suite"; fi
      fi
    ) > "$TMP/twin-$1" &
    while [ "$(jobs -rp | wc -l)" -ge 4 ]; do wait -n; done
  }
  twin args xtrace '/MUT-xtrace/d'
  twin args noperhour '/MUT-noperhour/d'
  twin args nominutes '/MUT-nominutes/d'
  twin args nop95 '/MUT-nop95/d'
  twin args plan '/MUT-plan/s/|| exit 2/|| true/'
  twin args out '/MUT-out/d'
  twin guard guard 's/^zap_targets "\$TARGET".*/STAGING=0; EGRESS_NET=bridge; SITE_DIAL=a:1; BACKOFFICE_DIAL=a:2; SITE_ORIGIN=x; BACKOFFICE_ORIGIN=y/'
  for m in cred agent ca fake count basic; do twin guard "$m" "/MUT-$m\$/s/zap_refuse \"[^\"]*\"/:/"; done
  twin leak leak 's/if \[ "\$found" != 1 \]; then # MUT-leak/if false; then/'
  twin stop stop 's/dk kill --signal=INT "\$NAME"/:/'
  twin stop stopped '/MUT-stopped/d'
  twin stop stopverdict '/MUT-stopverdict/d'
  twin run crash '/MUT-crash/d'
  twin run exported '/MUT-exported/d'
  twin run outlive '/MUT-outlive/d'
  twin run tmpfs-open 's/mode=0700/mode=0777/'
  twin run secret-in-argv 's/--entrypoint sh "\$K6_IMAGE"/--entrypoint sh -e "C=$CONFIG" "$K6_IMAGE"/'
  wait
  for f in "$TMP"/twin-*; do
    cat "$f"
    if grep -q '^  ok' "$f"; then pass=$((pass + 1)); else fail=$((fail + 1)); fi
  done
  # every guard mark has a twin
  while read -r m; do check "a twin for $m" test -f "$TMP/twin-${m#MUT-}"; done < <(grep -o 'MUT-[a-z0-9]*' "$PROOF/k6/load.sh" | sort -u)
fi
echo "k6.test.sh: $pass passed, $fail failed"
[ "$fail" = 0 ]
