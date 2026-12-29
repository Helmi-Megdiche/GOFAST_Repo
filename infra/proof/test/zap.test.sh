#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies and fake scripts are meant to expand in the child shell
# Tests for infra/proof/zap/targets.sh and zap.sh (#235). Fake docker, getent, openssl and node on PATH: no network, no daemon,
# no real host. The scripts run from a copy in a temp tree. Run: bash infra/proof/test/zap.test.sh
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

# --- the tree the scripts run from, with the twin's edit ---
T="$TMP/repo"; Z="$T/infra/proof/zap"
mkdir -p "$Z" "$T/infra/proof/lib" "$T/infra/compose/smoke" "$T/infra/docker" "$T/packages/contract/dist"
cp "$PROOF"/zap/targets.sh "$PROOF"/zap/zap.sh "$Z/"
cp "$PROOF"/lib/staging-only.sh "$T/infra/proof/lib/"
[ -z "${TWIN_FILE:-}" ] || sed -i "$TWIN_SED" "$Z/$TWIN_FILE"
echo 'ARG NODE_IMAGE=node:24-slim@sha256:0000' > "$T/infra/docker/api.Dockerfile"
echo 'openapi: 3.1.0' > "$T/packages/contract/dist/openapi.bundled.yaml"
smoke_env() { printf 'SITE_URL=%s\nCOMPOSE_PROFILES=%s\n' "$1" "$2" > "$T/infra/compose/smoke/smoke.env"; }
smoke_env https://localhost:18443 setup

BIN="$TMP/bin"; mkdir -p "$BIN"
cat > "$BIN/getent" <<'EOF2'
#!/usr/bin/env bash
for pair in $FAKE_DNS; do
  if [ "${pair%%=*}" = "$2" ]; then a=${pair#*=}; for x in ${a//,/ }; do echo "$x STREAM $2"; done; exit 0; fi
done
exit 2
EOF2
cat > "$BIN/openssl" <<'EOF2'
#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do case "$1" in -keyout | -out) echo fake > "$2"; shift ;; esac; shift; done
EOF2
# records argv and env of every call; plays the smoke stack, the gate (stdin, ready.json, gate-stats.json) and ZAP
cat > "$BIN/docker" <<'EOF2'
#!/usr/bin/env bash
echo "docker $*" >> "$STATE/calls"; env >> "$STATE/env"
mount_of() { local a; for a in "${@:2}"; do case "$a" in *":$1:"*) echo "${a%%":$1:"*}" ;; esac; done; }
case "$1" in
  compose)
    case " $* " in
      *" ps "*) [ "${FAKE_PS_FAIL:-}" = "" ] || exit 1; printf '%s\n' ${FAKE_SERVICES:-caddy api redis} ;;
      *" exec -T api "*) printf '%s\n%s\n' "${FAKE_NODE_ENV-development}" "${FAKE_APP_ENV:-}" ;;
    esac ;;
  create)
    [ "${FAKE_CREATE:-}" != fail ] || { echo "Error: no such image" >&2; exit 1; }
    name=""; prev=""; for a in "$@"; do [ "$prev" != --name ] || name=$a; prev=$a; done
    mount_of /work "$@" > "$STATE/$name.work" ;;
  start)
    name=${*: -1}; work=$(cat "$STATE/$name.work"); cat > "$STATE/$name.stdin"
    cp "$work/gate.json" "$STATE/$name.json"
    echo '{}' > "$work/ids.json"
    if [ "${FAKE_GATE:-}" = refuse ]; then echo '{"ok":false,"reason":"wrong role"}' > "$work/ready.json"; exit 2; fi
    echo '{"ok":true,"waf":"passing"}' > "$work/ready.json" ;;
  stop) echo '{"requests":1}' > "$(cat "$STATE/${*: -1}.work")/gate-stats.json" ;;
  run)
    name=""; prev=""; for a in "$@"; do [ "$prev" != --name ] || name=$a; prev=$a; done
    wrk=$(mount_of /zap/wrk "$@")
    cp -rp "$TMPDIR/." "$STATE/snap-$name"
    stat -c '%a' "$wrk" "$wrk/raw" "$wrk/spec.json" "$wrk/plan.yaml" > "$STATE/$name.modes"
    case "${FAKE_ZAP:-}" in
      fail) echo "INFO quiet line"; echo "ERROR Automation plan failures: openapi"; exit 1 ;;
      warn) exit 2 ;;
      hang) echo "$$" > "$STATE/$name.pid"; exec /bin/sleep 30 ;;
    esac
    echo '{}' > "$wrk/raw/raw.json" ;;
  rm) for a in "$@"; do [ ! -f "$STATE/$a.pid" ] || kill "$(cat "$STATE/$a.pid")" 2> /dev/null; done ;;
esac
exit 0
EOF2
cat > "$BIN/node" <<'EOF2'
#!/usr/bin/env bash
echo "node $*" >> "$STATE/calls"
case "$(basename "$1") $2" in
  "spec.mjs ops") echo '[{"operationId":"getMe","method":"GET","path":"/v1/me"}]' ;;
  "spec.mjs spec") echo '{}' > "${*: -1}" ;;
  "plan.mjs "*) echo '{}' > "${*: -1}" ;;
  "report.mjs one")
    echo "{}" > "$5/$3.json"
    ls "$4" > "$STATE/$3.report-inputs"
    [ ! -f "$STATE/leak" ] || cat "$STATE/leak" >> "$5/$3.json" ;;
  "report.mjs all") echo summary > "$3/summary.md"; exit "${FAKE_REPORT_RC:-0}" ;;
esac
EOF2
# zap.sh polls every half second: no need to in a test
printf '#!/bin/sh\nexec %s 0.05\n' "$(command -v sleep)" > "$BIN/sleep"
chmod +x "$BIN"/*

H=100.64.0.10; VPN=10.9.8.7
SITE=staging.gofast.test; DRV=driver.staging.gofast.test; BO=bo.gofast.test
DNS="$SITE=$H $DRV=$H $BO=$VPN"
PW_FAKE='fake-pw-"q"\x-98765'
cookie() { echo "session=FAKEsid-$1-0123456789"; }
KEY_FAKE="fg_test_$(printf 'ab%.0s' {1..32})"
ALL="individual merchant driver agent operations logistics customer_service accountant management admin cashier hr"
creds() { # [name to leave out]
  local r
  for r in $ALL; do [ "$r" = "${1:-}" ] || printf '%s\tcookie\t%s\n' "$r" "$(cookie "$r")"; done
  [ "${1:-}" = partner ] || printf 'partner\tbearer\t%s\r\n' "$KEY_FAKE"
  [ "${1:-}" = site ] || printf 'site\tbasic\tgofast:%s\n' "$PW_FAKE"
}
creds > "$TMP/creds"
SECRETS="$TMP/patterns"
{ printf 'FAKEsid\n%s\nfake-pw\n' "$KEY_FAKE"; printf 'gofast:%s' "$PW_FAKE" | base64; } > "$SECRETS"

# run <name of the case> [VAR=value ...] -- <zap.sh args>: stdin is the credential file; sets RC, STATE, OUTDIR and REST (what
# zap.sh left unread on stdin)
run() {
  local envs=()
  STATE="$TMP/run/$1"; shift; rm -rf "$STATE"; mkdir -p "$STATE/tmp"; : > "$STATE/calls"; : > "$STATE/env"
  while [ "$1" != -- ]; do envs+=("$1"); shift; done; shift
  OUTDIR="$STATE/out"
  { env -i PATH="$BIN:$PATH" HOME="$TMP" STATE="$STATE" TMPDIR="$STATE/tmp" FAKE_DNS="$DNS" ${envs[@]+"${envs[@]}"} \
      bash ${BASHX:+"$BASHX"} "$Z/zap.sh" "$@" > "$STATE/stdout" 2> "$STATE/stderr"; RC=$?; cat > "$STATE/rest"; } < "${CREDS:-$TMP/creds}"
}
STG=(GOFAST_ENV=staging "STAGING_DOMAIN=$SITE" "STAGING_HOST=$H" "DRIVER_DOMAIN=$DRV" "BACKOFFICE_DOMAIN=$BO:8443" "VPN_ADDRESS=$VPN")

refused() { # name, [env...] -- args: exit 2, one line, nothing started, stdin untouched, no host name said
  local name=$1; shift
  run "r" "$@"
  check "$name: exit 2" test "$RC" = 2
  check "$name: nothing started and stdin not read" bash -c '! grep -Eq "^docker (run|create|start|network)|^node" "$1/calls" && cmp -s "$1/rest" "$2"' _ "$STATE" "${CREDS:-$TMP/creds}"
  check "$name: one refusal line, no name or address in it" bash -c '[ "$(wc -l < "$1")" = 1 ] && grep -q "^zap: refused: " "$1" && ! grep -Eq "gofast\.test|[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+" "$1"' _ "$STATE/stderr"
}
staging_refused() { # name, override...
  local name=$1; shift
  refused "staging, $name" "${STG[@]}" "$@" -- staging --roles visitor --out "$TMP/run/r/out"
  check "staging, $name: docker not called at all" bash -c '! grep -q "^docker" "$1"' _ "$STATE/calls"
}
local_refused() { local name=$1; shift; refused "local, $name" "$@" -- local --roles visitor --out "$TMP/run/r/out"; }

role_calls() { grep -E "^docker $1" "$STATE/calls"; }
no_secret() { # name: nothing recorded, printed or left holds a secret (the gate's stdin is where they belong)
  check "$1: no secret in any argv, env, stdout or stderr" bash -c '! grep -aqF -f "$2" "$1/calls" "$1/env" "$1/stdout" "$1/stderr"' _ "$STATE" "$SECRETS"
  check "$1: the work dir is gone" bash -c '[ -z "$(ls -A "$1/tmp")" ]' _ "$STATE"
}

suite_staging() {
  local r
  # --- staging values: unset, placeholder, production-like, third-party
  run s "${STG[@]}" -- staging --out "$TMP/run/s/out"; check "a correct staging passes" test "$RC" = 0
  staging_refused "GOFAST_ENV unset" GOFAST_ENV=
  staging_refused "no STAGING_DOMAIN" STAGING_DOMAIN=
  staging_refused "placeholder STAGING_DOMAIN" STAGING_DOMAIN=staging.example.invalid FAKE_DNS="staging.example.invalid=$H $DNS"
  run s "${STG[@]}" STAGING_DOMAIN=staging.gofast.tn DRIVER_DOMAIN=driver.staging.gofast.tn BACKOFFICE_DOMAIN=bo.staging.gofast.tn:8443 \
    FAKE_DNS="staging.gofast.tn=$H driver.staging.gofast.tn=$H bo.staging.gofast.tn=$VPN" -- staging --out "$TMP/run/s/out"
  check "the three names under staging.<name>.tn pass" test "$RC" = 0
  staging_refused ".tn site" STAGING_DOMAIN=gofast.tn FAKE_DNS="gofast.tn=$H $DNS"
  staging_refused "site resolves elsewhere" FAKE_DNS="$SITE=100.64.0.99 $DRV=$H $BO=$VPN"
  for r in 192.0.2.10 198.51.100.4 203.0.113.9 0.0.0.0 127.0.0.1; do
    staging_refused "STAGING_HOST $r" STAGING_HOST=$r FAKE_DNS="$SITE=$r $DRV=$r $BO=$VPN"
  done
  staging_refused "HTTPS_PORT not a number" HTTPS_PORT=443x
  staging_refused "no DRIVER_DOMAIN" DRIVER_DOMAIN=
  staging_refused "placeholder DRIVER_DOMAIN" "DRIVER_DOMAIN=[À FIXER]"
  staging_refused "example DRIVER_DOMAIN" DRIVER_DOMAIN=driver.example.com FAKE_DNS="driver.example.com=$H $DNS"
  staging_refused "DRIVER_DOMAIN with a path" DRIVER_DOMAIN=$DRV/x FAKE_DNS="$DRV/x=$H $DNS"
  staging_refused "DRIVER_DOMAIN is the site" DRIVER_DOMAIN=$SITE
  staging_refused ".tn driver" DRIVER_DOMAIN=driver.gofast.tn FAKE_DNS="driver.gofast.tn=$H $DNS"
  staging_refused "third-party driver" DRIVER_DOMAIN=other.test FAKE_DNS="other.test=100.64.0.99 $DNS"
  staging_refused "driver with a second address" FAKE_DNS="$SITE=$H $DRV=$H,100.64.0.99 $BO=$VPN"
  staging_refused "no BACKOFFICE_DOMAIN" BACKOFFICE_DOMAIN=
  staging_refused "localhost back office" BACKOFFICE_DOMAIN=localhost:18444 FAKE_DNS="localhost=$VPN $DNS"
  staging_refused "back office without a port" BACKOFFICE_DOMAIN=$BO
  staging_refused "back office with a bad port" BACKOFFICE_DOMAIN=$BO:x
  staging_refused ".tn back office" BACKOFFICE_DOMAIN=bo.gofast.tn:8443 FAKE_DNS="bo.gofast.tn=$VPN $DNS"
  staging_refused "back office is the driver (one address for all)" BACKOFFICE_DOMAIN=$DRV:8443 STAGING_HOST=$VPN FAKE_DNS="$SITE=$VPN $DRV=$VPN"
  staging_refused "no VPN_ADDRESS" VPN_ADDRESS=
  staging_refused "placeholder VPN_ADDRESS" VPN_ADDRESS=10.X.Y.1
  staging_refused "public VPN_ADDRESS" VPN_ADDRESS=100.64.0.11 FAKE_DNS="$SITE=$H $DRV=$H $BO=100.64.0.11"
  staging_refused "sub-domain resolving outside the VPN" FAKE_DNS="$SITE=$H $DRV=$H $BO=100.64.0.99"
}
suite_local() {
  # --- local: the smoke stack and nothing else
  run l -- local --roles visitor --out "$TMP/run/l/out"; check "the smoke stack passes" test "$RC" = 0
  local_refused "GOFAST_ENV set" GOFAST_ENV=staging
  local_refused "GOFAST_ENV empty" GOFAST_ENV=
  local_refused "docker does not answer" FAKE_PS_FAIL=1
  local_refused "no caddy" "FAKE_SERVICES=api"
  local_refused "no api" "FAKE_SERVICES=caddy"
  local_refused "a worker runs" "FAKE_SERVICES=caddy api worker"
  local_refused "api in production" FAKE_NODE_ENV=production
  local_refused "api in staging" FAKE_APP_ENV=staging
  local_refused "api says nothing" FAKE_NODE_ENV=
  smoke_env https://shop.gofast.test setup
  local_refused "smoke.env points elsewhere"
  smoke_env https://localhost:18443 search
  local_refused "no setup profile"
  smoke_env https://localhost:18443 setup
}
suite_args() {
  local one
  # --- the arguments, the credential lines, bash -x
  run u -- https://shop.gofast.test --out "$TMP/run/u/out"; check "a URL as target: exit 64" test "$RC" = 64
  for one in "--jobs 5" "--active loud" "--roles root" "--rps 0" "--url x" "--roles admin,admin"; do
    # shellcheck disable=SC2086
    run u -- local $one --out "$TMP/run/u/out"; check "usage ($one): exit 64, nothing run" bash -c '[ "$1" = 64 ] && [ ! -s "$2" ]' _ "$RC" "$STATE/calls"
  done
  mkdir -p "$TMP/full"; : > "$TMP/full/.kept"
  refused "--out not empty" -- local --out "$TMP/full"
  BASHX=-x run x -- local --out "$TMP/run/x/out"
  check "bash -x: exit 2, nothing run, stdin not read, no secret traced" bash -c '[ "$1" = 2 ] && [ ! -s "$2/calls" ] && cmp -s "$2/rest" "$3" && ! grep -aqF -f "$4" "$2/stderr"' _ "$RC" "$STATE" "$TMP/creds" "$SECRETS"
  for one in individual:individual partner:partner admin:admin; do
    creds "${one%:*}" > "$TMP/short"
    CREDS="$TMP/short" run c -- local --roles "visitor,${one#*:}" --out "$TMP/run/c/out"
    check "no line for ${one%:*}: exit 2, nothing started" bash -c '[ "$1" = 2 ] && ! grep -Eq "^docker (run|create|network)" "$2"' _ "$RC" "$STATE/calls"
  done
  creds site > "$TMP/short"
  CREDS="$TMP/short" run c "${STG[@]}" -- staging --roles driver --out "$TMP/run/c/out"
  check "no basic line on staging: exit 2, nothing started" bash -c '[ "$1" = 2 ] && ! grep -q "^docker" "$2"' _ "$RC" "$STATE/calls"
  mv "$T/packages/contract/dist/openapi.bundled.yaml" "$TMP/bundle"
  refused "no contract bundle" -- local --out "$TMP/run/r/out"
  check "no contract bundle: the command is given" grep -q "pnpm --filter @fastgo/contract bundle" "$STATE/stderr"
  mv "$TMP/bundle" "$T/packages/contract/dist/openapi.bundled.yaml"

}
suite_run() {
  local r
  # --- a full staging run, every role
  run s "${STG[@]}" HTTPS_PORT=8444 -- staging --jobs 4 --out "$TMP/run/s/out"
  check "all roles: exit 0" test "$RC" = 0
  check "all roles: 14 gates, 14 ZAP runs, 14 internal networks" bash -c '[ "$(grep -c "^docker create " "$1")" = 14 ] && [ "$(grep -c "^docker run " "$1")" = 14 ] && [ "$(grep -c "^docker network create --internal " "$1")" = 14 ] && [ "$(grep -c "^docker network create" "$1")" = 14 ]' _ "$STATE/calls"
  no_secret "all roles"
  check "every ZAP container has its internal network only" bash -c 'grep "^docker run " "$1" | while read -r l; do
      n=$(grep -o -- "--name [^ ]*-zap " <<< "$l" | cut -d" " -f2); net=${n%-zap}
      [ "$(grep -o -- "--network[= ][^ ]*" <<< "$l")" = "--network $net" ] && ! grep -q "network connect .* $n$" "$1" || exit 1; done' _ "$STATE/calls"
  check "ZAP: pinned image, no capability, the gate as proxy" bash -c '! grep "^docker run " "$1" | grep -v -- "--cap-drop ALL .*zaproxy/zap-stable@sha256:d0fa70b1.* zap.sh -cmd -silent -autorun /zap/wrk/plan.yaml .*httpProxy.host=gate .*httpProxy.port=8090" | grep -q .' _ "$STATE/calls"
  check "gate: pinned node image, read-only, no capability, egress network, then the internal one as 'gate'" bash -c '
      ! grep "^docker create " "$1" | grep -v -- "--read-only --cap-drop ALL .*--network bridge .*:/zap:ro .*node:24-slim@sha256:0000 node /zap/gate.mjs /work/gate.json$" | grep -q . &&
      [ "$(grep -c "^docker network connect --alias gate " "$1")" = 14 ]' _ "$STATE/calls"
  check "the ZAP mount holds no credential and no key; ZAP can write it" bash -c '
      for d in "$1"/snap-*; do ! grep -raqF -f "$2" "$d"/*/*/zap || exit 1; [ -z "$(find "$d"/*/*/zap -name "*.pem" -o -name gate.json)" ] || exit 1; done
      [ "$(tr "\n" " " < "$(ls "$1"/*-admin-zap.modes)")" = "777 777 644 644 " ]' _ "$STATE" "$SECRETS"
  check "no file of the work dir holds a secret" bash -c '
      [ "$(ls -d "$1"/snap-* | wc -l)" = 14 ] && ! grep -rqaF -f "$2" "$1"/snap-*' _ "$STATE" "$SECRETS"
  check "the summary is told the roles, the failures and the run" grep -Eq "report.mjs all .*/out visitor,individual,.*,hr  Target: staging\. Active scan: none\. Scripts at commit" "$STATE/calls"
  check "each gate gets its own role's credential, on stdin, as JSON" "$REAL_NODE" -e '
      const fs=require("fs"), d=process.argv[1], pw=process.argv[2], key=process.argv[3];
      for (const f of fs.readdirSync(d).filter(f=>f.endsWith("-gate.stdin"))) {
        const role=f.replace(/^zap-\d+-\d+-/,"").replace("-gate.stdin",""), got=JSON.parse(fs.readFileSync(d+"/"+f));
        const site=["visitor","individual","merchant","driver"].includes(role), want={};
        if (role==="partner") want.bearer=key; else if (role!=="visitor") want.cookie=`session=FAKEsid-${role}-0123456789`;
        if (site) want.basic="gofast:"+pw;
        if (JSON.stringify(got)!==JSON.stringify(want)) process.exit(1);
      }' "$STATE" "$PW_FAKE" "$KEY_FAKE"
  check "gate.json: origin, pinned address, TLS check, ops" "$REAL_NODE" -e '
      const fs=require("fs"), d=process.argv[1];
      const j=r=>JSON.parse(fs.readFileSync(d+"/"+fs.readdirSync(d).find(f=>f.endsWith("-"+r+"-gate.json"))));
      const eq=(a,b)=>{ if (JSON.stringify(a)!==JSON.stringify(b)) { console.error(a,b); process.exit(1); } };
      for (const [r,o,h,p,v] of [["visitor","staging.gofast.test:8444","100.64.0.10",8444,true],["driver","driver.staging.gofast.test:8444","100.64.0.10",8444,true],
          ["partner","bo.gofast.test:8443","10.9.8.7",8443,false],["admin","bo.gofast.test:8443","10.9.8.7",8443,false]]) {
        const c=j(r); eq([c.role,c.origin,c.dial,c.verifyTls,c.staging],[r,"https://"+o,{host:h,port:p},v,true]); eq(c.ops[0].path,"/v1/me");
        eq([c.listen,c.rps,c.active,c.outDir,c.denyPages],[8090,r==="partner"?0.9:20,"none","/work",["/stats","/tiles","/ws"]]);
      }' "$STATE"
  check "report one reads the gate's files and ZAP's raw from one directory" bash -c 'for f in gate-stats.json ready.json raw spec.json; do grep -qx "$f" "$1/admin.report-inputs" || exit 1; done' _ "$STATE"
  check "the report directory: one file per role and the summary" bash -c '[ "$(ls "$1" | wc -l)" = 15 ]' _ "$OUTDIR"
  run s "${STG[@]}" -- staging --roles visitor --active quick --rps 3 --out "$TMP/run/s/out"
  check "--active and --rps reach the gate, port 443 is implicit in the origin" bash -c 'grep -q "\"rps\":3,\"active\":\"quick\"" "$1"/*-gate.json && grep -q "\"origin\":\"https://staging.gofast.test\",\"dial\":{\"host\":\"100.64.0.10\",\"port\":443}" "$1"/*-gate.json' _ "$STATE"
  run l -- local --roles visitor,driver,admin --out "$TMP/run/l/out"
  check "local: caddy on the compose network, no TLS check, no basic" bash -c 'grep "^docker create " "$1/calls" | grep -q -- "--network gofast_default" && grep -q "\"host\":\"caddy\",\"port\":8443},\"verifyTls\":false,\"staging\":false" "$1"/*-admin-gate.json && ! grep -q basic "$1"/*.stdin' _ "$STATE"

}
suite_fail() {
  local one
  # --- failures: the exit code, and nothing left behind
  # shellcheck disable=SC2329  # called through check
  cleaned() { [ "$(grep -c "^docker rm -f " "$STATE/calls")" -ge 2 ] && [ "$(grep -c "^docker network rm " "$STATE/calls")" -ge 2 ]; }
  run f FAKE_GATE=refuse -- local --roles visitor,admin --out "$TMP/run/f/out"
  check "gate refuses: exit 3, its reason, no ZAP" bash -c '[ "$1" = 3 ] && grep -q "the gate did not start: wrong role" "$2/stderr" && ! grep -q "^docker run " "$2/calls"' _ "$RC" "$STATE"
  check "gate refuses: the report still runs, everything removed" bash -c 'grep -q "report.mjs one admin" "$1/calls"' _ "$STATE"; check "gate refuses: cleanup" cleaned; no_secret "gate refuses"
  run f FAKE_CREATE=fail -- local --roles visitor,admin --out "$TMP/run/f/out"
  check "docker fails: exit 3, both roles named to the summary" bash -c '[ "$1" = 3 ] && grep -q "report.mjs all .* visitor,admin visitor,admin Target: local" "$2/calls"' _ "$RC" "$STATE"; check "docker fails: cleanup" cleaned; no_secret "docker fails"
  run f FAKE_ZAP=fail -- local --roles visitor,admin --out "$TMP/run/f/out"
  check "ZAP fails: exit 3, only the error lines shown" bash -c '[ "$1" = 3 ] && grep -q "Automation plan failures" "$2" && ! grep -q "quiet line" "$2"' _ "$RC" "$STATE/stderr"
  check "ZAP fails: cleanup" cleaned; no_secret "ZAP fails"
  run f FAKE_ZAP=warn -- local --roles visitor --out "$TMP/run/f/out"; check "ZAP warnings are not a failure" test "$RC" = 0
  run f FAKE_REPORT_RC=1 -- local --roles visitor --out "$TMP/run/f/out"; check "findings: exit 1" test "$RC" = 1
  run f FAKE_REPORT_RC=3 -- local --roles visitor --out "$TMP/run/f/out"; check "incomplete: exit 3" test "$RC" = 3
  run f FAKE_REPORT_RC=9 -- local --roles visitor --out "$TMP/run/f/out"; check "a crashed report is incomplete" test "$RC" = 3

  # --- a secret in the report
  for one in "$(cookie admin | cut -d= -f2)" "$KEY_FAKE" "$PW_FAKE" "$(printf 'gofast:%s' "$PW_FAKE" | base64)"; do
    STATE="$TMP/run/k"; rm -rf "$STATE"; mkdir -p "$STATE/tmp"; : > "$STATE/calls"; printf '%s\n' "$one" > "$STATE/leak"
    env -i PATH="$BIN:$PATH" STATE="$STATE" TMPDIR="$STATE/tmp" FAKE_DNS="$DNS" "${STG[@]}" bash "$Z/zap.sh" staging --roles admin,partner,visitor --out "$STATE/out" < "$TMP/creds" > "$STATE/stdout" 2> "$STATE/stderr"; RC=$?
    check "a leak (${one:0:7}): exit 4, the report's files deleted, said without the value" bash -c '[ "$1" = 4 ] && [ -z "$(ls -A "$2/out")" ] && grep -q "a secret was in the report" "$2/stderr" && ! grep -qaF -f "$3" "$2/stderr"' _ "$RC" "$STATE" "$SECRETS"
  done

  # --- Ctrl-C in the middle of a scan
  STATE="$TMP/run/i"; rm -rf "$STATE"; mkdir -p "$STATE/tmp"; : > "$STATE/calls"
  env --default-signal=INT -i PATH="$BIN:$PATH" STATE="$STATE" TMPDIR="$STATE/tmp" FAKE_DNS="$DNS" FAKE_ZAP=hang \
    bash "$Z/zap.sh" local --roles visitor,admin,agent --out "$STATE/out" < "$TMP/creds" > "$STATE/stdout" 2> "$STATE/stderr" &
  local pid=$! i
  for ((i = 0; i < 600; i++)); do [ "$(compgen -G "$STATE/*.pid" | wc -l)" -ge 2 ] && break; sleep 0.1; done
  kill -INT "$pid"; wait "$pid"; RC=$?
  check "INT: exit 130" test "$RC" = 130
  check "INT: containers and networks of every role removed, no new scan" bash -c '[ "$(grep -c "^docker rm -f .*-zap .*-gate$" "$1")" -ge 3 ] && [ "$(grep -c "^docker network rm " "$1")" = 3 ] && [ "$(grep -c "^docker run " "$1")" = 2 ]' _ "$STATE/calls"
  check "INT: the work dir is gone" bash -c '[ -z "$(ls -A "$1/tmp")" ]' _ "$STATE"
}

if [ "${1:-}" = --no-twins ]; then
  "suite_$2" # a twin runs the one group that must see its break
else
  echo "== targets.sh + zap.sh"
  for g in staging local args run fail; do "suite_$g"; done
  echo "== twins (each broken copy must fail the suite)"
  twins=0
  twin() { # group name file sed
    local g=$1; shift
    twins=$((twins + 1))
    (
      f="$PROOF/zap/$2"
      if cmp -s "$f" <(sed "$3" "$f"); then echo "  FAIL twin $1: the sed program changed nothing"
      else
        n=$(TWIN_FILE=$2 TWIN_SED=$3 bash "$0" --no-twins "$g" 2>&1 | grep -c '^  FAIL')
        if [ "$n" -gt 0 ]; then echo "  ok   twin $1 fails the suite ($n checks)"; else echo "  FAIL twin $1 passed the suite"; fi
      fi
    ) > "$TMP/twin-$1" &
    while [ "$(jobs -rp | wc -l)" -ge 4 ]; do wait -n; done
  }
  for m in guard siteph hostaddr port driverph drivername driversite drivertn driverres boph boname botn bodiff vpn10 bores \
    localenv siteurl profiles caddy api worker noenv apienv; do
    case "$m" in localenv | siteurl | profiles | caddy | api | worker | noenv | apienv) g=local ;; *) g=staging ;; esac
    twin "$g" "$m" targets.sh "/MUT-$m\$/d"
  done
  twin args no-xtrace-check zap.sh '/MUT-xtrace/d'
  twin args out-not-checked zap.sh '/MUT-out/d'
  twin local no-guard zap.sh 's/^zap_targets "\$TARGET".*/STAGING=0; EGRESS_NET=bridge/'
  twin args no-cred-check zap.sh '/MUT-cred/s/zap_refuse "[^"]*"/:/'
  twin args no-basic-check zap.sh '/MUT-basic/s/zap_refuse "[^"]*"/:/'
  twin fail leak-not-seen zap.sh 's/if grep -rqaF .*; then # MUT-leak/if false; then/'
  twin fail no-removal zap.sh 's/dk rm -f "\$RUN-\$r-zap" "\$RUN-\$r-gate"/:/'
  twin fail failure-forgotten zap.sh '/MUT-failed/d'
  twin run zap-on-egress zap.sh 's/--network "\$net" --cap-drop/--network "$net" --network "$EGRESS_NET" --cap-drop/'
  twin run network-not-internal zap.sh 's/network create --internal/network create/'
  twin run secret-in-argv zap.sh 's/dk start -a -i "\$gate"/dk start -a -i -e "C=$cred" "$gate"/'
  twin run no-tls-check zap.sh 's/verify=true; fi/:; fi/'
  wait
  for f in "$TMP"/twin-*; do
    cat "$f"
    if grep -q '^  ok' "$f"; then pass=$((pass + 1)); else fail=$((fail + 1)); fi
  done
fi
echo "zap.test.sh: $pass passed, $fail failed"
[ "$fail" = 0 ]
