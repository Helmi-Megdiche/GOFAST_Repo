#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted sed programs contain a literal $ on purpose
# Tests for .github/scripts/e2e-verdict.sh (#114): the decision behind the "E2E (Playwright, axe-core)" check.
# Run: bash .github/scripts/e2e-verdict.test.sh. RV-12: a table of every combination that matters, plus twins
# (broken copies of the script) that MUST make the table fail. Fake values only.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="${VERDICT_SH:-$HERE/e2e-verdict.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0

# verdict <script> <name> <green|red> CODE WEB SHARDS API PRIOR [BACKOFFICE] [DRIVER] [CLIENT]  (BACKOFFICE defaults to the value of API, DRIVER to BACKOFFICE, CLIENT to DRIVER)
verdict() {
  local s="$1" name="$2" want="$3"; shift 3
  local rc=0 got
  CODE=$1 WEB=$2 SHARDS=$3 API=$4 PRIOR=$5 BACKOFFICE=${6-$4} DRIVER=${7-${6-$4}} CLIENT=${8-${7-${6-$4}}} bash "$s" > /dev/null 2>&1 || rc=$?
  [ "$rc" = 0 ] && got=green || got=red
  if [ "$got" = "$want" ]; then pass=$((pass + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  ok   $name"
  else fail=$((fail + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  FAIL $name: want $want got $got"; fi
  return 0
}

# recorded <script> <name> <true|false> SHARDS API BACKOFFICE DRIVER CLIENT: may ci.yml keep this tree as "passed e2e" (#179)?
recorded() {
  local s="$1" name="$2" want="$3" got; shift 3
  : > "$TMP/output"
  CODE=true WEB=true PRIOR=false SHARDS=$1 API=$2 BACKOFFICE=$3 DRIVER=$4 CLIENT=$5 GITHUB_OUTPUT="$TMP/output" bash "$s" > /dev/null 2>&1
  got=$(sed -n 's/^record=//p' "$TMP/output")
  if [ "$got" = "$want" ]; then pass=$((pass + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  ok   $name"
  else fail=$((fail + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  FAIL $name: want record=$want got '$got'"; fi
  return 0
}

suite() {
  local s="$1"; pass=0; fail=0
  # #179: the tree is kept only when every e2e job passed. One left out would let main go green without it.
  recorded "$s" "record: all five passed" true success success success success success
  local i j bad
  for bad in failure cancelled skipped ""; do
    for i in 1 2 3 4 5; do
      local -a r=(success success success success success); r[i - 1]="$bad"
      j=$(cut -d' ' -f"$i" <<< "shards api-mode back-office driver client")
      recorded "$s" "record: no, the $j e2e is '${bad:-empty}'" false "${r[@]}"
    done
  done
  #       name                                                  want   CODE  WEB   SHARDS     API        PRIOR
  verdict "$s" "web change, all passed"                         green  true  true  success    success    false
  verdict "$s" "docs only: both skipped"                        green  false false skipped    skipped    false
  verdict "$s" "api only: shards skipped, api e2e passed (#114)" green true  false skipped    success    false
  verdict "$s" "push: same tree passed on its PR"               green  true  true  skipped    skipped    true
  # Red: something failed.
  verdict "$s" "a shard failed"                                 red    true  true  failure    success    false
  verdict "$s" "a shard was cancelled"                          red    true  true  cancelled  success    false
  verdict "$s" "api e2e failed, shards passed"                  red    true  true  success    failure    false
  verdict "$s" "api e2e cancelled, shards passed"               red    true  true  success    cancelled  false
  verdict "$s" "api only: api e2e failed (shards skipped)"      red    true  false skipped    failure    false
  verdict "$s" "api only: api e2e cancelled"                    red    true  false skipped    cancelled  false
  verdict "$s" "both failed"                                    red    true  true  failure    failure    false
  # Red: something that should have run did not (a failed `checks` job skips both).
  verdict "$s" "web change, checks failed: both skipped"        red    true  true  skipped    skipped    false
  verdict "$s" "api only, checks failed: api e2e skipped"       red    true  false skipped    skipped    false
  verdict "$s" "web change, shards ran, api e2e skipped"        red    true  true  success    skipped    false
  verdict "$s" "web change, api e2e ran, shards skipped"        red    true  true  skipped    success    false
  # Red: the `changes` job itself failed (empty outputs): nothing may be taken as "not needed".
  verdict "$s" "changes failed: empty outputs, all skipped"     red    ""    ""    skipped    skipped    ""
  verdict "$s" "changes failed, api e2e skipped, shards skipped" red   ""    ""    skipped    skipped    false
  verdict "$s" "web empty, code true: shards skipped"           red    true  ""    skipped    success    false
  verdict "$s" "code empty, web false: nothing is excused"      red    ""    false skipped    skipped    false
  # PRIOR only excuses a skip, never a failure.
  verdict "$s" "prior passed but a shard failed"                red    true  true  failure    skipped    true
  verdict "$s" "prior passed but api e2e failed"                red    true  true  skipped    failure    true
  # GH-25: the back-office e2e is a third job with the same rules as the api-mode one.
  #       name                                                  want   CODE  WEB   SHARDS     API        PRIOR  BACKOFFICE
  verdict "$s" "back-office e2e failed, the rest passed"        red    true  true  success    success    false  failure
  verdict "$s" "back-office e2e cancelled, the rest passed"     red    true  true  success    success    false  cancelled
  verdict "$s" "back-office e2e skipped although code changed"  red    true  true  success    success    false  skipped
  verdict "$s" "back-office e2e empty (job missing)"            red    true  true  success    success    false  ""
  verdict "$s" "docs only: back-office skipped too"             green  false false skipped    skipped    false  skipped
  verdict "$s" "push: back-office skipped, tree passed"         green  true  true  skipped    skipped    true   skipped
  verdict "$s" "prior passed but back-office e2e failed"        red    true  true  skipped    skipped    true   failure
  # The back-office job passing must not excuse a missing api-mode job (it would hide the api twins above).
  verdict "$s" "web change, api e2e skipped, back-office passed" red    true  true  success    skipped    false  success
  verdict "$s" "code empty, api skipped, back-office passed"    red    ""    false skipped    skipped    false  success
  verdict "$s" "api only: back-office passed with the rest"     green  true  false skipped    success    false  success
  # GH-49: the driver app e2e is a fourth job with the same rules (last column = DRIVER; it defaults to the BACKOFFICE value).
  #       name                                                  want   CODE  WEB   SHARDS     API        PRIOR  BO       DRIVER
  verdict "$s" "driver e2e failed, the rest passed"             red    true  true  success    success    false  success  failure
  verdict "$s" "driver e2e cancelled, the rest passed"          red    true  true  success    success    false  success  cancelled
  verdict "$s" "driver e2e skipped although code changed"       red    true  true  success    success    false  success  skipped
  verdict "$s" "driver e2e empty (job missing)"                 red    true  true  success    success    false  success  ""
  verdict "$s" "docs only: driver skipped too"                  green  false false skipped    skipped    false  skipped  skipped
  verdict "$s" "push: driver skipped, tree passed"              green  true  true  skipped    skipped    true   skipped  skipped
  verdict "$s" "prior passed but driver e2e failed"             red    true  true  skipped    skipped    true   skipped  failure
  # APP-01: the client app e2e is a fifth job with the same rules (last column = CLIENT; it defaults to the DRIVER value).
  #       name                                                  want   CODE  WEB   SHARDS     API        PRIOR  BO       DRIVER   CLIENT
  verdict "$s" "client e2e failed, the rest passed"             red    true  true  success    success    false  success  success  failure
  verdict "$s" "client e2e cancelled, the rest passed"          red    true  true  success    success    false  success  success  cancelled
  verdict "$s" "client e2e skipped although code changed"       red    true  true  success    success    false  success  success  skipped
  verdict "$s" "client e2e empty (job missing)"                 red    true  true  success    success    false  success  success  ""
  verdict "$s" "docs only: client skipped too"                  green  false false skipped    skipped    false  skipped  skipped  skipped
  verdict "$s" "push: client skipped, tree passed"              green  true  true  skipped    skipped    true   skipped  skipped  skipped
  verdict "$s" "prior passed but client e2e failed"             red    true  true  skipped    skipped    true   skipped  skipped  failure
  verdict "$s" "driver skipped, client passed"                  red    true  true  success    success    false  success  skipped  success
  verdict "$s" "all five passed"                                green  true  true  success    success    false  success  success  success
  verdict "$s" "all four passed"                                green  true  true  success    success    false  success  success
  verdict "$s" "web change, back-office skipped, driver passed" red    true  true  success    success    false  skipped  success
  verdict "$s" "api only: driver passed with the rest"          green  true  false skipped    success    false  success  success
}

echo "== e2e-verdict.sh: the table"
VERBOSE=1 suite "$REAL"
real_pass=$pass; real_fail=$fail
echo "   $real_pass ok, $real_fail failed"
[ "$real_fail" = 0 ] || { echo "FAIL: the real script does not pass its own table"; exit 1; }

echo "== twins (each broken copy must fail the table)"
twins_bad=0; n=0
twin() { # name, sed expression applied to the script
  local f="$TMP/twin-$1.sh"; n=$((n + 1))
  sed "$2" "$REAL" > "$f"
  if cmp -s "$f" "$REAL"; then echo "  BROKEN TWIN $1: the sed did not change the script"; twins_bad=$((twins_bad + 1)); return; fi
  suite "$f"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $1 fails ($fail cases)"
  else echo "  FAIL twin $1 still passes"; twins_bad=$((twins_bad + 1)); fi
}
twin webskip-always-ok       '/# MUT-webskip$/s/ \&\& \[ "\$WEB" = false \]//'
twin webskip-never-ok        '/# MUT-webskip$/d'
twin web-empty-is-false      '/# MUT-webskip$/s/"\$WEB" = false/"$WEB" != true/'
twin apiskip-always-ok       '/# MUT-apiskip$/s/ \&\& \[ "\$CODE" = false \]//'
twin apiskip-never-ok        '/# MUT-apiskip$/d'
twin code-empty-is-false     '/# MUT-apiskip$/s/"\$CODE" = false/"$CODE" != true/'
twin prior-no-shard-excuse   '/# MUT-prior$/d'
twin prior-no-api-excuse     '/# MUT-priorapi$/d'
twin prior-excuses-failure   '/# MUT-prior$/s/\[ "\$SHARDS" = skipped \] \&\& //'
twin api-success-not-needed  '/# MUT-apisuccess$/d'
twin shard-success-not-needed '/# MUT-shardsuccess$/d'
twin bo-success-not-needed   '/# MUT-bosuccess$/d'
twin boskip-always-ok        '/# MUT-boskip$/s/ \&\& \[ "\$CODE" = false \]//'
twin boskip-never-ok         '/# MUT-boskip$/d'
twin prior-no-bo-excuse      '/# MUT-priorbo$/d'
twin dr-success-not-needed   '/# MUT-drsuccess$/d'
twin drskip-always-ok        '/# MUT-drskip$/s/ \&\& \[ "\$CODE" = false \]//'
twin drskip-never-ok         '/# MUT-drskip$/d'
twin prior-no-dr-excuse      '/# MUT-priordr$/d'
twin cl-success-not-needed   '/# MUT-clsuccess$/d'
twin clskip-always-ok        '/# MUT-clskip$/s/ \&\& \[ "\$CODE" = false \]//'
twin clskip-never-ok         '/# MUT-clskip$/d'
twin prior-no-cl-excuse      '/# MUT-priorcl$/d'
twin client-not-in-verdict   's/ \&\& \[ "\$client_ok" = true \]; then/; then/'
twin driver-not-in-verdict   's/ \&\& \[ "\$driver_ok" = true \] \&\&/ \&\&/'
for v in SHARDS API BACKOFFICE DRIVER CLIENT; do
  twin "record-without-$v" "/# MUT-recordlist\$/s/ \"\\\$$v\"//"
done
twin record-always           '/# MUT-recordall$/d'
twin record-skipped-is-fine  '/# MUT-recordall$/s/ || record=false/ || [ "$result" = skipped ] || record=false/'

# ci.yml: the recording step hangs on that answer, in the job that waits for the five e2e jobs, and nowhere else (#179).
flow="$HERE/../workflows/ci.yml"; job=$(sed -n '/^  e2e:$/,/^  api-int:$/p' "$flow")
for part in 'needs: [changes, e2e-shard, e2e-api, e2e-backoffice, e2e-driver, e2e-client, e2e-prior]' 'id: verdict' \
  "if: \${{ github.event_name == 'pull_request' && steps.verdict.outputs.record == 'true' }}" 'name: e2e-tree'; do
  if grep -qF -- "$part" <<< "$job"; then echo "  ok   ci.yml, job e2e: $part"
  else echo "  FAIL ci.yml, job e2e lacks: $part"; twins_bad=$((twins_bad + 1)); fi
done
[ "$(grep -c 'name: e2e-tree$' "$flow")" = 1 ] || { echo "  FAIL e2e-tree is uploaded in more than one place"; twins_bad=$((twins_bad + 1)); }

if [ "$twins_bad" != 0 ]; then echo "FAIL: $twins_bad twin(s) did not fail, or ci.yml is not wired"; exit 1; fi
echo "all good: $real_pass cases, $n twins failed as required"
