#!/usr/bin/env bash
# OWASP ZAP scan of GOFAST's own staging or local smoke stack (#235), one run per role.
#   accounts.sh on <t> | zap.sh staging|local [--roles a,b] [--active none|quick|full] [--jobs 1..4] [--rps N] --out DIR
# Each role: ZAP on a Docker network with no way out but the gate (gate.mjs), which alone holds the session and pins the target.
# The credential lines come on stdin and go to the gate on its stdin: never argv, env, a file or the report.
# Exit codes: 0 pass   1 findings   2 refused   3 incomplete   4 a secret was found in the report (which is deleted)   64 usage
case $- in *x*) echo "zap: refused: do not run under bash -x, it would print the secrets" >&2; exit 2 ;; esac # MUT-xtrace
set +x
set -euo pipefail
umask 077

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
# shellcheck source=/dev/null  # sourced at run time (CI runs shellcheck without -x)
. "$HERE/targets.sh"

ALL_ROLES=visitor,individual,merchant,driver,partner,agent,operations,logistics,customer_service,accountant,management,admin,cashier,hr
ZAP_IMAGE=zaproxy/zap-stable@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c
# ZAP's upstream proxy is the gate, for localhost names too.
ZAP_PROXY_OPTS=(-config network.connection.httpProxy.enabled=true -config network.connection.httpProxy.host=gate
  -config network.connection.httpProxy.port=8090 -config network.connection.timeoutInSecs=120) # the gate makes requests wait their turn
TRIES=600 # half seconds

usage() { echo "usage: <accounts lines on stdin> | zap.sh staging|local [--roles a,b] [--active none|quick|full] [--jobs 1..4] [--rps N] --out DIR" >&2; exit 64; }
[ "$#" -ge 1 ] || usage
TARGET=$1; shift
ROLES=$ALL_ROLES; ACTIVE=none; JOBS=2; RPS=20; OUT=""
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage
  case "$1" in
    --roles) ROLES=$2 ;;
    --active) ACTIVE=$2 ;;
    --jobs) JOBS=$2 ;;
    --rps) RPS=$2 ;;
    --out) OUT=$2 ;;
    *) usage ;;
  esac
  shift 2
done
case "$TARGET" in staging | local) ;; *) usage ;; esac
case "$ACTIVE" in none | quick | full) ;; *) usage ;; esac
[[ "$JOBS" =~ ^[1-4]$ && "$RPS" =~ ^[1-9][0-9]{0,3}$ && -n "$OUT" ]] || usage
IFS=, read -ra ROLE_LIST <<< "$ROLES"
[ "${#ROLE_LIST[@]}" -gt 0 ] || usage
for r in "${ROLE_LIST[@]}"; do [[ ",$ALL_ROLES," == *",$r,"* && -n "$r" ]] || usage; done
[ "$(printf '%s\n' "${ROLE_LIST[@]}" | sort | uniq -d)" = "" ] || usage
if [ -e "$OUT" ] && { [ ! -d "$OUT" ] || [ -n "$(ls -A "$OUT")" ]; }; then zap_refuse "--out must not exist or be an empty directory"; fi # MUT-out

zap_targets "$TARGET" # MUT-guard: before stdin and before any docker run

BUNDLE="$REPO/packages/contract/dist/openapi.bundled.yaml"
[ -f "$BUNDLE" ] || zap_refuse "the contract bundle is missing: pnpm --filter @fastgo/contract bundle"
NODE_IMAGE=$(sed -n 's/^ARG NODE_IMAGE=//p' "$REPO/infra/docker/api.Dockerfile" | head -n 1)
[[ "$NODE_IMAGE" == *@sha256:* ]] || zap_refuse "no pinned node image in infra/docker/api.Dockerfile"

surface_of() {
  case "$1" in
    visitor | individual | merchant) echo site ;;
    driver) echo driver ;;
    *) echo backoffice ;;
  esac
}

declare -A CRED=()
while IFS=$'\t' read -r name kind value || [ -n "${name:-}" ]; do
  value=${value%$'\r'}
  [ -z "$name" ] || [ -z "$value" ] || CRED["$name $kind"]=$value
done
BASIC=${CRED["site basic"]:-}
for r in "${ROLE_LIST[@]}"; do
  case "$r" in
    visitor) ;;
    partner) [ -n "${CRED["partner bearer"]:-}" ] || zap_refuse "no credential line for partner" ;; # MUT-cred
    *) [ -n "${CRED["$r cookie"]:-}" ] || zap_refuse "no credential line for $r" ;; # MUT-cred
  esac
  # shellcheck disable=SC2153  # set by zap_targets
  if [ "$STAGING" = 1 ] && [ "$(surface_of "$r")" != backoffice ]; then
    [ -n "$BASIC" ] || zap_refuse "no basic-auth line (site) for $r" # MUT-basic
  fi
done

hp() { if command -v cygpath > /dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
dk() { MSYS_NO_PATHCONV=1 docker "$@"; } # Git Bash must not rewrite container paths
json() { local s=${1//\\/\\\\}; printf '%s' "${s//\"/\\\"}"; }

WORK=$(mktemp -d)
RUN="zap-$$-$RANDOM"
SCRUBBED=0; OUT_MADE=0

# Every secret value, one per line, in memory. grep reads them on a pipe, so none is in a file or an argument.
SECRETS=$(for k in "${!CRED[@]}"; do
  v=${CRED[$k]}
  case "$k" in
    *" cookie") printf '%s\n' "$v" "${v#*=}" ;;
    "site basic") printf '%s\n' "$v" "${v#*:}" "$(printf '%s' "$v" | base64 | tr -d '\n')" ;;
    *) printf '%s\n' "$v" ;;
  esac
done | sed '/^$/d')

scrub() { # 1 = a secret was in the report, which is then deleted
  [ "$OUT_MADE" = 1 ] && [ "$SCRUBBED" = 0 ] && [ -n "$SECRETS" ] || return 0
  SCRUBBED=1
  if grep -rqaF -f <(printf '%s\n' "$SECRETS") "$OUT"; then # MUT-leak
    find "$OUT" -mindepth 1 -delete
    echo "zap: a secret was in the report: its files were deleted" >&2
    return 1
  fi
}
# shellcheck disable=SC2329  # runs through the EXIT trap
cleanup() {
  local rc=$? r pids
  trap '' INT TERM
  trap - EXIT
  set +e
  pids=$(jobs -p)
  # shellcheck disable=SC2086
  [ -z "$pids" ] || kill $pids 2> /dev/null
  wait 2> /dev/null
  for r in "${ROLE_LIST[@]}"; do
    dk rm -f "$RUN-$r-zap" "$RUN-$r-gate" > /dev/null 2>&1 # MUT-rm
    dk network rm "$RUN-$r" > /dev/null 2>&1
  done
  scrub || rc=4
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$OUT"; OUT_MADE=1
OUT=$(cd "$OUT" && pwd)

wait_for() { # file, pid to watch ("" = none): the file says "}" at its end
  local i
  for ((i = 0; i < TRIES; i++)); do
    if [ -s "$1" ] && grep -q '}' "$1"; then return 0; fi
    if [ -n "$2" ] && ! kill -0 "$2" 2> /dev/null; then [ -s "$1" ] && return 0; return 1; fi
    sleep 0.5
  done
  return 1
}

# One role, in a subshell of its own. Non-zero = the role did not run to the end.
scan() {
  local role=$1 surface origin dial dir gate zap net verify=false staging=false cred="" sep="" ops gpid rc=0 rps=$RPS
  if [ "$role" = partner ]; then rps=0.9; fi # an API key may make 60 requests a minute (PRO-07)
  surface=$(surface_of "$role")
  case "$surface" in
    site) origin=$SITE_ORIGIN; dial=$SITE_DIAL ;;
    driver) origin=$DRIVER_ORIGIN; dial=$DRIVER_DIAL ;;
    backoffice) origin=$BACKOFFICE_ORIGIN; dial=$BACKOFFICE_DIAL ;;
  esac
  # staging: the site and the driver app have real certificates; the back office has Caddy's own (compose.staging.yaml)
  if [ "$STAGING" = 1 ]; then staging=true; [ "$surface" = backoffice ] || verify=true; fi
  local authority=${origin#https://} host
  host=${authority%:*}
  dir="$WORK/$role"; net="$RUN-$role"; gate="$net-gate"; zap="$net-zap"
  mkdir -p "$dir/gate" "$dir/zap/raw"
  ops=$(node "$(hp "$HERE/spec.mjs")" ops "$role") || return 1
  MSYS_NO_PATHCONV=1 openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$host" -addext "subjectAltName=DNS:$host" \
    -keyout "$(hp "$dir/gate/key.pem")" -out "$(hp "$dir/gate/cert.pem")" > /dev/null 2>&1 || return 1
  printf '{"role":"%s","origin":"%s","dial":{"host":"%s","port":%s},"verifyTls":%s,"staging":%s,"listen":8090,"cert":"/work/cert.pem","key":"/work/key.pem","ops":%s,"denyPages":["/stats","/tiles","/ws"],"rps":%s,"active":"%s","outDir":"/work"}\n' \
    "$role" "$origin" "${dial%:*}" "${dial##*:}" "$verify" "$staging" "$ops" "$rps" "$ACTIVE" > "$dir/gate/gate.json"

  if [ "$role" = partner ]; then cred="\"bearer\":\"$(json "${CRED["partner bearer"]}")\""; sep=,
  elif [ "$role" != visitor ]; then cred="\"cookie\":\"$(json "${CRED["$role cookie"]}")\""; sep=,; fi
  if [ "$STAGING" = 1 ] && [ "$surface" != backoffice ]; then cred="$cred$sep\"basic\":\"$(json "$BASIC")\""; fi

  {
    dk network create --internal -o com.docker.network.bridge.inhibit_ipv4=true "$net" &&
      dk create -i --name "$gate" --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
        --network "$EGRESS_NET" -v "$(hp "$HERE"):/zap:ro" -v "$(hp "$dir/gate"):/work:rw" "$NODE_IMAGE" node /zap/gate.mjs /work/gate.json &&
      dk network connect --alias gate "$net" "$gate"
  } > "$dir/docker.log" 2>&1 < /dev/null || { echo "zap: $role: docker failed: $(tail -n 1 "$dir/docker.log")" >&2; return 1; }
  printf '{%s}' "$cred" | dk start -a -i "$gate" > "$dir/gate.log" 2>&1 &
  gpid=$!

  if ! wait_for "$dir/gate/ready.json" "$gpid" || ! grep -Eq '"ok" *: *true' "$dir/gate/ready.json"; then
    echo "zap: $role: the gate did not start: $(sed -n 's/.*"reason" *: *"\([^"]*\)".*/\1/p' "$dir/gate/ready.json" 2> /dev/null)" >&2
    rc=1
  else
    [ -f "$dir/gate/ids.json" ] || echo '{}' > "$dir/gate/ids.json"
    node "$(hp "$HERE/spec.mjs")" spec "$role" "$origin" "$(hp "$dir/gate/ids.json")" "$(hp "$dir/zap/spec.json")" > /dev/null &&
      node "$(hp "$HERE/plan.mjs")" "$role" "$origin" "$surface" "$ACTIVE" "$(hp "$dir/zap/plan.yaml")" > /dev/null || return 1
    chmod 777 "$dir/zap" "$dir/zap/raw" # ZAP runs as its own user; the parent stays 0700
    chmod 644 "$dir/zap/spec.json" "$dir/zap/plan.yaml"
    local zrc=0
    dk run --rm --name "$zap" --network "$net" --cap-drop ALL --security-opt no-new-privileges -v "$(hp "$dir/zap"):/zap/wrk:rw" \
      "$ZAP_IMAGE" zap.sh -cmd -silent -autorun /zap/wrk/plan.yaml "${ZAP_PROXY_OPTS[@]}" > "$dir/zap.log" 2>&1 < /dev/null || zrc=$?
    if [ "$zrc" != 0 ] && [ "$zrc" != 2 ]; then # 2 = the plan ran with warnings
      echo "zap: $role: ZAP failed ($zrc):" >&2
      grep -E 'WARN|ERROR|Automation plan|: Error ' "$dir/zap.log" | tail -n 5 >&2 || true
      rc=1
    fi
    dk stop -t 30 "$gate" > /dev/null 2>&1 || rc=1
    wait_for "$dir/gate/gate-stats.json" "" || rc=1
  fi
  local f
  if [ -f "$dir/zap.log" ]; then cp "$dir/zap.log" "$dir/zap/zap.log"; fi
  for f in gate-stats.json ready.json; do if [ -f "$dir/gate/$f" ]; then cp "$dir/gate/$f" "$dir/zap/$f"; fi; done
  node "$(hp "$HERE/report.mjs")" one "$role" "$(hp "$dir/zap")" "$(hp "$OUT")" > /dev/null || rc=1
  dk rm -f "$gate" > /dev/null 2>&1 || true
  dk network rm "$net" > /dev/null 2>&1 || true
  return "$rc"
}

for r in "${ROLE_LIST[@]}"; do
  while [ "$(jobs -rp | wc -l)" -ge "$JOBS" ]; do wait -n || true; done
  { if scan "$r"; then :; else : > "$WORK/failed-$r"; fi; } < /dev/null &
done
wait

rc=0; failed=""
for r in "${ROLE_LIST[@]}"; do
  if [ -e "$WORK/failed-$r" ]; then echo "zap: $r: not scanned to the end" >&2; failed="$failed${failed:+,}$r"; fi
done
commit=$(git -C "$REPO" rev-parse --short=12 HEAD 2> /dev/null) || commit=unknown
node "$(hp "$HERE/report.mjs")" all "$(hp "$OUT")" "$(IFS=,; echo "${ROLE_LIST[*]}")" "$failed" \
  "Target: $TARGET. Active scan: $ACTIVE. Scripts at commit $commit." || rc=$?
case "$rc" in 0 | 1 | 3) ;; *) rc=3 ;; esac
[ -z "$failed" ] || rc=3 # MUT-failed
scrub || rc=4
exit "$rc"
