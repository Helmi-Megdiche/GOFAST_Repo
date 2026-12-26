#!/usr/bin/env bash
# k6 load test of GOFAST's own staging or local smoke stack (ZC5, #235). It reuses the ZAP scan's guard (zap/targets.sh).
#   accounts.sh on <t> | load.sh staging|local --orders-per-hour N --minutes N --p95-ms N --out DIR
#   accounts.sh on <t> | load.sh staging|local --sweep          cancels what a stopped run left open
# The credential lines come on stdin and reach k6 on its stdin, into a tmpfs: never argv, env, a host file or the report.
# Exit codes: 0 pass   1 too slow or errors   2 refused   3 incomplete   4 a secret was found in the report (deleted)   64 usage
case $- in *x*) echo "k6: refused: do not run under bash -x, it would print the secrets" >&2; exit 2 ;; esac # MUT-xtrace
set +x
set -euo pipefail
unset CONFIG SECRETS CRED BASIC basic_json cookies # a name the caller exported would carry our value into docker's environment: MUT-exported
umask 077

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
export PROOF_NAME=k6
# shellcheck source=/dev/null  # sourced at run time (CI runs shellcheck without -x)
. "$HERE/../zap/targets.sh"

K6_IMAGE=grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e # v2.4.0

usage() {
  echo "usage: <accounts lines on stdin> | load.sh staging|local --orders-per-hour N --minutes N --p95-ms N --out DIR  |  load.sh staging|local --sweep${1:+   ($1)}" >&2
  exit 64
}
[ "$#" -ge 2 ] || usage
TARGET=$1; shift
case "$TARGET" in staging | local) ;; *) usage ;; esac
SWEEP=0; PER_HOUR=""; MINUTES=""; P95=""; OUT=""
if [ "$1" = --sweep ]; then
  [ "$#" = 1 ] || usage
  SWEEP=1
else
  while [ "$#" -gt 0 ]; do
    [ "$#" -ge 2 ] || usage "no value for $1"
    case "$1" in
      --orders-per-hour) PER_HOUR=$2 ;;
      --minutes) MINUTES=$2 ;;
      --p95-ms) P95=$2 ;;
      --out) OUT=$2 ;;
      *) usage ;;
    esac
    shift 2
  done
  [ -n "$PER_HOUR" ] || usage "missing --orders-per-hour" # MUT-noperhour
  [ -n "$MINUTES" ] || usage "missing --minutes" # MUT-nominutes
  [ -n "$P95" ] || usage "missing --p95-ms" # MUT-nop95
  [ -n "$OUT" ] || usage "missing --out"
fi

hp() { if command -v cygpath > /dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
dk() { MSYS_NO_PATHCONV=1 docker "$@"; } # Git Bash must not rewrite container paths
json() { local s=${1//\\/\\\\}; printf '%s' "${s//\"/\\\"}"; }

PLAN=null
if [ "$SWEEP" = 0 ]; then
  PLAN=$(node "$(hp "$HERE/plan.mjs")" "$PER_HOUR" "$MINUTES" "$P95") || exit 2 # MUT-plan
  if [ -e "$OUT" ] && { [ ! -d "$OUT" ] || [ -n "$(ls -A "$OUT")" ]; }; then zap_refuse "--out must not exist or be an empty directory"; fi # MUT-out
fi

zap_targets "$TARGET" # MUT-guard: before stdin and before any docker run

# ---- the credential lines ----
declare -A CRED=()
while IFS=$'\t' read -r name kind value || [ -n "${name:-}" ]; do
  value=${value%$'\r'}
  [ -z "$name" ] || [ -z "$value" ] || CRED["$name $kind"]=$value
done
cookies=""
for ((n = 1; n <= 20; n++)); do
  name=$(printf 'customer%02d' "$n")
  [[ "${CRED["$name cookie"]:-}" =~ ^(__Host-)?session=[A-Za-z0-9_-]+$ ]] || zap_refuse "no credential line for $name" # MUT-cred
  cookies="$cookies${cookies:+,}\"${CRED["$name cookie"]:-}\""
done
[[ "${CRED["agent cookie"]:-}" =~ ^(__Host-)?session=[A-Za-z0-9_-]+$ ]] || zap_refuse "no credential line for agent" # MUT-agent
CA=${CRED["caddy ca"]:-}
[[ "$CA" =~ ^[A-Za-z0-9+/]+=*$ ]] || zap_refuse "no certificate line (caddy)" # MUT-ca
[ "${CRED["senders fake"]:-}" = yes ] || zap_refuse "the senders are not proved fake (no 'senders fake yes' line)" # MUT-fake
BEFORE=${CRED["orders count"]:-}
[[ "$BEFORE" =~ ^[0-9]+$ ]] || zap_refuse "no orders count line" # MUT-count
BASIC=${CRED["site basic"]:-}
basic_json=null
# shellcheck disable=SC2153  # set by zap_targets
if [ "$STAGING" = 1 ]; then
  [ -n "$BASIC" ] || zap_refuse "no basic-auth line (site)" # MUT-basic
  basic_json="\"$(json "$BASIC")\""
fi

# Every secret value, one per line, in memory. grep reads them on a pipe, so none is in a file or an argument.
SECRETS=$(for k in "${!CRED[@]}"; do
  v=${CRED[$k]}
  case "$k" in
    *" cookie") printf '%s\n' "$v" "${v#*=}" ;;
    "site basic") printf '%s\n' "$v" "${v#*:}" "$(printf '%s' "$v" | base64 | tr -d '\n')" ;;
  esac
done | sed '/^$/d')

# ---- the pinned addresses ----
SITE_DIAL_IP=$SITE_DIAL; BACKOFFICE_DIAL_IP=$BACKOFFICE_DIAL
if [ "$STAGING" = 0 ]; then # `caddy` is a name: k6 is given the container's address on that network
  cid=$(zap_local_compose ps -q caddy < /dev/null) || zap_refuse "cannot find the caddy container"
  ip=$(dk inspect -f "{{(index .NetworkSettings.Networks \"$EGRESS_NET\").IPAddress}}" "$cid" < /dev/null) || zap_refuse "cannot find caddy's address"
  [[ "$ip" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || zap_refuse "cannot find caddy's address"
  SITE_DIAL_IP=$ip:${SITE_DIAL##*:}; BACKOFFICE_DIAL_IP=$ip:${BACKOFFICE_DIAL##*:}
fi
authority() { local a=${1#https://}; case "$a" in *:*) echo "$a" ;; *) echo "$a:443" ;; esac; }
CONFIG=$(printf '{"staging":%s,"site":{"origin":"%s"},"backoffice":{"origin":"%s"},"hosts":{"%s":"%s","%s":"%s"},"plan":%s,"basic":%s,"agent":"%s","customers":[%s]}' \
  "$([ "$STAGING" = 1 ] && echo true || echo false)" "$SITE_ORIGIN" "$BACKOFFICE_ORIGIN" \
  "$(authority "$SITE_ORIGIN")" "$SITE_DIAL_IP" "$(authority "$BACKOFFICE_ORIGIN")" "$BACKOFFICE_DIAL_IP" \
  "$PLAN" "$basic_json" "${CRED["agent cookie"]:-}" "$cookies")

WORK=$(mktemp -d)
NAME="k6-$$-$RANDOM"
SCRUBBED=0; STARTED=0
if [ "$SWEEP" = 1 ]; then OUT=$WORK/out; fi
mkdir -p "$OUT/raw"; OUT=$(cd "$OUT" && pwd)
chmod 777 "$OUT/raw" # k6 runs as its own user; the parent stays 0700

scrub() { # 1 = a secret was in the report (or it could not be searched): its files are deleted
  local found=0
  [ "$SCRUBBED" = 0 ] && [ -n "$SECRETS" ] || return 0
  SCRUBBED=1
  grep -rqaF -f <(printf '%s\n' "$SECRETS") "$OUT" || found=$?
  if [ "$found" != 1 ]; then # MUT-leak
    find "$OUT" -mindepth 1 -delete
    echo "k6: a secret was in the report, or it could not be searched: its files were deleted" >&2
    return 1
  fi
}
# shellcheck disable=SC2329  # runs through the EXIT trap
cleanup() {
  local rc=$?
  trap '' INT TERM HUP
  trap - EXIT
  set +e
  [ "$STARTED" = 0 ] || dk rm -f "$NAME" > /dev/null 2>&1
  scrub || rc=4
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT
STOP=0
trap 'STOP=1' INT TERM HUP

# The script file only, read-only. The trap: a stop that comes before k6 starts would else be ignored by this shell (PID 1).
# SSL_CERT_DIR adds Caddy's root: the image's own bundle still counts.
# shellcheck disable=SC2016  # expands in the container
INSIDE='set -e; trap "exit 130" INT TERM; umask 077; mkdir /work/ca; IFS= read -r ca; printf %s "$ca" | base64 -d > /work/ca/root.crt; cat > /work/config.json; umask 022; export SSL_CERT_DIR=/work/ca; exec k6 run --quiet --no-usage-report /k6/script.js'
STARTED=1
set -m # its own process group: Ctrl-C reaches this script only, which stops k6 once and gracefully
printf '%s\n%s' "$CA" "$CONFIG" | dk run -i --rm --name "$NAME" --network "$EGRESS_NET" --cap-drop ALL --security-opt no-new-privileges --read-only \
  --tmpfs /work:rw,noexec,nosuid,nodev,size=4m,mode=0700,uid=12345,gid=12345 \
  -v "$(hp "$HERE/script.js"):/k6/script.js:ro" -v "$(hp "$OUT/raw"):/out:rw" \
  -e K6_NO_USAGE_REPORT=true -e K6_AUTO_EXTENSION_RESOLUTION=false \
  -e HTTP_PROXY= -e HTTPS_PROXY= -e http_proxy= -e https_proxy= \
  --entrypoint sh "$K6_IMAGE" -c "$INSIDE" &
pid=$!
set +m
sent=0
while kill -0 "$pid" 2> /dev/null; do
  if [ "$STOP" = 1 ] && [ "$sent" = 0 ] && dk kill --signal=INT "$NAME" > /dev/null 2>&1; then # MUT-stop
    sent=1; echo "k6: stopping: k6 cancels its orders first, wait" >&2
  fi
  sleep 0.5 || true
done
rc=0; wait "$pid" || rc=$?
# The docker client can die before its container: k6 must not go on loading after this script. A no-op when --rm did its work.
dk stop --signal=INT -t 120 "$NAME" > /dev/null 2>&1 || true # MUT-outlive
dk rm -f "$NAME" > /dev/null 2>&1 || true
STARTED=0
if [ "$STOP" = 1 ] && [ "$rc" = 0 ]; then rc=130; fi # MUT-stopped

verdict=0
if [ "$SWEEP" = 1 ]; then
  node "$(hp "$HERE/report.mjs")" sweep "$(hp "$OUT")" "$rc" || verdict=$?
else
  commit=$(git -C "$REPO" rev-parse --short=12 HEAD 2> /dev/null) || commit=unknown
  node "$(hp "$HERE/report.mjs")" run "$(hp "$OUT")" "$rc" "$PLAN" "$TARGET" "$BEFORE" "$commit" || verdict=$?
fi
case "$verdict" in 0 | 1 | 3) ;; *) verdict=3 ;; esac # MUT-crash
if [ "$STOP" = 1 ]; then verdict=3; fi # MUT-stopverdict
if [ "$verdict" = 3 ]; then
  echo "k6: orders may be left open: run accounts.sh off, then accounts.sh on | load.sh $TARGET --sweep, then off" >&2
fi
scrub || verdict=4
exit "$verdict"
