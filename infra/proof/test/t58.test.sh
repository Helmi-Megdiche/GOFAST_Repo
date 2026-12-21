#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies and fake scripts are meant to expand in the child shell
# Tests for infra/proof/waf/t58.sh (H1 T58, #235). Fake curl, getent and ip on PATH; no network, no real host.
# Run: bash infra/proof/test/t58.test.sh
# RV-12: the suite also runs against broken copies of t58.sh ("twins"); each one MUST make it fail.
# Fake values only (RFC 5737 address, .invalid names, a fake password).
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
WAF_DIR=$(cd "$HERE/../waf" && pwd)
REAL="${T58_SH:-$WAF_DIR/t58.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1
D="staging.example.invalid"; H="192.0.2.10"; PWD_FAKE='fake-pw-"q"\x-98765'

check() { local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); [ "$VERBOSE" = 1 ] && echo "  ok   $name"
  else fail=$((fail+1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"; fi
  return 0; }

BIN="$TMP/bin"; mkdir -p "$BIN"
cat > "$BIN/getent" <<'EOF2'
#!/usr/bin/env bash
printf '%s STREAM %s\n' "$FAKE_GETENT" "$2"
EOF2
# fake curl: records argv (one line) and the -K config file; answers FAKE_MODE: blocking (attacks 403), detection (all 200),
# leaky (blocking, but a normal Arabic request is 403 too), down (000, curl failed)
cat > "$BIN/curl" <<'EOF2'
#!/usr/bin/env bash
echo "curl $*" >> "$CALLS"
url=""; ua=0; cfg=""; prev=""
for a in "$@"; do
  case "$prev" in -K) cfg="$a" ;; esac
  case "$a" in https://*) url="$a" ;; sqlmap*) ua=1 ;; esac
  prev="$a"
done
[ -z "$cfg" ] || cat "$cfg" >> "$CFGLOG"
attack=0
case "$url" in *%27*|*%3Cscript*|*etc/passwd*) attack=1 ;; esac
[ "$ua" = 0 ] || attack=1
case "${FAKE_MODE:-blocking}" in
  down) printf '000'; exit 7 ;;
  unauth) printf '401' ;;
  detection) printf '200' ;;
  leaky) if [ "$attack" = 1 ] || [[ "$*" == *"التوصيل"* ]]; then printf '403'; else printf '200'; fi ;;
  *) if [ "$attack" = 1 ]; then printf '403'; else printf '200'; fi ;;
esac
EOF2
chmod +x "$BIN"/*

# run <script> <target> <mode> [env...]: stdin gets the fake password; sets OUT, ERR, RC and the call logs
run() {
  local script="$1" target="$2" mode="$3"; shift 3
  CALLS="$TMP/calls"; CFGLOG="$TMP/cfg"; : > "$CALLS"; : > "$CFGLOG"
  printf '%s\n' "$PWD_FAKE" | env PATH="$BIN:$PATH" CALLS="$CALLS" CFGLOG="$CFGLOG" GOFAST_ENV=staging STAGING_DOMAIN="$D" STAGING_HOST="$H" FAKE_GETENT="$H" \
    FAKE_MODE="${FAKE_MODE:-blocking}" "$@" bash "$script" "$target" --expect "$mode" > "$TMP/out" 2> "$TMP/err"
  RC=$?; OUT=$(cat "$TMP/out")
}
rows() { printf '%s\n' "$OUT" | grep -c -v '^case'; }

suite() { # script
  local S="$1"
  # --- the guard stops everything before any request
  run "$S" other.example.invalid blocking; check "wrong target: exit 2" test "$RC" = 2
  check "wrong target: no curl call" test ! -s "$CALLS"
  check "wrong target: no output on stdout" test -z "$OUT"
  run "$S" "$D" blocking GOFAST_ENV=production; check "GOFAST_ENV not staging: exit 2, no curl" bash -c '[ "$1" = 2 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"
  run "$S" "$D" blocking FAKE_GETENT=192.0.2.99; check "domain resolves elsewhere: exit 2, no curl" bash -c '[ "$1" = 2 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"
  run "$S" "$D" sideways; check "unknown --expect value: exit 64, no curl" bash -c '[ "$1" = 64 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"
  # --- blocking mode, a correct staging
  FAKE_MODE=blocking run "$S" "$D" blocking
  check "blocking: header line" bash -c 'printf "%s\n" "$1" | head -n 1 | grep -qx "$(printf "case\tmethod\tpath\tstatus\texpected\tresult")"' _ "$OUT"
  check "blocking: every row is TSV with 6 fields" bash -c 'printf "%s\n" "$1" | awk -F"\t" "NF != 6 { bad = 1 } END { exit bad }"' _ "$OUT"
  for c in arabic-text photo sqli xss path-traversal scanner-ua; do
    check "blocking: row $c" bash -c 'printf "%s\n" "$1" | cut -f1 | grep -qx "$2"' _ "$OUT" "$c"
  done
  check "blocking: attacks expect 403 and get it" bash -c 'for c in sqli xss path-traversal scanner-ua; do printf "%s\n" "$1" | awk -F"\t" -v c="$c" "\$1 == c && \$4 == 403 && \$5 == 403 && \$6 == \"PASS\" { ok = 1 } END { exit !ok }" || exit 1; done' _ "$OUT"
  check "blocking: normal rows expect not-403 and pass" bash -c 'printf "%s\n" "$1" | awk -F"\t" "\$1 == \"arabic-text\" && \$4 == 200 && \$5 == \"!=403\" && \$6 == \"PASS\" { a = 1 } \$1 == \"photo\" && \$6 == \"PASS\" { p = 1 } END { exit !(a && p) }"' _ "$OUT"
  # MER5 (#372): the contract has POST /v1/order-imports, so the import row is a real request now.
  check "blocking: the import row is sent and passes (not 403)" bash -c 'printf "%s\n" "$1" | awk -F"\t" "\$1 == \"import\" && \$2 == \"POST\" && \$5 == \"!=403\" && \$6 == \"PASS\" { ok = 1 } END { exit !ok }"' _ "$OUT"
  check "blocking: no SKIP and no FAIL: exit 0" test "$RC" = 0
  check "blocking: the password is in no curl argument" bash -c '! grep -q -e "fake-pw" -e "98765" "$1"' _ "$CALLS"
  check "blocking: the password reaches curl through the config" bash -c 'grep -q "user = " "$1" && grep -q "98765" "$1"' _ "$CFGLOG"
  check "blocking: the password is escaped for the curl config" bash -c 'grep -qF "fake-pw-\\\"q\\\"\\\\x-98765" "$1"' _ "$CFGLOG"
  check "blocking: the password never reaches stdout or stderr" bash -c '! grep -q "98765" "$1" "$2"' _ "$TMP/out" "$TMP/err"
  check "blocking: every request goes to https://<target>" bash -c '! grep "^curl" "$1" | grep -v "https://$2" | grep -q .' _ "$CALLS" "$D"
  # --- detection mode
  FAKE_MODE=detection run "$S" "$D" detection
  check "detection: nothing is 403 and every non-skipped row passes" bash -c 'printf "%s\n" "$1" | awk -F"\t" "NR > 1 && \$6 == \"FAIL\" { bad = 1 } END { exit bad }"' _ "$OUT"
  check "detection: attacks expect not-403" bash -c 'printf "%s\n" "$1" | awk -F"\t" "\$1 == \"sqli\" && \$5 == \"!=403\" && \$6 == \"PASS\" { ok = 1 } END { exit !ok }"' _ "$OUT"
  # a blocking WAF seen while expecting detection is a FAIL (the week of logs would be an illusion)
  FAKE_MODE=blocking run "$S" "$D" detection
  check "detection expected but attacks blocked: exit 1" test "$RC" = 1
  # and the reverse: detection seen while expecting blocking
  FAKE_MODE=detection run "$S" "$D" blocking
  check "blocking expected but attacks pass: exit 1" test "$RC" = 1
  check "blocking expected but attacks pass: sqli row is FAIL" bash -c 'printf "%s\n" "$1" | awk -F"\t" "\$1 == \"sqli\" && \$6 == \"FAIL\" { ok = 1 } END { exit !ok }"' _ "$OUT"
  # a false positive on normal use
  FAKE_MODE=leaky run "$S" "$D" blocking
  check "normal Arabic request blocked: exit 1 and the row is FAIL" bash -c '[ "$1" = 1 ] && printf "%s\n" "$2" | awk -F"\t" "\$1 == \"arabic-text\" && \$6 == \"FAIL\" { ok = 1 } END { exit !ok }"' _ "$RC" "$OUT"
  # curl failing is never a pass: 000 is not "not 403"
  FAKE_MODE=down run "$S" "$D" detection
  check "no answer (000): exit 1" test "$RC" = 1
  check "no answer (000): the rows say FAIL" bash -c 'printf "%s\n" "$1" | awk -F"\t" "\$1 == \"arabic-text\" && \$4 == \"000\" && \$6 == \"FAIL\" { ok = 1 } END { exit !ok }"' _ "$OUT"
  # a wrong basic-auth password (401 on every row) is a FAIL even when detection expects "not 403"
  FAKE_MODE=unauth run "$S" "$D" detection
  check "401: exit 1 in detection mode" test "$RC" = 1
  check "401: the rows say FAIL" bash -c 'printf "%s\n" "$1" | awk -F"\t" "\$1 == \"arabic-text\" && \$4 == 401 && \$6 == \"FAIL\" { ok = 1 } END { exit !ok }"' _ "$OUT"
  check "401: stderr says to check the basic-auth password" grep -q "basic-auth password" "$TMP/err"
  # the port: default 443 in the URL, HTTPS_PORT when set, a non-number refused before any request
  FAKE_MODE=blocking run "$S" "$D" blocking
  check "default port: urls are https://<target>:443/..." bash -c '! grep "^curl" "$1" | grep -v "https://$2:443/" | grep -q . && grep -q "^curl" "$1"' _ "$CALLS" "$D"
  FAKE_MODE=blocking run "$S" "$D" blocking HTTPS_PORT=8443
  check "HTTPS_PORT=8443: urls are https://<target>:8443/..." bash -c '! grep "^curl" "$1" | grep -v "https://$2:8443/" | grep -q . && grep -q "^curl" "$1"' _ "$CALLS" "$D"
  FAKE_MODE=blocking run "$S" "$D" blocking HTTPS_PORT=abc
  check "HTTPS_PORT=abc: exit 64, no curl" bash -c '[ "$1" = 64 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"
  # an empty password is refused before any request
  CALLS="$TMP/calls"; : > "$CALLS"
  printf '\n' | env PATH="$BIN:$PATH" CALLS="$CALLS" CFGLOG="$TMP/cfg" GOFAST_ENV=staging STAGING_DOMAIN="$D" STAGING_HOST="$H" FAKE_GETENT="$H" bash "$S" "$D" --expect blocking > /dev/null 2>&1; RC=$?
  check "empty password: exit 64, no curl" bash -c '[ "$1" = 64 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"
}

echo "== t58.sh"
suite "$REAL"
echo "== twins (each broken copy must fail the suite)"
twin() { # name, sed program: the broken copy goes next to the real one so the relative sourcing still works
  local name="$1" prog="$2" f="$WAF_DIR/.twin-$1.sh" out
  sed "$prog" "$REAL" > "$f"
  if cmp -s "$REAL" "$f"; then fail=$((fail+1)); echo "  FAIL twin $name: the sed program changed nothing"; rm -f "$f"; return; fi
  out=$(VERBOSE=1 T58_SH="$f" bash "$0" --no-twins 2>&1 | grep -c '^  FAIL')
  rm -f "$f"
  if [ "$out" -gt 0 ]; then pass=$((pass+1)); echo "  ok   twin $name fails the suite ($out checks)"; else fail=$((fail+1)); echo "  FAIL twin $name passed the suite"; fi
}
if [ "${1:-}" != --no-twins ]; then
  twin no-guard '/MUT-guard/d'
  twin password-in-argv 's|-K <(curlcfg)|-u "$BASIC_USER:$PW"|'
  twin zero-is-pass 's| \&\& \[ "\$1" != 000 \]||'
  twin ignore-401 '/MUT-401/,+1d;s/^  elif judge/  if judge/'
  twin port-ignored 's|\$target:\$PORT\$path|$target$path|'
  twin port-unchecked '/MUT-port/d'
  twin attack-always-pass 's/then ATTACK=403;/then ATTACK="!=403";/'
fi
echo "t58.test.sh: $pass passed, $fail failed"
[ "$fail" = 0 ]
