#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2015  # the single-quoted sed programs contain a literal $ on purpose; `result` always succeeds, so A && ok || bad is safe
# Tests for .github/scripts/deploy-settings.sh and for the way deploy.yml uses it (#438 items 5 and 6).
# Run: bash .github/scripts/deploy-settings.test.sh. RV-12: a table, plus broken copies ("twins") that MUST fail it. Fake values only.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="$HERE/deploy-settings.sh"
FLOW="$HERE/../workflows/deploy.yml"
DOMAINS_TS="$HERE/../../apps/web/src/lib/api/domains.ts"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1
result() { # ok|bad, name
  if [ "$1" = ok ]; then pass=$((pass + 1)); [ "$VERBOSE" = 1 ] && echo "  ok   $2"
  else fail=$((fail + 1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $2"; fi
  return 0
}

ALL=auth,orders,pricing,account
URL=https://staging.gofast-fake.tn
settings() { # script, name, fit|unfit, API_DOMAINS, SITE_URL
  local rc=0 got=fit out
  out=$(API_DOMAINS="$4" SITE_URL="$5" bash "$1" 2>&1) || rc=$?
  [ "$rc" = 0 ] || got=unfit
  { [ "$got" = "$3" ] && [ -n "$out" ]; } && result ok "$2" || result bad "$2: want $3, got $got"
}
suite() { # script
  pass=0; fail=0
  settings "$1" "all four domains and a real address" fit "$ALL" "$URL"
  settings "$1" "spaces and another order" fit "account, pricing, orders, auth" "$URL"
  settings "$1" "no domain (all mock)" unfit "" "$URL"
  local d
  for d in auth orders pricing account; do settings "$1" "without $d" unfit "$(tr ',' '\n' <<< "$ALL" | grep -vx "$d" | paste -sd,)" "$URL"; done
  settings "$1" "a name that only contains account" unfit "auth,orders,pricing,accounts" "$URL"
  settings "$1" "spaces in place of commas" unfit "auth orders pricing account" "$URL"
  settings "$1" "one domain too many" unfit "$ALL,payments" "$URL"
  for d in "" http://staging.gofast-fake.tn "$URL/" "$URL/fr" "$URL:8443" https://localhost https://10.0.0.1 https://staging.invalid \
    https://fastgo.example https://a.test https://a.localhost "https://staging gofast.tn" "$URL
x" staging.gofast-fake.tn https://; do
    settings "$1" "address '${d//$'\n'/ }'" unfit "$ALL" "$d"
  done
}

echo "== deploy-settings.sh: the table"
suite "$REAL"

echo "== the four domains are those of the website"
ts=$(sed -nE 's/^export const API_DOMAINS = \[(.*)\] as const;$/\1/p' "$DOMAINS_TS" | tr -d '" ' | tr ',' ' ')
req=$(sed -nE 's/^REQUIRED="([^"]*)".*/\1/p' "$REAL")
{ [ -n "$ts" ] && [ "$ts" = "$req" ]; } && result ok "same list as domains.ts" || result bad "domains.ts has '$ts', the script asks for '$req'"

echo "== deploy.yml: the two steps, run as they are written"
step() { # step name -> its `run` block
  awk -v name="      - name: $1" '
    $0 == name { on = 1; next }
    on && /^      - / { exit }
    on && /^        run: \|/ { body = 1; next }
    on && body && /^          / { print substr($0, 11); next }
    on && body && NF { exit }' "$FLOW"
}
step "Check the settings of the website image" > "$TMP/check.sh"
step "Refuse an image without its settings" > "$TMP/refuse.sh"
{ [ -s "$TMP/check.sh" ] && [ -s "$TMP/refuse.sh" ]; } && result ok "both steps are there" || result bad "a step is missing from deploy.yml"
flow() { # API_DOMAINS, SITE_URL -> "<build rc> <fit output> <deploy rc>"
  local b=0 d=0 f
  : > "$TMP/out"
  (cd "$HERE/../.." && API_DOMAINS="$1" SITE_URL="$2" GITHUB_OUTPUT="$TMP/out" GITHUB_STEP_SUMMARY=/dev/null bash -e "$TMP/check.sh") > /dev/null 2>&1 || b=$?
  f=$(sed -n 's/^fit=//p' "$TMP/out")
  FIT="$f" GITHUB_STEP_SUMMARY=/dev/null bash -e "$TMP/refuse.sh" > /dev/null 2>&1 || d=$?
  echo "$b $f $d"
}
r=$(flow "$ALL" "$URL"); [ "$r" = "0 true 0" ] && result ok "good settings: built, deployed" || result bad "good settings gave '$r'"
r=$(flow "" "$URL"); [ "$r" = "0 false 1" ] && result ok "mock data: built, the deploy fails" || result bad "mock data gave '$r'"
r=$(flow "$ALL" ""); [ "$r" = "0 false 1" ] && result ok "no address: built, the deploy fails" || result bad "no address gave '$r'"
FIT="" GITHUB_STEP_SUMMARY=/dev/null bash -e "$TMP/refuse.sh" > /dev/null 2>&1 && result bad "an empty answer is accepted" || result ok "an empty answer is refused"
wired() { grep -qF -- "$1" "$FLOW" && result ok "deploy.yml has: $1" || result bad "deploy.yml lacks: $1"; }
wired 'fit: ${{ steps.settings.outputs.fit }}'
wired 'FIT: ${{ needs.build.outputs.fit }}'
wired 'web_args+=(--label "tn.gofast.site-url=$SITE_URL")'
line() { grep -nF -- "$1" "$FLOW" | head -n 1 | cut -d: -f1; }
[ "$(line 'name: Refuse an image without its settings')" -lt "$(line 'name: Deploy over SSH')" ] && result ok "refused before the SSH step" || result bad "the refusal comes after the SSH step"
[ "$fail" = 0 ] || { echo "FAIL: $fail check(s) failed"; exit 1; }

echo "== twins (each broken copy must fail the table)"
VERBOSE=0; bad_twins=0
twin() { # name, sed expression
  sed "$2" "$REAL" > "$TMP/$1.sh"
  if cmp -s "$TMP/$1.sh" "$REAL"; then echo "  BROKEN TWIN $1: the sed changed nothing"; bad_twins=$((bad_twins + 1)); return; fi
  suite "$TMP/$1.sh"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $1 fails ($fail cases)"; else echo "  FAIL twin $1 still passes"; bad_twins=$((bad_twins + 1)); fi
}
twin domains-unchecked '/# MUT-domains$/d'
twin domain-substring  '/# MUT-domains$/s/grep -x --/grep --/;/# MUT-unknown$/d'
twin unknown-accepted  '/# MUT-unknown$/d'
twin one-domain-less   's/^REQUIRED="auth orders pricing account"/REQUIRED="auth orders pricing"/'
twin empty-accepted    's/^if \[ -z "\$url" \]; then .*# MUT-empty$/if [ -z "$url" ]; then :/'
twin shape-unchecked   's/^elif ! .*# MUT-shape$/elif false; then/'
twin reserved-accepted 's/^elif .*# MUT-reserved$/elif false; then/'
twin always-green      's/^exit 1$/exit 0/'
[ "$bad_twins" = 0 ] || { echo "FAIL: $bad_twins twin(s) did not fail"; exit 1; }
echo "all good"
