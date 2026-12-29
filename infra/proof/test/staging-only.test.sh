#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies (and the literal $(id) test value) are meant to expand in the child shell or not at all
# Tests for infra/proof/lib/staging-only.sh (H1, #235). Fake getent on PATH; no network, no real host.
# Run: bash infra/proof/test/staging-only.test.sh
# RV-12: the suite also runs against broken copies of the guard ("twins"); each one MUST make it fail.
# Fake values only (RFC 5737 addresses, .invalid names).
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="${GUARD_SH:-$HERE/../lib/staging-only.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1
D="staging.example.invalid"; H="192.0.2.10"; OTHER="192.0.2.99"

check() { # name, then a command that must succeed
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); [ "$VERBOSE" = 1 ] && echo "  ok   $name"
  else fail=$((fail+1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"; fi
  return 0
}

mkdir -p "$TMP/bin"
# FAKE_GETENT: space-separated addresses the name resolves to; empty = no answer (getent exits 2).
cat > "$TMP/bin/getent" <<'EOF2'
#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies (and the literal $(id) test value) are meant to expand in the child shell or not at all
echo "getent $*" >> "$CALLS"
[ "$1" = ahosts ] || exit 1
[ -n "${FAKE_GETENT:-}" ] || exit 2
for a in $FAKE_GETENT; do printf '%s STREAM %s\n%s DGRAM\n%s RAW\n' "$a" "$2" "$a" "$a"; done
EOF2
# FAKE_IP: addresses of this machine for `ip -o addr` (loopback always there).
cat > "$TMP/bin/ip" <<'EOF2'
#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies (and the literal $(id) test value) are meant to expand in the child shell or not at all
printf '1: lo    inet 127.0.0.1/8 scope host lo\n'
for a in $FAKE_IP; do
  case "$a" in *:*) printf '2: eth0    inet6 %s/64 scope global\n' "$a" ;; *) printf '2: eth0    inet %s/24 brd 192.0.2.255 scope global eth0\n' "$a" ;; esac
done
EOF2
chmod +x "$TMP/bin/getent" "$TMP/bin/ip"

# run_guard script target [VAR=value ...]: runs the guard in a fresh shell with a clean environment.
run_guard() {
  local script="$1" target="$2"; shift 2
  CALLS="$TMP/calls"; : > "$CALLS"
  OUT=$(env -i PATH="$TMP/bin:$PATH" CALLS="$CALLS" "$@" bash -c '. "$1"; staging_only_guard "$2" "$3"; echo PASSED' _ "$script" "$target" "${MODE:-}" 2>&1); RC=$?
}
GOOD=(GOFAST_ENV=staging "STAGING_DOMAIN=$D" "STAGING_HOST=$H" "FAKE_GETENT=$H")
without() { local v="$1" x; for x in "${GOOD[@]}"; do [ "${x%%=*}" = "$v" ] || printf '%s\n' "$x"; done; }
refused() { [ "$RC" = 2 ] && [ "$(printf '%s\n' "$OUT" | wc -l)" = 1 ] && [[ "$OUT" == "staging-only: refused: "* ]] && [[ "$OUT" != *PASSED* ]]; }
accepted() { [ "$RC" = 0 ] && [ "$OUT" = PASSED ]; }
no_leak() { [[ "$OUT" != *"$D"* && "$OUT" != *"$H"* && "$OUT" != *"$OTHER"* ]]; }

suite() { # guard script
  local s="$1" v
  run_guard "$s" "$D" "${GOOD[@]}"
  check "pass: staging env, matching target, resolves to STAGING_HOST" bash -c '[ "$1" = 0 ] && [ "$2" = PASSED ]' _ "$RC" "$OUT"
  run_guard "$s" "${D^^}." "${GOOD[@]}"
  check "pass: case and a trailing dot do not matter" bash -c '[ "$1" = 0 ]' _ "$RC"

  for v in production prod "" Staging STAGING " staging"; do
    run_guard "$s" "$D" "${GOOD[@]/GOFAST_ENV=staging/GOFAST_ENV=$v}"
    check "refuse: GOFAST_ENV=[$v]" refused
  done
  mapfile -t rest < <(without GOFAST_ENV); run_guard "$s" "$D" "${rest[@]}"
  check "refuse: GOFAST_ENV unset" refused

  for v in STAGING_DOMAIN STAGING_HOST; do
    mapfile -t rest < <(without "$v"); run_guard "$s" "$D" "${rest[@]}"
    check "refuse: $v unset" refused
    check "refuse: $v unset, no lookup done" bash -c '[ ! -s "$1" ]' _ "$CALLS"
    run_guard "$s" "$D" "${GOOD[@]/$v=*/$v=}"
    check "refuse: $v empty" refused
  done

  run_guard "$s" "" "${GOOD[@]}"
  check "refuse: no target" refused
  run_guard "$s" "other.example.invalid" "${GOOD[@]}"
  check "refuse: target is another host" refused
  run_guard "$s" "x.$D" "${GOOD[@]}"
  check "refuse: target is a sub-domain of STAGING_DOMAIN" refused
  run_guard "$s" "$H" "${GOOD[@]}"
  check "refuse: target is the bare address" refused

  run_guard "$s" "$D" "${GOOD[@]/FAKE_GETENT=*/FAKE_GETENT=$OTHER}"
  check "refuse: resolves to another address" refused
  run_guard "$s" "$D" "${GOOD[@]/FAKE_GETENT=*/FAKE_GETENT=$H $OTHER}"
  check "refuse: resolves to STAGING_HOST and another address" refused
  run_guard "$s" "$D" "${GOOD[@]/FAKE_GETENT=*/FAKE_GETENT=}"
  check "refuse: does not resolve" refused

  for v in gofast.com.tn www.gofast.tn gofast.tn GOFAST.TN gofast.tn. staging.tn tn mystaging.gofast.tn staging-x.gofast.tn; do
    run_guard "$s" "$v" GOFAST_ENV=staging "STAGING_DOMAIN=$v" "STAGING_HOST=$H" "FAKE_GETENT=$H"
    check "refuse: .tn name [$v] even when everything else matches" refused
  done
  for v in staging.gofast.tn staging.gofast.com.tn driver.staging.gofast.tn STAGING.GOFAST.TN; do
    run_guard "$s" "$v" GOFAST_ENV=staging "STAGING_DOMAIN=$v" "STAGING_HOST=$H" "FAKE_GETENT=$H"
    check "accept: staging name under .tn [$v]" accepted
  done
  for v in "a b.example.invalid" 'x;id.example.invalid' '-x.example.invalid' '$(id).invalid'; do
    run_guard "$s" "$v" GOFAST_ENV=staging "STAGING_DOMAIN=$v" "STAGING_HOST=$H" "FAKE_GETENT=$H"
    check "refuse: odd name [$v]" refused
  done
  # Host-run mode ("local"): STAGING_HOST must also be an address of this machine.
  MODE=local run_guard "$s" "$D" "${GOOD[@]}" "FAKE_IP=$H"
  check "local: pass when STAGING_HOST is on this machine" bash -c '[ "$1" = 0 ] && [ "$2" = PASSED ]' _ "$RC" "$OUT"
  MODE=local run_guard "$s" "$D" "${GOOD[@]}" "FAKE_IP=$OTHER"
  check "local: refuse when STAGING_HOST is not on this machine" refused
  MODE=local run_guard "$s" "$D" "${GOOD[@]}" "FAKE_IP="
  check "local: refuse when the machine has only loopback" refused
  MODE=local run_guard "$s" "$D" "${GOOD[@]}"
  check "local: refuse when ip gives nothing for the address (FAKE_IP unset)" refused
  MODE=local run_guard "$s" "$D" "${GOOD[@]}" "FAKE_IP=$OTHER"
  check "local: no host name or address in the reason" no_leak
  MODE=local run_guard "$s" "$D" "${GOOD[@]/FAKE_GETENT=*/FAKE_GETENT=$OTHER}" "FAKE_IP=$H"
  check "local: a bad resolution is still refused" refused
  run_guard "$s" "$D" "${GOOD[@]}" "FAKE_IP=$OTHER"
  check "not local mode: the machine addresses are not looked at" bash -c '[ "$1" = 0 ]' _ "$RC"
  run_guard "$s" "$D" "${GOOD[@]/FAKE_GETENT=*/FAKE_GETENT=$OTHER}"
  check "no host name or address in any reason" no_leak
}

# Every proof script must call the guard (a script that forgets it is unguarded).
unguarded=""
while IFS= read -r f; do
  grep -q 'staging_only_guard "' "$f" || unguarded="$unguarded $f"
done < <(find "$HERE/.." -name '*.sh' -not -path '*/lib/*' -not -path '*/test/*')
check "every proof script calls staging_only_guard (unguarded:${unguarded:- none})" test -z "$unguarded"
check "no default target: the library names no host and no address" bash -c '! grep -Eq "[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+|\.(com|net|org)\b" "$1"' _ "$REAL"

echo "== guard against the suite"
suite "$REAL"
real_fail=$fail
echo "   $pass ok, $fail failed"

mutate() { # marker, replacement line, output file
  local marker="$1" repl="$2" out="$3" line n=0
  : > "$out"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" == *"# MUT-$marker"* ]]; then printf '%s\n' "$repl" >> "$out"; n=$((n+1)); else printf '%s\n' "$line" >> "$out"; fi
  done < "$REAL"
  [ "$n" -ge 1 ]
}

twin_fail=0
echo "== twins: each broken copy of the guard must make the suite fail"
declare -a TWINS=(
  'env|  if false; then why=x'
  'unset|  elif false; then why=x'
  'target|  elif false; then why=x'
  'tn|  elif false; then why=x'
  'tnstaging|  return 0'
  'resolve|      :'
  'noresolve|    :'
  'local|  if false; then'
)
for t in "${TWINS[@]}"; do
  name=${t%%|*}; repl=${t#*|}
  if ! mutate "$name" "$repl" "$TMP/mut-$name.sh"; then echo "  FAIL twin $name: marker MUT-$name not found"; twin_fail=$((twin_fail+1)); continue; fi
  pass=0; fail=0; VERBOSE=0; suite "$TMP/mut-$name.sh"; VERBOSE=1
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $name fails the suite as it must ($fail checks failed)"
  else echo "  FAIL twin $name: the suite still passes on the broken copy"; twin_fail=$((twin_fail+1)); fi
done
# The twin that ignores the guard entirely.
printf 'staging_only_guard() { return 0; }\n' > "$TMP/mut-all.sh"
pass=0; fail=0; VERBOSE=0; suite "$TMP/mut-all.sh"; VERBOSE=1
if [ "$fail" -gt 0 ]; then echo "  ok   twin all fails the suite as it must ($fail checks failed)"; else echo "  FAIL twin all"; twin_fail=$((twin_fail+1)); fi

echo "== result: suite failures $real_fail, twins that did not fail $twin_fail"
[ "$real_fail" -eq 0 ] && [ "$twin_fail" -eq 0 ]
