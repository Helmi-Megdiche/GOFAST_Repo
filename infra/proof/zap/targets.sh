#!/usr/bin/env bash
# Where the ZAP scan may go (#235). SOURCED by zap.sh and accounts.sh: `zap_targets staging|local` sets the three origins, the
# three dials (host:port), EGRESS_NET and STAGING, or prints one "zap: refused: ..." line (never a host name) and exits 2.
# No URL can be passed: staging values come from the environment and pass the staging-only guard, local is the smoke stack only.
# shellcheck disable=SC2034  # the variables are read by the scripts that source this file

ZAP_HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ZAP_COMPOSE_DIR=$(cd "$ZAP_HERE/../../compose" 2> /dev/null && pwd)
# shellcheck source=/dev/null  # ../lib/staging-only.sh, sourced at run time
. "$ZAP_HERE/../lib/staging-only.sh"

zap_refuse() { echo "${PROOF_NAME:-zap}: refused: $1" >&2; exit 2; }

zap_local_compose() {
  docker compose -p gofast --project-directory "$ZAP_COMPOSE_DIR" -f "$ZAP_COMPOSE_DIR/compose.yaml" \
    --env-file "$ZAP_COMPOSE_DIR/smoke/smoke.env" "$@"
}

# The smoke stack and nothing else. It must run WITHOUT a worker: a worker would send what the scan queues.
zap_local_checks() {
  local f="$ZAP_COMPOSE_DIR/smoke/smoke.env" up envs
  [ -z "${GOFAST_ENV+x}" ] || zap_refuse "GOFAST_ENV is set: local is only for the smoke stack" # MUT-localenv
  [ "$(grep '^SITE_URL=' "$f" 2> /dev/null)" = "SITE_URL=https://localhost:18443" ] || zap_refuse "smoke.env is not the smoke stack's (SITE_URL)" # MUT-siteurl
  grep -Eq '^COMPOSE_PROFILES=(.*,)?setup(,.*)?$' "$f" || zap_refuse "smoke.env is not the smoke stack's (COMPOSE_PROFILES)" # MUT-profiles
  up=$(zap_local_compose ps --status running --services 2> /dev/null < /dev/null) || zap_refuse "cannot ask docker about the smoke stack"
  grep -qx caddy <<< "$up" || zap_refuse "the smoke stack is not running (caddy)" # MUT-caddy
  grep -qx api <<< "$up" || zap_refuse "the smoke stack is not running (api)" # MUT-api
  if grep -qx worker <<< "$up"; then zap_refuse "the worker is running: stop it (it would send what the scan queues)"; fi # MUT-worker
  # shellcheck disable=SC2016  # expands in the container
  envs=$(zap_local_compose exec -T api sh -c 'printf "%s\n" "$NODE_ENV" "$APP_ENV"' 2> /dev/null < /dev/null) || zap_refuse "cannot read the api's environment"
  [ -n "${envs%%$'\n'*}" ] || zap_refuse "the api does not say its environment" # MUT-noenv
  if grep -Eqix 'production|staging' <<< "$envs"; then zap_refuse "the api runs as production or staging"; fi # MUT-apienv
}

zap_placeholder() { # value -> 0 when it is unset or a placeholder
  local v; v=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  case "$v" in
    '' | *'['* | *'fixer]'* | *example* | *invalid* | *localhost* | *changeme* | 10.x.y.*) return 0 ;;
  esac
  return 1
}
zap_address() { # value -> 0 when it is an address a scan may be pinned to
  zap_placeholder "$1" && return 1
  case "$1" in 192.0.2.* | 198.51.100.* | 203.0.113.* | 0.0.0.0 | 127.* | ::1 | ::) return 1 ;; esac
  return 0
}
zap_name() { [[ "$1" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]]; }
zap_port() { [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$1" -le 65535 ]; }
zap_only() { # name address: the name resolves to that address and to nothing else
  local out addr n=0
  out=$(getent ahosts "$1" 2> /dev/null) || return 1
  while read -r addr _; do
    [ -n "$addr" ] || continue
    n=$((n + 1))
    [ "$addr" = "$2" ] || return 1
  done <<< "$out"
  [ "$n" -gt 0 ]
}
zap_origin() { if [ "$2" = 443 ]; then echo "https://$1"; else echo "https://$1:$2"; fi; }
zap_dial() { case "$1" in *:*) echo "[$1]:$2" ;; *) echo "$1:$2" ;; esac; }

zap_targets() {
  case "${1:-}" in
    local)
      zap_local_checks
      SITE_ORIGIN=https://localhost:18443; DRIVER_ORIGIN=https://driver.localhost:18443; BACKOFFICE_ORIGIN=https://localhost:18444
      SITE_DIAL=caddy:443; DRIVER_DIAL=caddy:443; BACKOFFICE_DIAL=caddy:8443
      EGRESS_NET=gofast_default; STAGING=0
      ;;
    staging) zap_staging ;;
    *) zap_refuse "the target is 'staging' or 'local', nothing else" ;;
  esac
}

zap_staging() {
  local why site host driver bo bo_name bo_port vpn port
  why=$(staging_only_guard "${STAGING_DOMAIN:-}" 2>&1) || zap_refuse "${why#staging-only: refused: }" # MUT-guard
  site=$(printf '%s' "$STAGING_DOMAIN" | tr '[:upper:]' '[:lower:]'); site=${site%.}
  host=$STAGING_HOST
  zap_placeholder "$site" && zap_refuse "STAGING_DOMAIN is a placeholder" # MUT-siteph
  zap_address "$host" || zap_refuse "STAGING_HOST is a placeholder or not a usable address" # MUT-hostaddr
  port=${HTTPS_PORT-443}
  zap_port "$port" || zap_refuse "HTTPS_PORT must be a port number" # MUT-port

  driver=$(printf '%s' "${DRIVER_DOMAIN:-}" | tr '[:upper:]' '[:lower:]'); driver=${driver%.}
  zap_placeholder "$driver" && zap_refuse "DRIVER_DOMAIN is not set or is a placeholder" # MUT-driverph
  zap_name "$driver" || zap_refuse "DRIVER_DOMAIN is not a plain host name" # MUT-drivername
  [ "$driver" != "$site" ] || zap_refuse "DRIVER_DOMAIN is the site's name" # MUT-driversite
  ! production_name "$driver" || zap_refuse "a .tn name outside staging.<name>.tn is production, refused" # MUT-drivertn
  zap_only "$driver" "$host" || zap_refuse "DRIVER_DOMAIN does not resolve to STAGING_HOST only" # MUT-driverres

  bo=$(printf '%s' "${BACKOFFICE_DOMAIN:-}" | tr '[:upper:]' '[:lower:]')
  zap_placeholder "$bo" && zap_refuse "BACKOFFICE_DOMAIN is not set or is a placeholder" # MUT-boph
  [[ "$bo" == *:* ]] || zap_refuse "BACKOFFICE_DOMAIN must be name:port"
  bo_name=${bo%:*}; bo_port=${bo##*:}; bo_name=${bo_name%.}
  if ! zap_name "$bo_name" || ! zap_port "$bo_port"; then zap_refuse "BACKOFFICE_DOMAIN must be name:port"; fi # MUT-boname
  ! production_name "$bo_name" || zap_refuse "a .tn name outside staging.<name>.tn is production, refused" # MUT-botn
  [ "$bo_name" != "$site" ] && [ "$bo_name" != "$driver" ] || zap_refuse "BACKOFFICE_DOMAIN must differ from the site and the driver app" # MUT-bodiff
  vpn=${VPN_ADDRESS:-}
  [[ "$vpn" =~ ^10(\.(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){3}$ ]] || zap_refuse "VPN_ADDRESS is not set or is not a 10.x.y.z address" # MUT-vpn10
  zap_only "$bo_name" "$vpn" || zap_refuse "BACKOFFICE_DOMAIN does not resolve to VPN_ADDRESS only" # MUT-bores

  SITE_ORIGIN=$(zap_origin "$site" "$port"); DRIVER_ORIGIN=$(zap_origin "$driver" "$port"); BACKOFFICE_ORIGIN=$(zap_origin "$bo_name" "$bo_port")
  SITE_DIAL=$(zap_dial "$host" "$port"); DRIVER_DIAL=$SITE_DIAL; BACKOFFICE_DIAL=$(zap_dial "$vpn" "$bo_port") # the pinned addresses, never names
  EGRESS_NET=bridge; STAGING=1
}
