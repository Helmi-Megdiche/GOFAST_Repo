#!/usr/bin/env bash
# GOFAST staging deploy: the ONE command the `deploy` SSH user may run (#14 PR 4).
# Installed by setup.sh at /opt/gofast/deploy.sh (root:root 755) and forced in authorized_keys:
#   restrict,command="/opt/gofast/deploy.sh"
# The client's request arrives in SSH_ORIGINAL_COMMAND. Only two forms are accepted, and anything else is
# refused BEFORE any action (RV-22):
#   `deploy <40-hex commit> <api sha256:64hex> <web sha256:64hex> <caddy sha256:64hex> <backoffice sha256:64hex> <driver sha256:64hex>`
#   and `rollback`
# Images are pulled and run by DIGEST only (image@sha256:...): a tag can be moved, a digest cannot, so what CI
# built and tested is exactly what runs. The commit, and the five digests, are kept in state/current and
# state/previous, one line each, so a rollback also runs by digest.
# FE-09: with the four MATOMO_ database settings in staging.env, Matomo (compose.analytics.yaml) is started after the health check, by a
# second call. Matomo failing to start never blocks or rolls back a deploy. A part of the settings, or a bad MATOMO_PORT, is refused before
# anything runs. Without them Matomo is left alone.
# WC8: with GRAFANA_ADMIN_PASSWORD in staging.env, compose.monitoring.yaml joins the main `up` (log driver and metrics port of the apps), and
# its seven services are started after the health check, by a later call. Them failing to start never blocks or rolls back a deploy. The five
# ALERT_ e-mail settings are all or none. A bad setting is refused before anything runs. Without the password the monitoring is left alone.
# RV-25: CI runs finish in any order, so an older commit is refused when a newer one is already running.
# After the pulls, all five images (api, web, caddy with the WAF, backoffice, driver) must carry the revision label of that commit, else refused before `compose up`.
#
# Exit codes: 0 done and healthy; 1 refused, failed with nothing changed, or failed and rolled back;
#             2 failed and the rollback failed too (look at the server).
# Rollback is CODE ONLY: migrations are forward only (expand, then contract in a later release).
#
# Never `set -x` here: the pull token and the health-check password pass through this script.
# `GOFAST_ROOT` exists for the tests; sshd does not carry client environment variables into a forced command.
set -uo pipefail
umask 077

ROOT="${GOFAST_ROOT:-/opt/gofast}"
SEC="$ROOT/secrets"
ST="$ROOT/state"
REPO="$ROOT/repo"

say() { printf '%s\n' "$*"; }
refuse() { say "refused: $*"; exit 1; }
die() { say "error: $*"; exit 1; }

# --- 1. The command. Nothing else runs until this passes.
cmd="${SSH_ORIGINAL_COMMAND-}"
action=""; sha=""; api=""; web=""; caddy=""; backoffice=""; driver=""
re_deploy='^deploy ([0-9a-f]{40}) (sha256:[0-9a-f]{64}) (sha256:[0-9a-f]{64}) (sha256:[0-9a-f]{64}) (sha256:[0-9a-f]{64}) (sha256:[0-9a-f]{64})$' # MUT-digest
if [ "$cmd" = rollback ]; then action=rollback
elif [[ "$cmd" =~ $re_deploy ]]; then action=deploy; sha=${BASH_REMATCH[1]}; api=${BASH_REMATCH[2]}; web=${BASH_REMATCH[3]}; caddy=${BASH_REMATCH[4]}; backoffice=${BASH_REMATCH[5]}; driver=${BASH_REMATCH[6]} # MUT-validate
fi
[ -n "$action" ] || refuse "only 'deploy <40-hex sha> <api sha256:digest> <web sha256:digest> <caddy sha256:digest> <backoffice sha256:digest> <driver sha256:digest>' and 'rollback' are allowed"

# --- 2. Configuration, read as data (never sourced). Checked before the first docker call.
GHCR_OWNER=""; GHCR_USER=""; REPO_URL=""; IMAGE_PREFIX=""
[ -r "$ROOT/deploy.env" ] || die "missing $ROOT/deploy.env"
while IFS='=' read -r k v; do
  case "$k" in GHCR_OWNER) GHCR_OWNER=$v ;; GHCR_USER) GHCR_USER=$v ;; REPO_URL) REPO_URL=$v ;; IMAGE_PREFIX) IMAGE_PREFIX=$v ;; *) ;; esac
done < "$ROOT/deploy.env"
[[ "$GHCR_OWNER" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "GHCR_OWNER in deploy.env must be a plain lowercase name" # MUT-owner
[[ "$GHCR_USER" =~ ^[A-Za-z0-9][A-Za-z0-9-]*$ ]] || die "GHCR_USER in deploy.env is missing or not a plain login"
[[ "$REPO_URL" =~ ^https://[A-Za-z0-9./_-]+$ ]] || die "REPO_URL in deploy.env must be a plain https URL"
[[ "$IMAGE_PREFIX" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || die "IMAGE_PREFIX in deploy.env must be the one of the repository variable IMAGE_PREFIX: lowercase words joined by hyphens" # MUT-imageprefix
[ "$IMAGE_PREFIX" != gofast ] || die "the gofast-* images are public: IMAGE_PREFIX must name the private ones (infra/servers/README.md)" # MUT-publicimages

DOMAIN=""; DRIVER=""; BO_DOMAIN=""; BASIC_USER=""; PORT=443; BO_PORT=18444
VPN_ADDR=""; VPN_SUBNET=""; STAFF=""; STAFF_SET=""; BO_HOST=""; DRIVER_APP=""; DRIVER_APP_SET=""; CLIENT_PASS=""; APP_MODE=""
# FE-09: one flag per Matomo setting, set when it has a value. The values are never kept: nothing here can print them.
port_ok() { [[ "$1" =~ ^[0-9]{2,5}$ ]] && [ "$((10#$1))" -ge 10 ] && [ "$((10#$1))" -le 65535 ]; } # compose refuses the whole file otherwise # MUT-portrange
given() { case "$1" in "" | '""' | "''") ;; *) echo 1 ;; esac; } # compose reads "" and '' as empty # MUT-matomoquotes
M_ROOT=""; M_USER=""; M_PASS=""; M_DB=""; M_PORT=18081; MATOMO=""
# WC8: flags too, except the SMTP host and the watchdog address, kept to check their form and never printed.
G_PASS=""; G_PORT=13001; LOGS_PORT=15140; A_TO=""; A_FROM=""; A_HOST=""; A_USER=""; A_PASS=""; A_URL=""; MONITORING=""
kept() { [ -z "$(given "$1")" ] || printf '%s\n' "$1"; }
[ -r "$SEC/staging.env" ] || die "missing $SEC/staging.env"
# compose also takes `export KEY=`, ` KEY=`, `KEY =` and `KEY: `. This script would not see such a line, and what it checks would not be what runs.
odd=$(grep -Ev '^[A-Z_]+=' "$SEC/staging.env" | grep -Eom 1 '^[[:space:]]*(export[[:space:]]+)?(STAGING_DOMAIN|DRIVER_DOMAIN|STAGING_USER|HTTPS_PORT|BACKOFFICE_DOMAIN|BACKOFFICE_PORT|VPN_ADDRESS|VPN_SUBNET|STAFF_ACCESS|STAGING_DRIVER_APP|STAGING_CLIENT_PASS|APP_ENV|MATOMO_DB_ROOT_PASSWORD|MATOMO_DATABASE_USERNAME|MATOMO_DATABASE_PASSWORD|MATOMO_DATABASE_DBNAME|MATOMO_DATABASE_HOST|MATOMO_PORT|GRAFANA_ADMIN_PASSWORD|GRAFANA_PORT|LOGS_PORT|ALERT_EMAIL_TO|ALERT_EMAIL_FROM|ALERT_SMTP_HOST|ALERT_SMTP_USER|ALERT_SMTP_PASSWORD|ALERT_WATCHDOG_URL)[[:space:]]*[=:]') # MUT-oddnames
[ -z "$odd" ] || die "write this line of staging.env as KEY=value, with nothing before it: $odd" # MUT-oddline
# compose replaces $NAME in a value that is not in single quotes: a password would be cut, and the part after the $ printed in the public deploy log.
# This reads every form compose takes (see above), for any name.
name_re='^[[:space:]]*(export[[:space:]]+)?([A-Za-z0-9_.-]+)[[:space:]]*[=:]'
dollar=$(grep -Em 1 "${name_re}[[:space:]]*([^'[:space:]].*)?[\$]" "$SEC/staging.env" | sed -E "s/$name_re.*/\2/")
[ -z "$dollar" ] || die "staging.env: write single quotes around the value of $dollar, it holds a dollar sign" # MUT-dollar
while IFS='=' read -r k v || [ -n "$k" ]; do # also a last line without a newline: compose reads it too
  case "$k" in STAGING_DOMAIN) DOMAIN=$v ;; DRIVER_DOMAIN) DRIVER=$v ;; STAGING_USER) BASIC_USER=$v ;; HTTPS_PORT) PORT=$v ;; BACKOFFICE_DOMAIN) BO_DOMAIN=$v ;; BACKOFFICE_PORT) BO_PORT=$v ;;
    VPN_ADDRESS) VPN_ADDR=$v ;; VPN_SUBNET) VPN_SUBNET=$v ;; STAFF_ACCESS) STAFF=$v; STAFF_SET=1 ;; STAGING_DRIVER_APP) DRIVER_APP=$v; DRIVER_APP_SET=1 ;; STAGING_CLIENT_PASS) CLIENT_PASS=$v ;; APP_ENV) APP_MODE=$v ;;
    MATOMO_DB_ROOT_PASSWORD) M_ROOT=$(given "$v") ;; MATOMO_DATABASE_USERNAME) M_USER=$(given "$v") ;; MATOMO_DATABASE_PASSWORD) M_PASS=$(given "$v") ;;
    MATOMO_DATABASE_DBNAME) M_DB=$(given "$v") ;; MATOMO_PORT) M_PORT=$v ;;
    GRAFANA_ADMIN_PASSWORD) G_PASS=$(given "$v") ;; GRAFANA_PORT) G_PORT=$v ;; LOGS_PORT) LOGS_PORT=$v ;;
    ALERT_EMAIL_TO) A_TO=$(given "$v") ;; ALERT_EMAIL_FROM) A_FROM=$(given "$v") ;; ALERT_SMTP_HOST) A_HOST=$(kept "$v") ;;
    ALERT_SMTP_USER) A_USER=$(given "$v") ;; ALERT_SMTP_PASSWORD) A_PASS=$(given "$v") ;; ALERT_WATCHDOG_URL) A_URL=$(kept "$v") ;; *) ;; esac
done < "$SEC/staging.env"
[[ "$DOMAIN" =~ ^[a-z0-9][a-z0-9.-]*$ ]] || die "STAGING_DOMAIN in staging.env is missing or invalid"
[[ "$DRIVER" =~ ^[a-z0-9][a-z0-9.-]*$ ]] || die "DRIVER_DOMAIN in staging.env is missing or invalid" # MUT-driverdomain
[ "$DRIVER" != "$DOMAIN" ] || die "DRIVER_DOMAIN in staging.env must differ from STAGING_DOMAIN" # MUT-samedomain
[[ "$BASIC_USER" =~ ^[A-Za-z0-9_.-]+$ ]] || die "STAGING_USER in staging.env is missing or invalid"
port_ok "$PORT" || die "HTTPS_PORT in staging.env is invalid"
port_ok "$BO_PORT" || die "BACKOFFICE_PORT in staging.env is invalid" # MUT-boport
# compose turns a missing APP_ENV into development, which lets the fake senders and every staff door through: it must be written.
[ "$APP_MODE" = development ] || [ "$APP_MODE" = production ] || die "APP_ENV in staging.env must be development or production" # MUT-appenv
[ -z "$STAFF_SET" ] || [ "$STAFF" = any ] || [ "$STAFF" = backoffice ] || die "STAFF_ACCESS in staging.env must be any or backoffice" # MUT-staffaccess
[ -z "$DRIVER_APP_SET" ] || [ "$DRIVER_APP" = closed ] || [ "$DRIVER_APP" = open ] || die "STAGING_DRIVER_APP in staging.env must be closed or open" # MUT-driverapp
# APP-01: a secret, and this log is public: the message never holds the value. No quotes: the value is read as it is written.
[ -z "$CLIENT_PASS" ] || [[ "$CLIENT_PASS" =~ ^[0-9a-f]{64}$ ]] || die "STAGING_CLIENT_PASS in staging.env must be empty or 64 lowercase hex characters (openssl rand -hex 32), with no quotes and nothing after them" # MUT-clientpass
# Without BACKOFFICE_DOMAIN the API refuses every staff sign-in (origin) and no invitation leaves. Without the VPN the SSH tunnel is the
# only way in, so it is localhost. With the VPN (ZC3, both settings) it is the name that resolves to VPN_ADDRESS.
if [ -z "$VPN_ADDR" ] && [ -z "$VPN_SUBNET" ]; then
  [ "$BO_DOMAIN" = "localhost:$BO_PORT" ] || die "BACKOFFICE_DOMAIN in staging.env must be localhost:$BO_PORT without the VPN" # MUT-bodomain
else
  [ -n "$VPN_ADDR" ] && [ -n "$VPN_SUBNET" ] || die "VPN_ADDRESS and VPN_SUBNET in staging.env go together: both or neither" # MUT-vpnpair
  o='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])' # 0-255, no leading zero
  re_vpn="^10\.$o\.$o\.1\$"
  [[ "$VPN_ADDR" =~ $re_vpn ]] || die "VPN_ADDRESS in staging.env must be 10.x.y.1" # MUT-vpnaddr
  [ "$VPN_SUBNET" = "${VPN_ADDR%.1}.0/24" ] || die "VPN_SUBNET in staging.env must be the /24 of VPN_ADDRESS" # MUT-vpnsubnet
  BO_HOST=${BO_DOMAIN%":$BO_PORT"}
  [ "$BO_DOMAIN" = "$BO_HOST:$BO_PORT" ] || die "BACKOFFICE_DOMAIN in staging.env must be <name>:$BO_PORT" # MUT-vpnsuffix
  re_host='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])?$' # dotted, lowercase, so never `localhost` or a bare address
  [[ "$BO_HOST" =~ $re_host ]] || die "BACKOFFICE_DOMAIN in staging.env needs a dotted lowercase host name with the VPN" # MUT-vpnhost
  [ "$BO_HOST" != "$DOMAIN" ] && [ "$BO_HOST" != "$DRIVER" ] || die "BACKOFFICE_DOMAIN in staging.env must be a name of its own" # MUT-vpnsame
  # 80 and 443 are the public sites, 8443 and 8444 are Caddy's other back-office listeners.
  case "$((10#$BO_PORT))" in 80 | 443 | 8443 | 8444 | "$((10#$PORT))") die "BACKOFFICE_PORT in staging.env is taken (80, 443, 8443, 8444 or HTTPS_PORT)" ;; esac # MUT-vpnport
  # Without it Docker cannot publish on VPN_ADDRESS while WireGuard is down, and the whole site would stay down.
  [ "$(cat "${GOFAST_PROC:-/proc}/sys/net/ipv4/ip_nonlocal_bind" 2> /dev/null)" = 1 ] || die "net.ipv4.ip_nonlocal_bind is not 1: run vpn.sh setup first" # MUT-nonlocal
fi
# FE-09: all four or none. Matomo's admin port is published on 127.0.0.1 only, where it must not meet the ports above.
if [ -n "$M_ROOT$M_USER$M_PASS$M_DB" ]; then
  missing=""
  [ -n "$M_ROOT" ] || missing+=" MATOMO_DB_ROOT_PASSWORD"
  [ -n "$M_USER" ] || missing+=" MATOMO_DATABASE_USERNAME"
  [ -n "$M_PASS" ] || missing+=" MATOMO_DATABASE_PASSWORD"
  [ -n "$M_DB" ] || missing+=" MATOMO_DATABASE_DBNAME"
  [ -z "$missing" ] || die "the Matomo settings of staging.env go together, all four or none. Missing:$missing" # MUT-matomopartial
  port_ok "$M_PORT" || die "MATOMO_PORT in staging.env is invalid" # MUT-matomoport
  case "$((10#$M_PORT))" in 80 | 443 | "$((10#$PORT))" | "$((10#$BO_PORT))") die "MATOMO_PORT in staging.env is taken (80, 443, HTTPS_PORT or BACKOFFICE_PORT)" ;; esac # MUT-matomotaken
  MATOMO=1
fi
# WC8: the password turns the monitoring on. Grafana is published on 127.0.0.1 only; LOGS_PORT is UDP, so it meets no port here.
if [ -z "$G_PASS" ]; then
  [ -z "$A_TO$A_FROM$A_HOST$A_USER$A_PASS$A_URL" ] || die "the ALERT_* settings of staging.env need GRAFANA_ADMIN_PASSWORD" # MUT-monalone
else
  if [ -n "$A_TO$A_FROM$A_HOST$A_USER$A_PASS" ]; then
    missing=""
    [ -n "$A_TO" ] || missing+=" ALERT_EMAIL_TO"
    [ -n "$A_FROM" ] || missing+=" ALERT_EMAIL_FROM"
    [ -n "$A_HOST" ] || missing+=" ALERT_SMTP_HOST"
    [ -n "$A_USER" ] || missing+=" ALERT_SMTP_USER"
    [ -n "$A_PASS" ] || missing+=" ALERT_SMTP_PASSWORD"
    [ -z "$missing" ] || die "the ALERT_* e-mail settings of staging.env go together, all five or none. Missing:$missing" # MUT-monpartial
  fi
  port_ok "$G_PORT" || die "GRAFANA_PORT in staging.env is invalid" # MUT-monport
  port_ok "$LOGS_PORT" || die "LOGS_PORT in staging.env is invalid" # MUT-monlogsport
  case "$((10#$G_PORT))" in 80 | 443 | "$((10#$PORT))" | "$((10#$BO_PORT))") die "GRAFANA_PORT in staging.env is taken (80, 443, HTTPS_PORT or BACKOFFICE_PORT)" ;; esac # MUT-montaken
  [ -z "$MATOMO" ] || [ "$((10#$G_PORT))" != "$((10#$M_PORT))" ] || die "GRAFANA_PORT in staging.env is taken by MATOMO_PORT" # MUT-monmatomoport
  [ -z "$A_HOST" ] || { [[ "$A_HOST" =~ ^[a-z0-9.-]+:[0-9]+$ ]] && port_ok "${A_HOST##*:}"; } || die "ALERT_SMTP_HOST in staging.env must be host:port" # MUT-monsmtp
  [ -z "$A_URL" ] || [[ "$A_URL" =~ ^https://[A-Za-z0-9./_-]+$ ]] || die "ALERT_WATCHDOG_URL in staging.env must be a plain https URL" # MUT-monwatchdog
  MONITORING=1
fi
[ -r "$SEC/ghcr-token" ] || die "missing the GHCR pull token file"
[ -r "$SEC/staging-basic-password" ] || die "missing the staging basic-auth password file"

# --- 3. One deploy at a time. A second one is refused, never interleaved.
mkdir -p "$ST" || die "cannot create $ST"
exec 9> "$ST/lock" || die "cannot open the lock"
flock -n 9 || refuse "another deploy is already running" # MUT-nolock

# A release record is one line: "<sha> <api> <web> <caddy> <backoffice> <driver>", the last five digests. A damaged record stops everything.
re_rec='^([0-9a-f]{40}) (sha256:[0-9a-f]{64}) (sha256:[0-9a-f]{64}) (sha256:[0-9a-f]{64}) (sha256:[0-9a-f]{64}) (sha256:[0-9a-f]{64})$'
split_rec() { # record -> R_SHA R_API R_WEB R_CADDY R_BACKOFFICE R_DRIVER (all empty for an empty record)
  R_SHA=""; R_API=""; R_WEB=""; R_CADDY=""; R_BACKOFFICE=""; R_DRIVER=""
  [ -n "$1" ] || return 0
  [[ "$1" =~ $re_rec ]] || return 1 # MUT-staterec
  R_SHA=${BASH_REMATCH[1]}; R_API=${BASH_REMATCH[2]}; R_WEB=${BASH_REMATCH[3]}; R_CADDY=${BASH_REMATCH[4]}
  R_BACKOFFICE=${BASH_REMATCH[5]}; R_DRIVER=${BASH_REMATCH[6]}
}
cur_rec=$(head -n 1 "$ST/current" 2>/dev/null || true)
prev_rec=$(head -n 1 "$ST/previous" 2>/dev/null || true)
split_rec "$cur_rec" || die "state/current is not a release record (sha and five digests)"
cur=$R_SHA; cur_api=$R_API; cur_web=$R_WEB; cur_caddy=$R_CADDY; cur_backoffice=$R_BACKOFFICE; cur_driver=$R_DRIVER
split_rec "$prev_rec" || die "state/previous is not a release record (sha and five digests)"
if [ "$action" = rollback ]; then
  [ -n "$R_SHA" ] || refuse "no previous release to roll back to" # MUT-noprevious
  sha=$R_SHA; api=$R_API; web=$R_WEB; caddy=$R_CADDY; backoffice=$R_BACKOFFICE; driver=$R_DRIVER
fi

# --- 4. The code. The compose files come from this checkout, so the sha must be a commit of main:
# a commit that only exists in a fork can be fetched by hash, and must never be deployed.
[ -d "$REPO/.git" ] || git clone --quiet "$REPO_URL" "$REPO" || die "cannot clone the repository"
git -C "$REPO" fetch --quiet origin main || die "cannot fetch main"
git -C "$REPO" merge-base --is-ancestor "$sha" origin/main || refuse "$sha is not a commit of main" # MUT-ancestor
# RV-25: never let an older commit replace a newer one (CI runs finish in any order). The same sha is fine.
# `rollback` is the deliberate way back, so it skips this.
if [ "$action" = deploy ] && [ -n "$cur" ] && [ "$cur" != "$sha" ]; then
  git -C "$REPO" merge-base --is-ancestor "$cur" "$sha" || refuse "${sha:0:12} is older than current ${cur:0:12}, use rollback" # MUT-older
fi

# --- 5. Registry login with the READ-ONLY pull token, on stdin (never in an argument), in a throwaway config
# directory that is deleted on exit, so the token is not left on disk.
DOCKER_CONFIG=$(mktemp -d) || die "cannot create a temporary directory"
export DOCKER_CONFIG
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
docker login ghcr.io -u "$GHCR_USER" --password-stdin < "$SEC/ghcr-token" > /dev/null || die "registry login failed" # MUT-tokenargv

# Pull the five images, then put that commit's compose files in place. Fails here change nothing.
img() { printf 'ghcr.io/%s/%s-%s@%s' "$GHCR_OWNER" "$IMAGE_PREFIX" "$1" "$2"; } # name digest: the only image form ever pulled or run # MUT-pulltag
# The commit a pulled image says it was built from (CI sets this label on all five images). A digest and a commit
# arrive as separate words, so a valid commit of main could be paired with another real image of the same owner;
# the label ties each digest to the commit. It is not proof against a forged build (that needs signing, L2).
rev_of() { docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2> /dev/null; }
# The address the website image was built for (deploy.yml sets this label only when the real API is on and the address is real, #438).
# No label: the website would show mock data or give a false address. The address itself is not compared with this server's: one image
# serves staging and production and carries the public address of the site (web.Dockerfile). A production deploy must compare it.
site_of() { docker image inspect --format '{{index .Config.Labels "tn.gofast.site-url"}}' "$1" 2> /dev/null; }
prepare() { # sha api-digest web-digest caddy-digest backoffice-digest driver-digest
  docker pull "$(img api "$2")" > /dev/null || return 1
  docker pull "$(img web "$3")" > /dev/null || return 1
  docker pull "$(img caddy "$4")" > /dev/null || return 1
  docker pull "$(img backoffice "$5")" > /dev/null || return 1
  docker pull "$(img driver "$6")" > /dev/null || return 1
  [ "$(rev_of "$(img api "$2")")" = "$1" ] || { say "refused: the api image is not built from ${1:0:12}"; return 1; } # MUT-labelapi
  [ "$(rev_of "$(img web "$3")")" = "$1" ] || { say "refused: the web image is not built from ${1:0:12}"; return 1; } # MUT-labelweb
  [ "$(rev_of "$(img caddy "$4")")" = "$1" ] || { say "refused: the caddy image is not built from ${1:0:12}"; return 1; } # MUT-labelcaddy
  [ "$(rev_of "$(img backoffice "$5")")" = "$1" ] || { say "refused: the backoffice image is not built from ${1:0:12}"; return 1; } # MUT-labelbackoffice
  [ "$(rev_of "$(img driver "$6")")" = "$1" ] || { say "refused: the driver image is not built from ${1:0:12}"; return 1; } # MUT-labeldriver
  [[ "$(site_of "$(img web "$3")")" =~ ^https://[a-z0-9.-]+$ ]] || { say "refused: the web image was built without its settings (repository variables SITE_URL and API_DOMAINS)"; return 1; } # MUT-siteurl
  git -C "$REPO" checkout --quiet --detach "$1" || return 1
  # The umask above makes the checkout readable by this user only, and the containers that mount its files (Caddyfile, monitoring/) run as
  # others, without the right to go round it. The code is no secret: the secrets are in $SEC. After every checkout, so an old one is repaired.
  chmod -R go+rX "$REPO/infra" || say "warning: some files of the checkout cannot be made readable: a container may not start" # MUT-readable
}

# The pages through Caddy, past the staging basic-auth wall. The password goes to curl on stdin as a config
# line, so it is in no argument list. TLS is checked normally; --resolve points the real name at this host.
probe() { # host path -> http code
  local pw; pw=$(head -n 1 "$SEC/staging-basic-password"); pw=${pw//\\/\\\\}; pw=${pw//\"/\\\"}
  printf 'user = "%s:%s"\n' "$BASIC_USER" "$pw" |
    curl -K - -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$1:$PORT:127.0.0.1" "https://$1:$PORT$2"
}
# The back office answers on this machine only, without the staging wall: no password is ever sent there. -k because its
# certificate is Caddy's own, allowed only because the address is this machine's loopback.
probe_bo() { curl -k -s -o /dev/null -w '%{http_code}' --max-time 10 "https://localhost:$BO_PORT/fr"; } # MUT-boprobe
# ZC3: the back office on the VPN address, with the same certificate and no password. A warning only: a VPN that is down never blocks or
# rolls back a deploy (the tunnel's probe is the gate).
probe_vpn() { curl -k -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$BO_HOST:$BO_PORT:$VPN_ADDR" "https://$BO_HOST:$BO_PORT/fr"; }
healthy() {
  local i
  for ((i = 1; i <= ${HEALTH_TRIES:-12}; i++)); do
    if [ "$(probe "$DOMAIN" /v1/health)" = 200 ] && [ "$(probe "$DOMAIN" /fr)" = 200 ] &&
      [ "$(probe "$DRIVER" /)" = 200 ] && [ "$(probe "$DRIVER" /v1/health)" = 200 ] && # MUT-driverprobe
      [ "$(probe_bo)" = 200 ]; then return 0; fi
    sleep "${HEALTH_SLEEP:-5}"
  done
  return 1
}

# One `up` of the stack, with what switch() left in ENVS (the images and the override) and FILES.
ENVS=(); FILES=(); LIMIT=()
compose_up() { # the last arguments of `up`
  env "${ENVS[@]}" "${LIMIT[@]}" docker compose --project-directory "$REPO/infra/compose" \
    "${FILES[@]}" \
    --env-file "$SEC/staging.env" up -d --wait "$@" > /dev/null
}

# FE-09: audience measurement, once the stack is healthy and the release is recorded, and never a gate: a warning, and the deploy stands.
# Only `matomo` is named (compose starts its database with it). A release from before the file (a rollback) has none.
matomo_up() {
  [ -n "$MATOMO" ] || return 0 # MUT-matomooff
  if [ -f "$REPO/infra/compose/compose.analytics.yaml" ]; then # MUT-matomofile
    FILES+=(-f "$REPO/infra/compose/compose.analytics.yaml")
    LIMIT=(timeout -k 10 600) # --wait-timeout does not cover the first download of its images # MUT-matomolimit
    compose_up --wait-timeout 300 --no-build matomo || say "warning: Matomo did not start: the deploy goes on without it (look at its logs on the server)" # MUT-matomowarn
  else
    say "warning: this release has no compose.analytics.yaml: Matomo is not started"
  fi
}

# WC8: the monitoring, after matomo_up and never a gate either. The services are named, which starts them although they are behind a
# profile; the files already in FILES (the analytics one too) start nothing else. --force-recreate: their images are pinned, so a changed
# config file alone would not recreate them.
monitoring_up() {
  [ -n "$MONITORING" ] || return 0 # MUT-monoff
  if [ -f "$REPO/infra/compose/compose.monitoring.yaml" ]; then # MUT-monnofile
    [ -n "$A_TO" ] || say "warning: alerts are shown in Grafana only (no ALERT_* e-mail settings in staging.env)" # MUT-monmail
    LIMIT=(timeout -k 10 600) # as for Matomo: the first download of its images # MUT-monlimit
    compose_up --wait-timeout 300 --no-build --force-recreate prometheus alertmanager grafana loki fluent-bit node-exporter blackbox || say "warning: the monitoring did not start: the deploy goes on without it (look at its logs on the server)" # MUT-monwarn
  else
    say "warning: this release has no compose.monitoring.yaml: the monitoring is not started, and stops at its next restart"
  fi
}

# Start the stack on that sha (the migrate service runs first and the others wait for it), then check it.
switch() { # api-digest web-digest caddy-digest backoffice-digest driver-digest
  local over=()
  FILES=(-f "$REPO/infra/compose/compose.yaml" -f "$REPO/infra/compose/compose.staging.yaml")
  # A release from before ZC3 (a rollback) has no VPN file: it starts without the VPN's port. Its API knows one back-office origin
  # only, so it must be the tunnel's, or nobody could sign in.
  if [ -n "$VPN_ADDR" ]; then
    if [ -f "$REPO/infra/compose/compose.vpn.yaml" ]; then FILES+=(-f "$REPO/infra/compose/compose.vpn.yaml") # MUT-vpnfile
    else
      say "warning: this release has no compose.vpn.yaml: the back office is on the SSH tunnel only"
      over=("BACKOFFICE_DOMAIN=localhost:$BO_PORT") # MUT-oldorigin
    fi
  fi
  # WC8: in the main `up` for what it sets on the app containers. monitoring_up warns when the release has no such file.
  if [ -n "$MONITORING" ] && [ -f "$REPO/infra/compose/compose.monitoring.yaml" ]; then FILES+=(-f "$REPO/infra/compose/compose.monitoring.yaml"); fi # MUT-monfile
  ENVS=(API_IMAGE="$(img api "$1")" WEB_IMAGE="$(img web "$2")" CADDY_IMAGE="$(img caddy "$3")"
    BACKOFFICE_IMAGE="$(img backoffice "$4")" DRIVER_IMAGE="$(img driver "$5")" "${over[@]}")
  compose_up --no-build || return 1
  healthy || return 1
  [ -z "$VPN_ADDR" ] || [ "$(probe_vpn)" = 200 ] || say "warning: the back office does not answer on the VPN address" # MUT-vpnwarn
  return 0
}

say "deploying ${sha:0:12}"
prepare "$sha" "$api" "$web" "$caddy" "$backoffice" "$driver" || die "could not pull or check out ${sha:0:12}; nothing changed"

if ! switch "$api" "$web" "$caddy" "$backoffice" "$driver"; then
  if [ -n "$cur" ] && [ "$cur" != "$sha" ]; then # MUT-norollback
    say "health check failed: rolling back to ${cur:0:12}"
    if prepare "$cur" "$cur_api" "$cur_web" "$cur_caddy" "$cur_backoffice" "$cur_driver" &&
      switch "$cur_api" "$cur_web" "$cur_caddy" "$cur_backoffice" "$cur_driver"; then
      say "rolled back to ${cur:0:12} (code only; migrations are not undone)"
      matomo_up
      monitoring_up
      exit 1
    fi
    say "rollback to ${cur:0:12} failed too: the server needs a look"
    exit 2
  fi
  say "health check failed and there is nothing to roll back to (first deploy)"
  exit 1
fi

# Healthy: the old release becomes `previous` (unless it is the same sha again).
if [ -n "$cur" ] && [ "$cur" != "$sha" ]; then printf '%s\n' "$cur_rec" > "$ST/previous"; fi
printf '%s %s %s %s %s %s\n' "$sha" "$api" "$web" "$caddy" "$backoffice" "$driver" > "$ST/current" # MUT-nostate # MUT-matomoafter # MUT-monafter
say "deployed ${sha:0:12}"
matomo_up
monitoring_up
exit 0
