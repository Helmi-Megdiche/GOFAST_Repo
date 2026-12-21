#!/usr/bin/env bash
# T58 evidence on staging (H1, GH-235): does the WAF let normal use through and stop a common attack?
#   Usage: printf '%s\n' "$STAGING_PASSWORD" | t58.sh <target> --expect detection|blocking
#   <target> is the staging domain. The basic-auth password is read from stdin (one line), never from argv or the env, and
#   reaches curl through a config file descriptor, so it shows in no process list. User: $STAGING_USER (default gofast).
# Refuses unless the staging-only guard passes (operator mode: runs from a PC, no "local"). Nothing is sent before that.
# Prints a TSV on stdout: case, method, path, status, expected, result. Exit codes:
#   0 every row passed      1 a row failed (a 401 on any row is a FAIL: wrong basic-auth password)      2 refused by the guard      3 no row failed but a row was skipped (the import row, on a checkout whose contract has no import route)
#   64 usage (bad arguments, empty password)
# HTTPS_PORT (optional, default 443) is the port of https://<target>, for a staging that does not listen on 443.
# --expect detection: nothing may be 403 (the WAF only logs). --expect blocking: the attacks must be 403, normal use must not be.
# A 403 on a normal row can also be the API's own FORBIDDEN: read the Caddy audit log for that request before calling it a false positive.
# A run from a laptop is a dev test, never T58 evidence: the guard refuses everything but the staging domain.
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=/dev/null  # ../lib/staging-only.sh, sourced at run time (CI runs shellcheck without -x)
. "$HERE/../lib/staging-only.sh"

usage() { echo "usage: <password on stdin> | t58.sh <target> --expect detection|blocking" >&2; exit 64; }
[ "$#" = 3 ] && [ "$2" = --expect ] || usage
target="$1"; mode="$3"
case "$mode" in detection | blocking) ;; *) usage ;; esac

staging_only_guard "$target" # MUT-guard

IFS= read -r PW || true
[ -n "$PW" ] || { echo "t58: the password must come on stdin (one line)" >&2; exit 64; }
BASIC_USER="${STAGING_USER:-gofast}"
PORT="${HTTPS_PORT:-443}"
[[ "$PORT" =~ ^[0-9]{1,5}$ ]] || { echo "t58: HTTPS_PORT must be a number" >&2; exit 64; } # MUT-port

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
# curl config line for the basic-auth login; backslash and double quote escaped as curl's config format wants
curlcfg() { local p=${PW//\\/\\\\}; p=${p//\"/\\\"}; printf 'user = "%s:%s"\n' "$BASIC_USER" "$p"; }

# a 1 MB file with a JPEG header
{ printf '\377\330\377\340\000\020JFIF\000'; head -c 1048565 /dev/zero; } > "$work/photo.jpg"
printf 'nom,telephone,adresse\nSté Délice,+21620123456,"Rue de Marseille, Tunis"\nمطعم,+21650123456,صفاقس\n' > "$work/import.csv"

fails=0; skips=0
judge() { # status expect -> 0 if the row passes. 000 (no answer) is never a pass.
  case "$2" in
    403) [ "$1" = 403 ] ;;
    *) [[ "$1" =~ ^[0-9]{3}$ ]] && [ "$1" != 000 ] && [ "$1" != 403 ] ;; # MUT-000
  esac
}
row() { # name method path expect [curl args...]
  local name=$1 method=$2 path=$3 expect=$4 st res; shift 4
  st=$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 -H 'Expect:' -K <(curlcfg) -X "$method" "$@" "https://$target:$PORT$path" 2>/dev/null) # MUT-cfg
  [ -n "$st" ] || st=000
  if [ "$st" = 401 ]; then # MUT-401
    res=FAIL; fails=$((fails + 1)); echo "t58: 401 on $name: check the basic-auth password (and STAGING_USER)" >&2
  elif judge "$st" "$expect"; then res=PASS; else res=FAIL; fails=$((fails + 1)); fi
  [ "$expect" = 403 ] || expect='!=403'
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$method" "$path" "$st" "$expect" "$res"
}

if [ "$mode" = blocking ]; then ATTACK=403; else ATTACK='!=403'; fi # MUT-attack

printf 'case\tmethod\tpath\tstatus\texpected\tresult\n'
# Normal use: never 403 (the routes may not exist yet: any other answer proves the WAF let the request through)
row arabic-text POST /v1/orders '!=403' -H 'Content-Type: application/json; charset=utf-8' \
  --data-binary '{"note":"التوصيل غدا صباحا","phone":"+216 20 123 456"}'
row photo POST /v1/uploads '!=403' -F "file=@$work/photo.jpg;type=image/jpeg" -F kind=photo
if grep -q '/v1/order-imports' "$HERE/../../../packages/contract/openapi.yaml" 2> /dev/null; then
  row import POST /v1/order-imports '!=403' -F "file=@$work/import.csv;type=text/csv"
else
  printf 'import\tn/a\tn/a\tn/a\tn/a\tSKIP (merchants phase 2e: no import route in the contract yet)\n'; skips=$((skips + 1))
fi
# Common attacks
row sqli GET "/?q=%27%20OR%201%3D1--" "$ATTACK"
row xss GET "/?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E" "$ATTACK"
row path-traversal GET "/../../etc/passwd" "$ATTACK" --path-as-is
row scanner-ua GET "/" "$ATTACK" -A sqlmap

[ "$fails" = 0 ] || exit 1
[ "$skips" = 0 ] || exit 3
exit 0
