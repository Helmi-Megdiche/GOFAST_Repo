#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2015  # the single quotes hold a literal $ on purpose; `result` always succeeds, so A && ok || bad is safe
# Tests for .github/scripts/firebase-file.sh and for the way the Android workflows use it (APP-04). Fake values only.
# Run: bash .github/scripts/firebase-file.test.sh. RV-12: a table, plus broken copies ("twins") that MUST fail it.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="$HERE/firebase-file.sh"
FLOWS="$HERE/../workflows"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1
result() { # ok|bad, name
  if [ "$1" = ok ]; then pass=$((pass + 1)); [ "$VERBOSE" = 1 ] && echo "  ok   $2"
  else fail=$((fail + 1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $2"; fi
  return 0
}

APP=tn.gofast.client
MARK=fake-value-that-must-stay-hidden
good() { # app id, one more top-level member
  printf '{\n  "project_info": {"project_number": "000000000000", "project_id": "%s"},\n' "$MARK"
  printf '  "client": [{"client_info": {"android_client_info": {"package_name": "%s"}}, "api_key": [{"current_key": "%s"}]}]%s\n}' "$1" "$MARK" "${2:-}"
}
try() { # script, name, written|none|refused, value
  local rc=0 got out
  rm -f "$TMP/f.json"
  out=$(GOOGLE_SERVICES_JSON="$4" bash "$1" "$TMP/f.json" "$APP" 2>&1) || rc=$?
  if [ "$rc" != 0 ] && [ ! -e "$TMP/f.json" ]; then got=refused
  elif [ "$rc" = 0 ] && [ -s "$TMP/f.json" ]; then got=written
  elif [ "$rc" = 0 ] && [ ! -e "$TMP/f.json" ]; then got=none
  else got="exit $rc with a file"; fi
  [ "$got" = "$3" ] && result ok "$2" || result bad "$2: want $3, got $got"
  [ -n "$out" ] && ! grep -q "$MARK" <<< "$out" && result ok "$2: says something, never the value" || result bad "$2: silent, or the value is in the output"
  if [ "$got" = written ]; then
    [ "$(cat "$TMP/f.json")" = "$4" ] && [ "$(stat -c %a "$TMP/f.json")" = 600 ] && result ok "$2: same content, for the owner only" || result bad "$2: content or mode"
  fi
}
suite() { # script
  pass=0; fail=0
  try "$1" "the app's file" written "$(good "$APP")"
  try "$1" "no secret" none ""
  try "$1" "only spaces" none $' \n '
  try "$1" "another app's file" refused "$(good tn.gofast.driver)"
  try "$1" "a file cut short" refused "$(good "$APP" | head -c 150)"
  try "$1" "plain text" refused "$MARK"
  try "$1" "a server key" refused "{\"type\": \"service_account\", \"private_key\": \"$MARK\"}"
  try "$1" "a server key, then the right file" refused "{\"private_key\": \"$MARK\"} $(good "$APP")"
  try "$1" "two files" refused "$(good "$APP") $(good "$APP")"
  try "$1" "the right file with a server key added" refused "$(good "$APP" ", \"x\": [{\"private_key\": \"$MARK\"}]")"
}

echo "== firebase-file.sh: the table"
suite "$REAL"

echo "== the workflows"
has() { grep -qF -- "$2" "$FLOWS/$1" && result ok "$1 has: $2" || result bad "$1 lacks: $2"; }
has android-client.yml 'GOOGLE_SERVICES_JSON: ${{ secrets.CLIENT_GOOGLE_SERVICES_JSON }}'
has android-apk.yml 'run: bash .github/scripts/firebase-file.sh "apps/$APP/android/app/google-services.json" "tn.gofast.$APP"'
! grep -q 'GOOGLE_SERVICES\|secrets: inherit' "$FLOWS/android.yml" && result ok "the driver app gets no Firebase file" || result bad "android.yml passes a secret"
line() { grep -nF -- "$1" "$FLOWS/android-apk.yml" | head -n 1 | cut -d: -f1; }
[ "$(line 'firebase-file.sh')" -lt "$(line './gradlew assembleDebug')" ] && result ok "written before the first Gradle build" || result bad "Gradle builds before the file is written"
# Only the APK leaves the job: never a folder, where the file or what Gradle makes of it would be.
paths=$(sed -n '/upload-artifact@/,/^$/s/^ *path: //p' "$FLOWS/android-apk.yml")
[ -n "$paths" ] && ! grep -qv '/app-debug\.apk$' <<< "$paths" && result ok "only the APKs are uploaded" || result bad "an artifact is not an APK: $paths"

total_pass=$pass; total_fail=$fail

echo "== broken copies must fail the table"
VERBOSE=0
twin() { # name, sed program
  sed "$2" "$REAL" > "$TMP/twin.sh"
  if cmp -s "$REAL" "$TMP/twin.sh"; then echo "  FAIL twin $1 changes nothing"; total_fail=$((total_fail + 1)); return; fi
  suite "$TMP/twin.sh"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $1 is caught"; total_pass=$((total_pass + 1)); else echo "  FAIL twin $1 passes"; total_fail=$((total_fail + 1)); fi
}
twin "no check of the server key" 's/private_key|client_secret|refresh_token/never-there/'
twin "several documents" "s/jq -es 'length == 1 and (.\[0\] | type == \"object\")'/jq -e 'type == \"object\"'/"
twin "no check of the app" 's/index(\$app) != null/true/'
twin "the value printed" 's/^echo "Firebase file written.*/echo "$json"/'
twin "readable by all" 's/umask 077/umask 022/'

echo "$total_pass passed, $total_fail failed"
[ "$total_fail" = 0 ]
