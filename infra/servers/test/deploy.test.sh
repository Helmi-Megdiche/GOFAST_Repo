#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies are meant to expand in the child shell
# Tests for infra/servers/deploy.sh (#14 PR 4). Shell only: fake docker, curl and git on PATH record every call.
# Run: bash infra/servers/test/deploy.test.sh        (needs bash and flock; works on ubuntu and the CI runner)
# RV-12: the suite is also run against broken copies of deploy.sh ("twins"); each broken copy MUST make it fail.
# Fake values only: no real host, domain, key or token appears here.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="${DEPLOY_SH:-$HERE/../deploy.sh}"
A=$(printf 'a%.0s' $(seq 40)); B=$(printf 'b%.0s' $(seq 40)); C=$(printf 'c%.0s' $(seq 40))
# One digest per image and commit (fake, one repeated hex digit): api, web, caddy, backoffice, driver.
AD="sha256:$(printf '1%.0s' $(seq 64))"; AW="sha256:$(printf '2%.0s' $(seq 64))"
BD="sha256:$(printf '3%.0s' $(seq 64))"; BW="sha256:$(printf '4%.0s' $(seq 64))"
CD="sha256:$(printf '5%.0s' $(seq 64))"; CW="sha256:$(printf '6%.0s' $(seq 64))"
# The caddy (WAF) image digests, one per commit too. A state record is "<sha> <api> <web> <caddy> <backoffice> <driver>".
AC="sha256:$(printf '7%.0s' $(seq 64))"; BC="sha256:$(printf '8%.0s' $(seq 64))"; CC="sha256:$(printf '9%.0s' $(seq 64))"
AB="sha256:$(printf 'a%.0s' $(seq 64))"; BB="sha256:$(printf 'b%.0s' $(seq 64))"; CB="sha256:$(printf 'c%.0s' $(seq 64))"
AV="sha256:$(printf 'd%.0s' $(seq 64))"; BV="sha256:$(printf 'e%.0s' $(seq 64))"; CV="sha256:$(printf 'f%.0s' $(seq 64))"
# The five digests of each commit, as the command and a state record carry them.
DA="$AD $AW $AC $AB $AV"; DB="$BD $BW $BC $BB $BV"; DC="$CD $CW $CC $CB $CV"
RA="$A $DA"; RB="$B $DB"
TOKEN="FAKE-PULL-TOKEN-VALUE"; PW="fake-basic-password"; DOMAIN="staging.example.invalid"; DRIVER="driver.example.invalid"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1

check() { # name, then a command that must succeed
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); [ "$VERBOSE" = 1 ] && echo "  ok   $name"
  else fail=$((fail+1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"; fi
  return 0
}

staging_env() { # extra lines of staging.env, replacing the file (no argument: no driver host; a later line wins)
  printf '%s\n' "STAGING_DOMAIN=$DOMAIN" STAGING_USER=gofast HTTPS_PORT=18443 BACKOFFICE_DOMAIN=localhost:18444 APP_ENV=development "$@" > "$ROOT/secrets/staging.env"
}

new_env() { # fresh server root, fake bin, empty call log
  T=$(mktemp -d "$TMP/t.XXXX"); ROOT="$T/root"; BIN="$T/bin"; CALLS="$T/calls"; : > "$CALLS"
  mkdir -p "$ROOT/secrets" "$ROOT/state" "$ROOT/repo/.git" "$BIN"
  printf 'GHCR_OWNER=owner-x\nGHCR_USER=user-x\nREPO_URL=https://example.invalid/repo.git\nIMAGE_PREFIX=private-x\n' > "$ROOT/deploy.env"
  # ZC3: the checkout's VPN file (the fake git writes none), and the kernel setting vpn.sh makes.
  mkdir -p "$ROOT/repo/infra/compose" "$T/proc/sys/net/ipv4"; : > "$ROOT/repo/infra/compose/compose.vpn.yaml"
  : > "$ROOT/repo/infra/compose/compose.analytics.yaml" # FE-09: the Matomo file of the checkout
  : > "$ROOT/repo/infra/compose/compose.monitoring.yaml" # WC8: the monitoring file of the checkout
  echo 1 > "$T/proc/sys/net/ipv4/ip_nonlocal_bind"
  printf '%s\n' "$TOKEN" > "$ROOT/secrets/ghcr-token"
  printf '%s\n' "$PW" > "$ROOT/secrets/staging-basic-password"
  staging_env "DRIVER_DOMAIN=$DRIVER"
  cat > "$BIN/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
case "$1" in
  login) cat > /dev/null ;;
  pull) if [ -n "${FAKE_PULL_FAIL:-}" ] && [[ "$*" == *"$FAKE_PULL_FAIL"* ]]; then exit 1; fi ;;
  # FAKE_MATOMO_FAIL: the `up` of the matomo service fails. FAKE_MONITORING_FAIL: the `up` of the monitoring services (blackbox last) fails.
  compose) if [[ " $* " == *" up "* ]]; then [ -z "${FAKE_MATOMO_FAIL:-}" ] || [ "${!#}" != matomo ] || failed=1; [ "${!#}" != matomo ] || cp "$GOFAST_ROOT/state/current" "$FAKE_LAST_UP.recorded" 2> /dev/null; [ -z "${FAKE_MONITORING_FAIL:-}" ] || [ "${!#}" != blackbox ] || failed=1; [ "${!#}" != blackbox ] || cp "$GOFAST_ROOT/state/current" "$FAKE_LAST_UP.monitored" 2> /dev/null; up="API_IMAGE=$API_IMAGE WEB_IMAGE=$WEB_IMAGE CADDY_IMAGE=$CADDY_IMAGE BACKOFFICE_IMAGE=$BACKOFFICE_IMAGE DRIVER_IMAGE=$DRIVER_IMAGE"; echo "up $up" >> "$CALLS"; echo "${BACKOFFICE_DOMAIN:-}" > "$FAKE_LAST_UP.bo"; echo "$up" > "$FAKE_LAST_UP"; [ -z "${failed:-}" ] || exit 1; fi ;;
  # The revision label of an image: the commit its digest was built from (FAKE_REVMAP: "<digest> <sha>" lines).
  # FAKE_MISLABEL="<digest>=<value>" overrides it; an empty value is an image with no label at all.
  # FAKE_SITE: the address label of the web image ("none" = no label).
  image) ref="${!#}"; dg="${ref#*@}"
    if [[ "$*" == *tn.gofast.site-url* ]]; then [ "${FAKE_SITE:-}" = none ] && echo || printf '%s\n' "${FAKE_SITE:-https://www.example.invalid}"
    elif [ -n "${FAKE_MISLABEL:-}" ] && [ "${FAKE_MISLABEL%%=*}" = "$dg" ]; then printf '%s\n' "${FAKE_MISLABEL#*=}"
    else awk -v d="$dg" '$1 == d { print $2 }' "$FAKE_REVMAP"; fi ;;
esac
exit 0
EOF
  # Each probe's URL and whatever came on stdin go to $FAKE_SENT. FAKE_HEALTH_FAIL=<digest>: 503 while that image is up,
  # for every URL, or only for the one URL in FAKE_FAIL_URL.
  cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
in=$(cat)
echo "${!#} $in" >> "$FAKE_SENT"
echo "curl $*" >> "$CALLS"
last=$(cat "$FAKE_LAST_UP" 2>/dev/null || true)
if [ -n "${FAKE_HEALTH_FAIL:-}" ] && [[ "$last" == *"$FAKE_HEALTH_FAIL"* ]] && { [ -z "${FAKE_FAIL_URL:-}" ] || [ "${!#}" = "$FAKE_FAIL_URL" ]; }; then printf 503; else printf 200; fi
EOF
  # FAKE_NOT_ANCESTOR="<x>,<y>": `git merge-base --is-ancestor <x> <y>` says no, every other ancestor question says yes.
  cat > "$BIN/git" <<'EOF'
#!/usr/bin/env bash
echo "git $*" >> "$CALLS"
case " $* " in
  *" merge-base "*) if [ -n "${FAKE_NOT_ANCESTOR:-}" ] && [[ "$*" == *"--is-ancestor ${FAKE_NOT_ANCESTOR//,/ }" ]]; then exit 1; fi ;;
  *" clone "*) mkdir -p "${!#}/.git" ;;
esac
exit 0
EOF
  # `timeout <options> <seconds> <command>`: logged, then the command runs.
  printf '%s\n' '#!/usr/bin/env bash' 'echo "timeout $*" >> "$CALLS"' 'shift 3; exec "$@"' > "$BIN/timeout"
  chmod +x "$BIN"/*
  printf '%s\n' "$AD $A" "$AW $A" "$BD $B" "$BW $B" "$CD $C" "$CW $C" "$AC $A" "$BC $B" "$CC $C" "$AB $A" "$BB $B" "$CB $C" "$AV $A" "$BV $B" "$CV $C" > "$T/revmap"
}

run_deploy() { # script, command ("UNSET" leaves SSH_ORIGINAL_COMMAND unset); sets OUT and RC; extra env via EXTRA
  local script="$1" cmd="$2"
  local -a envv=(PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" CALLS="$CALLS" FAKE_LAST_UP="$T/lastup" FAKE_SENT="$T/sent" FAKE_REVMAP="$T/revmap" GOFAST_PROC="$T/proc" HEALTH_TRIES=2 HEALTH_SLEEP=0)
  [ "$cmd" = UNSET ] || envv+=("SSH_ORIGINAL_COMMAND=$cmd")
  # shellcheck disable=SC2086
  OUT=$(env -i "${envv[@]}" ${EXTRA:-} bash "$script" 2>&1); RC=$?
}

state() { cat "$ROOT/state/$1" 2>/dev/null || true; }
set_state() { printf '%s\n' "$2" > "$ROOT/state/$1"; }
has_call() { grep -qF -- "$1" "$CALLS"; }
no_secret_leak() { ! grep -qF -e "$TOKEN" -e "$PW" "$CALLS" && ! printf '%s' "$OUT" | grep -qF -e "$TOKEN" -e "$PW" -e "$DOMAIN" -e "$DRIVER"; }
last_up_is() { # five digests: the last compose up ran exactly these
  [ "$(grep '^up ' "$CALLS" | tail -1)" = "up API_IMAGE=$(img api "$1") WEB_IMAGE=$(img web "$2") CADDY_IMAGE=$(img caddy "$3") BACKOFFICE_IMAGE=$(img backoffice "$4") DRIVER_IMAGE=$(img driver "$5")" ]
}
img() { printf 'ghcr.io/owner-x/private-x-%s@%s' "$1" "$2"; } # name digest: the only form that may be pulled or run

suite() { # script
  local s="$1" bad c i holder
  # 1. Refused before any action: one loop over every bad command (RV-12). Zero calls of any kind.
  bad=("" "deploy" "deploy " "deploy abc" "deploy ${A:0:39}" "deploy ${A}a" "deploy ${A^^}" "deploy $A;id" "deploy $A extra"
       "deploy  $A" " deploy $A" "deploy $A"$'\n' "deploy $A"$'\nid' "deploy"$'\t'"$A" "rollback now" "rollback;id" "rollback "
       "ls" "docker ps" "deploy $A && id" 'deploy $(id)' "deploy ../$A" "bash" "scp -t /tmp"
       # the commit alone, or with fewer than five digests, or with more, is no command (2 to 7 words after "deploy")
       "deploy $A $AD" "deploy $A $AD $AW" "deploy $A $AD $AW $AC" "deploy $A $AD $AW $AC $AB" "deploy $A $DA extra" "deploy $A $DA $AV" "deploy $A $DA "$'\n'
       "deploy $A $AD;id $AW $AC $AB $AV" "deploy $A $AD  $AW $AC $AB $AV" "deploy $A $AD $AW  $AC $AB $AV" "deploy $A $AD $AW $AC  $AB $AV" "deploy $A $AD $AW $AC $AB  $AV")
  # A digest must be sha256: and exactly 64 lowercase hex characters, for each of the five images alike.
  local -a good=("$AD" "$AW" "$AC" "$AB" "$AV") words
  local p d hex v
  for p in 0 1 2 3 4; do
    d=${good[$p]}; hex=${d#sha256:}
    for v in latest tag:v1 "${d}0" "${d%?}" "sha256:${hex%??}AB" "sha256:${hex%?}G" "sha1:$hex" "@$d" "$d@$BD"; do
      words=("${good[@]}"); words[p]=$v; bad+=("deploy $A ${words[*]}")
    done
  done
  i=0
  for c in "${bad[@]}"; do
    i=$((i+1)); new_env; set_state current "$RB"; set_state previous "$RA"
    run_deploy "$s" "$c"
    check "refuse #$i: $(printf '%q' "$c")" bash -c '[ "$1" = 1 ] && [ ! -s "$2" ] && [[ "$3" == *refused* ]]' _ "$RC" "$CALLS" "$OUT"
    check "refuse #$i leaves state alone" bash -c '[ "$(cat "$1/current")" = "$2" ] && [ "$(cat "$1/previous")" = "$3" ]' _ "$ROOT/state" "$RB" "$RA"
  done
  new_env; run_deploy "$s" UNSET
  check "no SSH_ORIGINAL_COMMAND (an interactive login) is refused, no call" bash -c '[ "$1" = 1 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"

  # 2. Good deploy, first ever.
  new_env; run_deploy "$s" "deploy $A $DA"
  check "first deploy: exit 0" test "$RC" = 0
  check "first deploy: current holds the sha and the five digests" test "$(state current)" = "$RA"
  check "first deploy: no previous yet" test -z "$(state previous)"
  check "first deploy: pulls the api image by digest" has_call "docker pull $(img api "$AD")"
  check "first deploy: pulls the web image by digest" has_call "docker pull $(img web "$AW")"
  check "first deploy: nothing is pulled by tag" bash -c '! grep "^docker pull" "$1" | grep -q "private-x-[a-z]*:"' _ "$CALLS"
  check "first deploy: pulls the caddy image by digest" has_call "docker pull $(img caddy "$AC")"
  check "first deploy: pulls the backoffice image by digest" has_call "docker pull $(img backoffice "$AB")"
  check "first deploy: pulls the driver image by digest" has_call "docker pull $(img driver "$AV")"
  check "first deploy: compose up runs the five digests, not tags" last_up_is "$AD" "$AW" "$AC" "$AB" "$AV"
  check "first deploy: staging override, --wait, no build" bash -c 'grep -q "compose.staging.yaml" "$1" && grep -q -- "--wait" "$1" && grep -q -- "--no-build" "$1"' _ "$CALLS"
  check "first deploy: the site is probed on /v1/health and /fr, through this machine, with the password" bash -c 'for u in /v1/health /fr; do grep -qF -- "--resolve $2:18443:127.0.0.1 https://$2:18443$u" "$1" && grep -qxF "https://$2:18443$u user = \"gofast:$3\"" "$4" || exit 1; done' _ "$CALLS" "$DOMAIN" "$PW" "$T/sent"
  check "first deploy: the driver host is probed on / and /v1/health, the same way" bash -c 'for u in / /v1/health; do grep -qF -- "--resolve $2:18443:127.0.0.1 https://$2:18443$u" "$1" && grep -qxF "https://$2:18443$u user = \"gofast:$3\"" "$4" || exit 1; done' _ "$CALLS" "$DRIVER" "$PW" "$T/sent"
  check "first deploy: the back office is probed at https://localhost:18444/fr" grep -q "^curl .* https://localhost:18444/fr$" "$CALLS"
  check "first deploy: no password or login option is sent to the back office" bash -c 'grep -q "^https://localhost" "$1" && ! grep "^https://localhost" "$1" | grep -qF -e "$2" -e "user =" && ! grep "https://localhost" "$3" | grep -qE -- " (-K|-u|--user|-H|--config) "' _ "$T/sent" "$PW" "$CALLS"
  check "first deploy: -k is used for the back office alone" bash -c 'grep "^curl " "$1" | grep "https://localhost" | grep -q -- " -k " && ! grep "^curl " "$1" | grep -v "https://localhost" | grep -qE -- " (-k|--insecure) "' _ "$CALLS"
  check "first deploy: login is on stdin (no -p, no token in a call)" bash -c 'grep -q "docker login ghcr.io -u user-x --password-stdin" "$1"' _ "$CALLS"
  check "first deploy: neither token, password nor domain in any call or output" no_secret_leak
  check "first deploy: code is checked out after the pull" bash -c 'p=$(grep -n "docker pull" "$1" | head -1 | cut -d: -f1); c=$(grep -n "checkout" "$1" | head -1 | cut -d: -f1); [ "$p" -lt "$c" ]' _ "$CALLS"

  # 3. Second deploy moves current to previous; the same sha again keeps previous.
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $DB"
  check "second deploy: current B, previous A, digests kept with them" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && [ "$4" = "$5" ]' _ "$RC" "$(state current)" "$RB" "$(state previous)" "$RA"
  run_deploy "$s" "deploy $B $DB"
  check "same sha again: previous is not overwritten" bash -c '[ "$1" = "$2" ] && [ "$3" = "$4" ]' _ "$(state current)" "$RB" "$(state previous)" "$RA"

  # 4. Failed health check: roll back to what was running, by its digests, exit non-zero.
  new_env; set_state current "$RB"; set_state previous "$RA"
  EXTRA="FAKE_HEALTH_FAIL=$CD" run_deploy "$s" "deploy $C $DC"
  check "failed health: exit non-zero" test "$RC" != 0
  check "failed health: tried the new digests first" has_call "up API_IMAGE=$(img api "$CD") WEB_IMAGE=$(img web "$CW") CADDY_IMAGE=$(img caddy "$CC") BACKOFFICE_IMAGE=$(img backoffice "$CB") DRIVER_IMAGE=$(img driver "$CV")"
  check "failed health: then brought back the running digests" last_up_is "$BD" "$BW" "$BC" "$BB" "$BV"
  check "failed health: pulled the running release by digest again" has_call "docker pull $(img api "$BD")"
  check "failed health: state unchanged (current B, previous A)" bash -c '[ "$1" = "$2" ] && [ "$3" = "$4" ]' _ "$(state current)" "$RB" "$(state previous)" "$RA"
  check "failed health: says it rolled back" bash -c '[[ "$1" == *"rolled back"* ]]' _ "$OUT"
  # The caddy switch is part of the health check: only the new caddy fails, all five images go back to what ran.
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_HEALTH_FAIL=$CC" run_deploy "$s" "deploy $C $DC"
  check "health fails after the caddy switch: exit non-zero, the new caddy was up first" bash -c '[ "$1" != 0 ] && grep "^up " "$2" | head -1 | grep -q "private-x-caddy@$3 "' _ "$RC" "$CALLS" "$CC"
  check "health fails after the caddy switch: the running release is the last up" last_up_is "$BD" "$BW" "$BC" "$BB" "$BV"
  check "health fails after the caddy switch: the running caddy is pulled again by digest, state unchanged" bash -c 'grep -q "docker pull .*private-x-caddy@$2" "$1" && [ "$(cat "$3/current")" = "$4" ] && [ "$(cat "$3/previous")" = "$5" ]' _ "$CALLS" "$BC" "$ROOT/state" "$RB" "$RA"
  # One probe alone failing (the driver host, or the back office) brings all five back.
  local u
  for u in "https://$DRIVER:18443/" "https://$DRIVER:18443/v1/health" "https://localhost:18444/fr"; do
    new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_HEALTH_FAIL=$CD FAKE_FAIL_URL=$u" run_deploy "$s" "deploy $C $DC"
    check "only $u fails: exit 1, rolled back, state unchanged" bash -c '[ "$1" = 1 ] && [[ "$2" == *"rolled back"* ]] && [ "$(cat "$3/current")" = "$4" ] && [ "$(cat "$3/previous")" = "$5" ]' _ "$RC" "$OUT" "$ROOT/state" "$RB" "$RA"
    check "only $u fails: all five images go back" last_up_is "$BD" "$BW" "$BC" "$BB" "$BV"
  done
  new_env; EXTRA="FAKE_HEALTH_FAIL=$AD" run_deploy "$s" "deploy $A $DA"
  check "first deploy failing: exit non-zero, nothing to roll back to, no state written" bash -c '[ "$1" != 0 ] && [[ "$2" == *"nothing to roll back"* ]] && [ ! -e "$3/current" ]' _ "$RC" "$OUT" "$ROOT/state"

  # 5. rollback command: runs the digests stored with `previous`.
  new_env; set_state current "$RB"; run_deploy "$s" rollback
  check "rollback without previous: refused, exit 1, zero calls" bash -c '[ "$1" = 1 ] && [ ! -s "$2" ] && [[ "$3" == *refused* ]]' _ "$RC" "$CALLS" "$OUT"
  new_env; run_deploy "$s" rollback
  check "rollback with no state at all: refused, zero calls" bash -c '[ "$1" = 1 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"
  new_env; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "rollback: exit 0, current A, previous B" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && [ "$4" = "$5" ]' _ "$RC" "$(state current)" "$RA" "$(state previous)" "$RB"
  check "rollback: compose up with the previous digests, all five" last_up_is "$AD" "$AW" "$AC" "$AB" "$AV"
  check "rollback: no image of the current release is touched" bash -c 'for d in "${@:2}"; do ! grep -qF "$d" "$1" || exit 1; done' _ "$CALLS" "$BD" "$BW" "$BC" "$BB" "$BV"
  check "rollback: pulls the previous digests, not tags" bash -c 'grep -q "docker pull .*private-x-api@$2" "$1" && ! grep "^docker pull" "$1" | grep -q "private-x-[a-z]*:"' _ "$CALLS" "$AD"
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_NOT_ANCESTOR=$B,$A" run_deploy "$s" rollback
  check "rollback to an older commit is allowed (that is what it is for)" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ]' _ "$RC" "$(state current)" "$RA"

  # 6. A sha that is not on main is refused before any docker call (a fork commit can be fetched by hash).
  new_env; set_state current "$RA"; EXTRA="FAKE_NOT_ANCESTOR=$B,origin/main" run_deploy "$s" "deploy $B $DB"
  check "sha not on main: refused, no docker call, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"

  # 6b. RV-25: CI finishes in any order, so an older commit must never replace a newer one that already runs.
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_NOT_ANCESTOR=$B,$A" run_deploy "$s" "deploy $A $DA"
  check "older than current: exit 1, zero docker calls, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^docker" "$2" && [ "$(cat "$3/current")" = "$4" ] && [ "$(cat "$3/previous")" = "$5" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RB" "$RA"
  check "older than current: the message says to use rollback" bash -c '[[ "$1" == *"older than current"* && "$1" == *"use rollback"* ]]' _ "$OUT"
  new_env; set_state current "$RB"; EXTRA="FAKE_NOT_ANCESTOR=$B,$B" run_deploy "$s" "deploy $B $DB"
  check "the same sha again is never 'older'" test "$RC" = 0
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $DB"
  check "a descendant of current deploys" test "$RC" = 0
  new_env; run_deploy "$s" "deploy $A $DA"
  check "with no current the ancestor question is not asked" bash -c '! grep "merge-base" "$1" | grep -qv "origin/main"' _ "$CALLS"

  # 7. Pull failure changes nothing.
  new_env; set_state current "$RA"; EXTRA="FAKE_PULL_FAIL=$BD" run_deploy "$s" "deploy $B $DB"
  check "pull failure: exit non-zero, no compose up, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"

  # 7b. Each digest must belong to the commit: the image's revision label must equal the sha, for BOTH images.
  # Refused after the pulls and before compose up, nothing changed (a valid main commit paired with another real image).
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $DB"
  check "labels match: all five images are inspected with the revision label, then it deploys" bash -c '[ "$1" = 0 ] && [ "$(grep -c "^docker image inspect --format {{index .Config.Labels \"org.opencontainers.image.revision\"}} ghcr.io/owner-x/private-x-" "$2")" = 5 ]' _ "$RC" "$CALLS"
  new_env; set_state current "$RA"; set_state previous "$RA"; run_deploy "$s" "deploy $B $AD $BW $BC $BB $BV"
  check "api digest built from another commit: refused, no compose up, no checkout, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && ! grep -q "checkout" "$2" && [ "$(cat "$3/current")" = "$4" ] && [ "$(cat "$3/previous")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  check "api digest built from another commit: says which image" bash -c '[[ "$1" == *"api image"*"not built from"* ]]' _ "$OUT"
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $BD $AW $BC $BB $BV"
  check "web digest built from another commit: refused, no compose up, no checkout, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && ! grep -q "checkout" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  check "web digest built from another commit: says which image" bash -c '[[ "$1" == *"web image"*"not built from"* ]]' _ "$OUT"
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $BD $BW $AC $BB $BV"
  check "caddy digest built from another commit: refused, no compose up, no checkout, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && ! grep -q "checkout" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  check "caddy digest built from another commit: says which image" bash -c '[[ "$1" == *"caddy image"*"not built from"* ]]' _ "$OUT"
  local img_name digests
  for v in "backoffice $BD $BW $BC $AB $BV" "driver $BD $BW $BC $BB $AV"; do
    img_name=${v%% *}; digests=${v#* }
    new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $digests"
    check "$img_name digest built from another commit: refused, no compose up, no checkout, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && ! grep -q "checkout" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
    check "$img_name digest built from another commit: says which image" bash -c '[[ "$1" == *"$2 image"*"not built from"* ]]' _ "$OUT" "$img_name"
  done
  for v in "$BB" "$BV"; do
    new_env; set_state current "$RA"; EXTRA="FAKE_MISLABEL=$v=" run_deploy "$s" "deploy $B $DB"
    check "image ${v:7:4} with no revision label is refused, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
    new_env; set_state current "$RA"; EXTRA="FAKE_PULL_FAIL=$v" run_deploy "$s" "deploy $B $DB"
    check "image ${v:7:4} pull failure: exit non-zero, no compose up, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  done
  for v in "$AB" "$AV"; do
    new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_MISLABEL=$v=$B" run_deploy "$s" rollback
    check "rollback checks the label of image ${v:7:4} too: refused, no compose up, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RB"
  done
  new_env; set_state current "$RA"; EXTRA="FAKE_MISLABEL=$BC=" run_deploy "$s" "deploy $B $DB"
  check "a caddy image with no revision label is refused, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_MISLABEL=$AC=$B" run_deploy "$s" rollback
  check "rollback checks the caddy label too: refused, no compose up, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RB"
  new_env; set_state current "$RA"; EXTRA="FAKE_PULL_FAIL=$BC" run_deploy "$s" "deploy $B $DB"
  check "caddy pull failure: exit non-zero, no compose up, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  new_env; set_state current "$RA"; EXTRA="FAKE_MISLABEL=$BD=" run_deploy "$s" "deploy $B $DB"
  check "an image with no revision label is refused, no compose up, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_MISLABEL=$AD=$B" run_deploy "$s" rollback
  check "rollback checks the labels too: a previous record whose api image is another commit is refused" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RB"

  # 7c. The website image must carry the address deploy.yml labels it with when its settings are good (#438): no label = mock data or no address.
  for c in none '<no-value>' http://www.example.invalid https://; do
    new_env; set_state current "$RA"; EXTRA="FAKE_SITE=$c" run_deploy "$s" "deploy $B $DB"
    check "a web image with the address '$c' is refused, no compose up, no checkout, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && ! grep -q "checkout" "$2" && [ "$(cat "$3/current")" = "$4" ] && [[ "$5" == *"built without its settings"* ]]' _ "$RC" "$CALLS" "$ROOT/state" "$RA" "$OUT"
    check "the refusal for '$c' prints no domain" no_secret_leak
  done
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_SITE=none" run_deploy "$s" rollback
  check "rollback checks the address label too: refused, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RB"

  # 8. Not configured: refuse before docker.
  new_env; printf 'GHCR_USER=user-x\n' > "$ROOT/deploy.env"; run_deploy "$s" "deploy $A $DA"
  check "deploy.env without GHCR_OWNER: exit non-zero, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2"' _ "$RC" "$CALLS"
  new_env; printf 'GHCR_OWNER=Bad/Owner\nGHCR_USER=user-x\nREPO_URL=https://example.invalid/r.git\nIMAGE_PREFIX=private-x\n' > "$ROOT/deploy.env"; run_deploy "$s" "deploy $A $DA"
  check "an owner that is not a plain lowercase name is refused, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2"' _ "$RC" "$CALLS"
  for c in '' 'IMAGE_PREFIX=\n' 'IMAGE_PREFIX=gofast\n' 'IMAGE_PREFIX=Bad/Prefix\n' 'IMAGE_PREFIX=a--b\n'; do
    new_env; { printf "GHCR_OWNER=owner-x\nGHCR_USER=user-x\nREPO_URL=https://example.invalid/repo.git\n"; printf "%b" "$c"; } > "$ROOT/deploy.env"; run_deploy "$s" "deploy $A $DA"
    check "image prefix '${c%\\n}': exit non-zero, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2"' _ "$RC" "$CALLS"
  done
  new_env; set_state current "$A $AD $AW"; run_deploy "$s" "deploy $B $DB"
  check "a two-digest state record (the old format) is refused, zero docker calls, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$A $AD $AW"
  new_env; set_state current "$A $AD $AW $AC"; run_deploy "$s" "deploy $B $DB"
  check "a three-digest state record is refused, zero docker calls, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$A $AD $AW $AC"
  # The driver host: required, a host name, not the site's. The back-office port: digits, 18444 when absent.
  for v in "" "DRIVER_DOMAIN=" "DRIVER_DOMAIN=https://$DRIVER" "DRIVER_DOMAIN=Driver.example.invalid" "DRIVER_DOMAIN=$DRIVER/x" "DRIVER_DOMAIN=$DOMAIN"; do
    new_env; staging_env "$v"; run_deploy "$s" "deploy $A $DA"
    check "staging.env with '$v': refused, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [[ "$3" == *DRIVER_DOMAIN* ]]' _ "$RC" "$CALLS" "$OUT"
  done
  for v in abc 1 65536 "18444/x" ""; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "BACKOFFICE_PORT=$v"; run_deploy "$s" "deploy $A $DA"
    check "BACKOFFICE_PORT '$v': refused, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [[ "$3" == *BACKOFFICE_PORT* ]]' _ "$RC" "$CALLS" "$OUT"
  done
  for v in "" localhost localhost:19999 bo.staging.example; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "BACKOFFICE_DOMAIN=$v"; run_deploy "$s" "deploy $A $DA"
    check "BACKOFFICE_DOMAIN '$v': refused, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [[ "$3" == *BACKOFFICE_DOMAIN* ]]' _ "$RC" "$CALLS" "$OUT"
  done
  new_env; staging_env "DRIVER_DOMAIN=$DRIVER" BACKOFFICE_PORT=19999 BACKOFFICE_DOMAIN=localhost:19999; run_deploy "$s" "deploy $A $DA"
  check "BACKOFFICE_PORT is the port probed" bash -c '[ "$1" = 0 ] && grep -q "https://localhost:19999/fr$" "$2"' _ "$RC" "$CALLS"
  new_env; set_state current "$A"; run_deploy "$s" "deploy $B $DB"
  check "a state record without digests is refused, zero docker calls, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$A"

  # 9. Two deploys at once: the second is refused, nothing runs.
  # The holder says when it has the lock, and keeps it until killed: no guess about time, the twins run side by side.
  new_env; ( flock 9; : > "$T/held"; exec sleep 60 ) 9> "$ROOT/state/lock" & holder=$!
  for ((i = 0; i < 600; i++)); do [ -e "$T/held" ] && break; sleep 0.05; done
  run_deploy "$s" "deploy $A $DA"; kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
  check "a deploy already running: refused, zero calls" bash -c '[ "$1" != 0 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"

  # 10. First run clones the repo; later runs do not.
  new_env; rm -r "$ROOT/repo"; run_deploy "$s" "deploy $A $DA"
  check "no checkout yet: clones once" has_call "git clone"
  new_env; run_deploy "$s" "deploy $A $DA"
  check "checkout present: no clone" bash -c '! grep -q "git clone" "$1"' _ "$CALLS"
  # The containers run as other users: what git wrote under the script's umask must be readable by them, in an old checkout too.
  new_env; mkdir -p "$ROOT/repo/infra/compose/monitoring"; : > "$ROOT/repo/infra/compose/monitoring/a.yml"; chmod -R go= "$ROOT/repo/infra"; run_deploy "$s" "deploy $A $DA"
  check "the checkout's infra folder is readable by the containers, and written by its owner only" bash -c '[ "$1" = 0 ] && [ "$(stat -c %a "$2/infra/compose/monitoring" "$2/infra/compose/monitoring/a.yml" | tr "\n" " ")" = "755 644 " ]' _ "$RC" "$ROOT/repo"
}

# ZC3: the staging.env of a server with the VPN (fake name and addresses). A later line wins.
VPN_HOST=backoffice.example.invalid; VPN_URL="https://$VPN_HOST:18444/fr"
vpn_env() { staging_env "DRIVER_DOMAIN=$DRIVER" VPN_ADDRESS=10.20.30.1 VPN_SUBNET=10.20.30.0/24 "BACKOFFICE_DOMAIN=$VPN_HOST:18444" "$@"; }
# The compose files of the last `up`, in order.
up_files() { grep '^docker compose .* up -d' "$CALLS" | tail -1 | grep -o 'compose\.[a-z.]*yaml' | tr '\n' ' '; }
refused_env() { # label, the word the message must hold (the env is already written)
  run_deploy "$1" "deploy $A $DA"
  check "$2: refused, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [[ "$3" == *"$4"* ]]' _ "$RC" "$CALLS" "$OUT" "$3"
}

vpn_suite() { # script
  local s="$1" v
  new_env; run_deploy "$s" "deploy $A $DA"
  check "no VPN: two compose files, no VPN probe" bash -c '[ "$1" = "compose.yaml compose.staging.yaml " ] && ! grep -q -- "--resolve backoffice" "$2"' _ "$(up_files)" "$CALLS"
  new_env; staging_env "DRIVER_DOMAIN=$DRIVER" VPN_ADDRESS= VPN_SUBNET=; run_deploy "$s" "deploy $A $DA"
  check "both VPN settings empty: today's rule" bash -c '[ "$1" = 0 ] && [ "$2" = "compose.yaml compose.staging.yaml " ]' _ "$RC" "$(up_files)"

  new_env; vpn_env; run_deploy "$s" "deploy $A $DA"
  check "VPN: deploys, with compose.vpn.yaml after the staging file" bash -c '[ "$1" = 0 ] && [ "$2" = "compose.yaml compose.staging.yaml compose.vpn.yaml " ]' _ "$RC" "$(up_files)"
  check "VPN: the tunnel is still probed" grep -q "^curl .* https://localhost:18444/fr$" "$CALLS"
  check "VPN: the VPN address is probed once, by name, -k" bash -c '[ "$(grep -cF -- "--resolve $2:18444:10.20.30.1 $3" "$1")" = 1 ] && grep -F -- "$3" "$1" | grep -q -- " -k "' _ "$CALLS" "$VPN_HOST" "$VPN_URL"
  check "VPN: no password is sent there" bash -c '! grep -F "$2" "$1" | grep -qF -e "$3" -e "user ="' _ "$T/sent" "$VPN_URL" "$PW"
  check "VPN answering: no warning, no name in the output" bash -c '[[ "$1" != *warning* && "$1" != *"$2"* ]]' _ "$OUT" "$VPN_HOST"

  # The VPN is never a gate: the deploy stands, with a warning.
  new_env; vpn_env; set_state current "$RB"; EXTRA="FAKE_HEALTH_FAIL=$CD FAKE_FAIL_URL=$VPN_URL" run_deploy "$s" "deploy $C $DC"
  check "only the VPN address fails: exit 0, deployed, a warning, no rollback" bash -c '[ "$1" = 0 ] && [[ "$2" == *"warning: the back office does not answer on the VPN address"* && "$2" != *"rolling back"* ]] && [ "$(cat "$3")" = "$4 $5" ]' _ "$RC" "$OUT" "$ROOT/state/current" "$C" "$DC"
  new_env; vpn_env; set_state current "$RB"; EXTRA="FAKE_HEALTH_FAIL=$CD FAKE_FAIL_URL=https://localhost:18444/fr" run_deploy "$s" "deploy $C $DC"
  check "VPN set, the tunnel fails: rolled back, and the rollback has the VPN file too" bash -c '[ "$1" = 1 ] && [[ "$2" == *"rolled back"* ]] && [ "$3" = "compose.yaml compose.staging.yaml compose.vpn.yaml " ]' _ "$RC" "$OUT" "$(up_files)"
  new_env; vpn_env; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "VPN: the rollback command starts with the VPN file" bash -c '[ "$1" = 0 ] && [ "$2" = "compose.yaml compose.staging.yaml compose.vpn.yaml " ]' _ "$RC" "$(up_files)"
  new_env; vpn_env; rm "$ROOT/repo/infra/compose/compose.vpn.yaml"; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "a release from before the VPN file still starts, with a warning" bash -c '[ "$1" = 0 ] && [ "$2" = "compose.yaml compose.staging.yaml " ] && [[ "$3" == *"no compose.vpn.yaml"* ]]' _ "$RC" "$(up_files)" "$OUT"
  check "that release gets the tunnel's origin, so the tunnel signs in" test "$(cat "$T/lastup.bo")" = localhost:18444
  new_env; vpn_env; run_deploy "$s" "deploy $A $DA"
  check "VPN: the name of staging.env is not overridden" test -z "$(cat "$T/lastup.bo")"
  # A line compose reads and deploy.sh would not.
  for v in "export VPN_ADDRESS=0.0.0.0" " VPN_ADDRESS=0.0.0.0" "VPN_ADDRESS =0.0.0.0" "VPN_ADDRESS: 0.0.0.0" "export STAFF_ACCESS=any" "export APP_ENV=production" "export STAGING_DRIVER_APP=open" "export STAGING_CLIENT_PASS=" "export BACKOFFICE_DOMAIN=$VPN_HOST:443"; do
    new_env; vpn_env "$v"; refused_env "$s" "staging.env line '$v'" "as KEY=value"
  done

  # One of the two alone.
  for v in "VPN_ADDRESS=10.20.30.1" "VPN_SUBNET=10.20.30.0/24"; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "$v"; refused_env "$s" "only $v" "both or neither"
  done
  for v in 10.20.30.2 10.20.030.1 10.20.256.1 192.168.30.1 10.20.30.1/24 '10.X.Y.1'; do
    new_env; vpn_env "VPN_ADDRESS=$v" "VPN_SUBNET=${v%.*}.0/24"; refused_env "$s" "VPN_ADDRESS '$v'" "must be 10.x.y.1"
  done
  for v in 10.20.31.0/24 10.20.30.0/16 10.20.30.0 0.0.0.0/0; do
    new_env; vpn_env "VPN_SUBNET=$v"; refused_env "$s" "VPN_SUBNET '$v'" "VPN_SUBNET"
  done
  for v in localhost:18444 "$VPN_HOST" "$VPN_HOST:19999" backoffice:18444 10.20.30.1:18444 "Backoffice.example.invalid:18444" "https://$VPN_HOST:18444" "$DOMAIN:18444" "$DRIVER:18444"; do
    new_env; vpn_env "BACKOFFICE_DOMAIN=$v"; refused_env "$s" "with the VPN, BACKOFFICE_DOMAIN '$v'" "BACKOFFICE_DOMAIN"
  done
  # 18443 is HTTPS_PORT here.
  for v in 80 443 8443 8444 18443; do
    new_env; vpn_env "BACKOFFICE_PORT=$v" "BACKOFFICE_DOMAIN=$VPN_HOST:$v"; refused_env "$s" "with the VPN, BACKOFFICE_PORT $v" "BACKOFFICE_PORT"
  done
  for v in 0 ""; do
    new_env; vpn_env; echo "$v" > "$T/proc/sys/net/ipv4/ip_nonlocal_bind"; refused_env "$s" "ip_nonlocal_bind '$v'" "run vpn.sh setup first"
  done
  new_env; vpn_env; rm -r "$T/proc"; refused_env "$s" "no ip_nonlocal_bind file" "run vpn.sh setup first"

  for v in any backoffice; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "STAFF_ACCESS=$v"; run_deploy "$s" "deploy $A $DA"
    check "STAFF_ACCESS=$v: deploys" test "$RC" = 0
  done
  for v in "" Any vpn "backoffice "; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "STAFF_ACCESS=$v"; refused_env "$s" "STAFF_ACCESS '$v'" "STAFF_ACCESS"
  done
  new_env; printf 'STAFF_ACCESS=nobody' >> "$ROOT/secrets/staging.env"; refused_env "$s" "STAFF_ACCESS on a last line without a newline" "STAFF_ACCESS"

  for v in development production; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "APP_ENV=$v"; run_deploy "$s" "deploy $A $DA"
    check "APP_ENV=$v: deploys" test "$RC" = 0
  done
  for v in "" Production staging test "development " '"production"'; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "APP_ENV=$v"; refused_env "$s" "APP_ENV '$v'" "APP_ENV"
  done
  new_env; staging_env "DRIVER_DOMAIN=$DRIVER"; sed -i '/^APP_ENV=/d' "$ROOT/secrets/staging.env"
  refused_env "$s" "staging.env without APP_ENV" "APP_ENV"
  new_env; printf 'APP_ENV=prod' >> "$ROOT/secrets/staging.env"; refused_env "$s" "APP_ENV on a last line without a newline" "APP_ENV"

  for v in closed open; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "STAGING_DRIVER_APP=$v"; run_deploy "$s" "deploy $A $DA"
    check "STAGING_DRIVER_APP=$v: deploys" test "$RC" = 0
  done
  for v in "" Open yes "open "; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "STAGING_DRIVER_APP=$v"; refused_env "$s" "STAGING_DRIVER_APP '$v'" "STAGING_DRIVER_APP"
  done
  new_env; printf 'STAGING_DRIVER_APP=yes' >> "$ROOT/secrets/staging.env"; refused_env "$s" "STAGING_DRIVER_APP on a last line without a newline" "STAGING_DRIVER_APP"

  # WA9 (APP-01): the customer app's staging pass, fake and recognisable so that a leak shows. It is a secret: in no line of the output.
  local cp half; cp=$(printf 'c0de%.0s' $(seq 16)); half=${cp:0:32}
  for v in "" "$cp"; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "STAGING_CLIENT_PASS=$v"; run_deploy "$s" "deploy $A $DA"
    check "STAGING_CLIENT_PASS of ${#v} characters: deploys, the value not in the output" bash -c '[ "$1" = 0 ] && [[ "${2,,}" != *"$3"* ]]' _ "$RC" "$OUT" "$half"
  done
  local n=0
  for v in "${cp:1}" "${cp}0" "${cp^^}" "\"$cp\"" "'$cp'" '""' "$cp " " $cp" "$cp # note" "$cp"$'\r' open "${cp:1}g"; do
    n=$((n + 1))
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "STAGING_CLIENT_PASS=$v"; refused_env "$s" "bad STAGING_CLIENT_PASS, case $n" "STAGING_CLIENT_PASS"
    check "bad STAGING_CLIENT_PASS, case $n: the value is not in the output" bash -c '[[ "${1,,}" != *"$2"* ]]' _ "$OUT" "${half:1}"
  done
  new_env; printf 'STAGING_CLIENT_PASS=%s0' "$cp" >> "$ROOT/secrets/staging.env"; refused_env "$s" "STAGING_CLIENT_PASS on a last line without a newline" "STAGING_CLIENT_PASS"
  check "STAGING_CLIENT_PASS on a last line: the value is not in the output" bash -c '[[ "$1" != *"$2"* ]]' _ "$OUT" "$half"
  for v in "export STAGING_CLIENT_PASS=$cp" "STAGING_CLIENT_PASS: $cp"; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "$v"; refused_env "$s" "STAGING_CLIENT_PASS written another way" "as KEY=value"
    check "STAGING_CLIENT_PASS written another way: the value is not in the output" bash -c '[[ "$1" != *"$2"* ]]' _ "$OUT" "$half"
  done
}

# FE-09: the four settings that start Matomo (fake values, each one recognisable so that a leak shows).
MK=(MATOMO_DB_ROOT_PASSWORD MATOMO_DATABASE_USERNAME MATOMO_DATABASE_PASSWORD MATOMO_DATABASE_DBNAME)
MS=("MATOMO_DB_ROOT_PASSWORD=FAKE-MATOMO-ROOT" "MATOMO_DATABASE_USERNAME=FAKE-MATOMO-USER"
  "MATOMO_DATABASE_PASSWORD=FAKE-MATOMO-PASS" "MATOMO_DATABASE_DBNAME=FAKE-MATOMO-NAME")
matomo_env() { staging_env "DRIVER_DOMAIN=$DRIVER" "${MS[@]}" "$@"; } # extra lines; a later line wins
compose_calls() { grep '^docker compose ' "$CALLS"; }
# The call that starts the stack, as it was before FE-09, and the one that starts Matomo.
main_call() { printf 'docker compose --project-directory %s -f %s/compose.yaml -f %s/compose.staging.yaml --env-file %s up -d --wait --no-build' "$C_DIR" "$C_DIR" "$C_DIR" "$ROOT/secrets/staging.env"; }
matomo_call() { printf 'docker compose --project-directory %s -f %s/compose.yaml -f %s/compose.staging.yaml -f %s/compose.analytics.yaml --env-file %s up -d --wait --wait-timeout 300 --no-build matomo' "$C_DIR" "$C_DIR" "$C_DIR" "$C_DIR" "$ROOT/secrets/staging.env"; }
matomo_count() { grep -c '^docker compose .* matomo$' "$CALLS"; }
no_matomo_leak() { ! grep -qF FAKE-MATOMO "$CALLS" && [[ "$OUT" != *FAKE-MATOMO* ]] && no_secret_leak; }

analytics_suite() { # script
  local s="$1" v k i label key
  local -a lines
  # Off: exactly today's docker calls.
  for label in none empty emptied; do
    new_env; C_DIR="$ROOT/repo/infra/compose"
    case "$label" in
      none) ;;
      empty) staging_env "DRIVER_DOMAIN=$DRIVER" "${MK[@]/%/=}" ;;
      emptied) matomo_env "${MK[@]/%/=}" ;; # a later empty line wins, as for compose
    esac
    run_deploy "$s" "deploy $A $DA"
    check "Matomo $label: deployed, one compose call, the two files, no word about Matomo" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && ! grep -q -e matomo -e analytics "$4" && [[ "$5" != *[Mm]atomo* ]]' _ "$RC" "$(compose_calls)" "$(main_call)" "$CALLS" "$OUT"
  done
  new_env; staging_env "DRIVER_DOMAIN=$DRIVER" MATOMO_PORT=abc MATOMO_DATABASE_HOST=db.example.invalid; run_deploy "$s" "deploy $A $DA"
  check "Matomo off: MATOMO_PORT and MATOMO_DATABASE_HOST are not looked at" bash -c '[ "$1" = 0 ] && ! grep -q matomo "$2"' _ "$RC" "$CALLS"

  # On.
  new_env; C_DIR="$ROOT/repo/infra/compose"; matomo_env; run_deploy "$s" "deploy $A $DA"
  check "Matomo: deployed, no warning" bash -c '[ "$1" = 0 ] && [[ "$2" != *warning* ]]' _ "$RC" "$OUT"
  check "Matomo: the usual call first, unchanged, then matomo alone with the third file" test "$(compose_calls)" = "$(main_call)"$'\n'"$(matomo_call)"
  check "Matomo: both calls run the same images" bash -c '[ "$(grep -c "^up " "$1")" = 2 ] && [ "$(grep "^up " "$1" | sort -u | wc -l)" = 1 ]' _ "$CALLS"
  check "Matomo: started after the last health probe" bash -c '[ "$(grep -n "^curl " "$1" | tail -1 | cut -d: -f1)" -lt "$(grep -n "^docker .* matomo$" "$1" | cut -d: -f1)" ]' _ "$CALLS"
  check "Matomo: the release is recorded before it starts" test "$(cat "$T/lastup.recorded" 2> /dev/null)" = "$RA"
  check "Matomo: a slow download cannot hold the deploy: 10 minutes at most, the main call has no limit" bash -c '[ "$(grep "^timeout" "$1" | cut -d" " -f1-6)" = "timeout -k 10 600 docker compose" ] && grep "^timeout" "$1" | grep -q " matomo$"' _ "$CALLS"
  check "Matomo: no value of its settings and no password in a call or the output" no_matomo_leak
  new_env; matomo_env; printf 'MATOMO_PORT=18090' >> "$ROOT/secrets/staging.env"; run_deploy "$s" "deploy $A $DA"
  check "Matomo with a port of its own, on a last line without a newline: started" bash -c '[ "$1" = 0 ] && [ "$2" = 1 ]' _ "$RC" "$(matomo_count)"
  new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "${MS[@]:0:3}"; printf '%s' "${MS[3]}" >> "$ROOT/secrets/staging.env"; run_deploy "$s" "deploy $A $DA"
  check "the fourth setting on a last line without a newline counts" bash -c '[ "$1" = 0 ] && [ "$2" = 1 ]' _ "$RC" "$(matomo_count)"

  # Only some of the four: refused before docker, naming the missing keys.
  for i in 0 1 2 3; do
    for v in absent empty; do
      new_env; lines=("${MS[@]}")
      if [ "$v" = absent ]; then unset 'lines[i]'; else lines[i]="${MK[i]}="; fi
      staging_env "DRIVER_DOMAIN=$DRIVER" "${lines[@]}"; refused_env "$s" "${MK[i]} $v" "Missing: ${MK[i]}"
      check "${MK[i]} $v: the other keys are not named as missing, no value shown" bash -c 'r=${1#*Missing:}; [ "$r" = " $2" ]' _ "$OUT" "${MK[i]}"
      check "${MK[i]} $v: no value in the output" no_matomo_leak
    done
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "${MS[i]}"; refused_env "$s" "only ${MK[i]}" "all four or none"
    check "only ${MK[i]}: no value in the output" no_matomo_leak
  done
  # compose replaces $NAME in a value unless it is in single quotes, and prints the name: a part of a password in a public log
  # and the other ways compose takes a line, for a name this script does not read
  for v in 'MATOMO_DATABASE_PASSWORD=ab$FAKE-MATOMO-X' 'MATOMO_DATABASE_PASSWORD="ab$FAKE-MATOMO-X"' 'REDIS_PASSWORD=$FAKE-MATOMO-X' \
    'export REDIS_PASSWORD=ab$FAKE-MATOMO-X' ' REDIS_PASSWORD=ab$FAKE-MATOMO-X' 'REDIS_PASSWORD =ab$FAKE-MATOMO-X' 'REDIS_PASSWORD: ab$FAKE-MATOMO-X'; do
    key=REDIS_PASSWORD; [[ "$v" = MATOMO* ]] && key=MATOMO_DATABASE_PASSWORD
    new_env; matomo_env "$v"; refused_env "$s" "an unquoted dollar in '${v%%FAKE*}'" "single quotes around the value of $key,"
    check "that value is not shown" no_matomo_leak
  done
  new_env; matomo_env "STAGING_PASSWORD_HASH='\$2a\$14\$fake'" "MATOMO_DATABASE_PASSWORD='ab\$cd'" "REDIS_PASSWORD: 'ab\$cd'" '# a note: 5$'; run_deploy "$s" "deploy $A $DA"
  check "a dollar in single quotes is fine" bash -c '[ "$1" = 0 ] && [ "$2" = 1 ]' _ "$RC" "$(matomo_count)"
  for v in '""' "''"; do
    new_env; matomo_env "MATOMO_DB_ROOT_PASSWORD=$v"; refused_env "$s" "a root password written $v is empty for compose too" "Missing: MATOMO_DB_ROOT_PASSWORD"
  done
  new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "${MS[@]:0:2}"; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "half the settings: rollback is refused too, both missing keys named, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [[ "$3" == *"Missing: MATOMO_DATABASE_PASSWORD MATOMO_DATABASE_DBNAME" ]]' _ "$RC" "$CALLS" "$OUT"

  # The port.
  for v in "" 1 65536 123456 018443 18081x ' 18081' 127.0.0.1:18081; do
    new_env; matomo_env "MATOMO_PORT=$v"; refused_env "$s" "MATOMO_PORT '$v'" "MATOMO_PORT in staging.env is invalid"
  done
  # 18443 is HTTPS_PORT and 18444 BACKOFFICE_PORT here.
  for v in 80 443 18443 18444 0080 00443; do
    new_env; matomo_env "MATOMO_PORT=$v"; refused_env "$s" "MATOMO_PORT $v" "MATOMO_PORT in staging.env is taken"
    check "MATOMO_PORT $v: no value in the output" no_matomo_leak
  done
  new_env; matomo_env BACKOFFICE_PORT=18081 BACKOFFICE_DOMAIN=localhost:18081; refused_env "$s" "the default MATOMO_PORT taken by BACKOFFICE_PORT" "MATOMO_PORT in staging.env is taken"
  new_env; matomo_env HTTPS_PORT=18081; refused_env "$s" "the default MATOMO_PORT taken by HTTPS_PORT" "MATOMO_PORT in staging.env is taken"

  # Never a gate.
  new_env; matomo_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_MATOMO_FAIL=1" run_deploy "$s" "deploy $C $DC"
  check "Matomo does not start: exit 0, deployed, a warning, no rollback" bash -c '[ "$1" = 0 ] && [[ "$2" == *"warning: Matomo did not start: "* && "$2" == *"deployed cccccccccccc"* && "$2" != *"rolling back"* ]] && [ "$3" = 1 ]' _ "$RC" "$OUT" "$(matomo_count)"
  check "Matomo does not start: state/current and state/previous are written" bash -c '[ "$1" = "$2" ] && [ "$3" = "$4" ]' _ "$(state current)" "$C $DC" "$(state previous)" "$RB"
  check "Matomo does not start: no value in the output" no_matomo_leak
  new_env; matomo_env; set_state current "$RB"; EXTRA="FAKE_HEALTH_FAIL=$CD" run_deploy "$s" "deploy $C $DC"
  check "health fails: rolled back, Matomo started once, with the release that stays" bash -c '[ "$1" = 1 ] && [[ "$2" == *"rolled back"* ]] && [ "$3" = 1 ]' _ "$RC" "$OUT" "$(matomo_count)"
  check "health fails: the last up is the running release" last_up_is "$BD" "$BW" "$BC" "$BB" "$BV"
  new_env; matomo_env; set_state current "$RB"; EXTRA="FAKE_HEALTH_FAIL=$CD FAKE_MATOMO_FAIL=1" run_deploy "$s" "deploy $C $DC"
  check "health fails and Matomo does not start: still a good rollback (exit 1, not 2)" bash -c '[ "$1" = 1 ] && [[ "$2" == *"rolled back"* && "$2" == *"warning: Matomo did not start"* ]]' _ "$RC" "$OUT"
  new_env; C_DIR="$ROOT/repo/infra/compose"; matomo_env; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "the rollback command starts Matomo too" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ]' _ "$RC" "$(compose_calls)" "$(main_call)"$'\n'"$(matomo_call)"
  new_env; C_DIR="$ROOT/repo/infra/compose"; matomo_env; rm "$C_DIR/compose.analytics.yaml"; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "a release without compose.analytics.yaml: a warning, no Matomo call, rolled back" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && [[ "$4" == *"warning: this release has no compose.analytics.yaml"* ]] && [ "$5" = "$6" ]' _ "$RC" "$(compose_calls)" "$(main_call)" "$OUT" "$(state current)" "$RA"

  # With the VPN.
  new_env; vpn_env "${MS[@]}"; run_deploy "$s" "deploy $A $DA"
  check "VPN and Matomo: the VPN file is in both calls" bash -c '[ "$1" = 0 ] && [ "$2" = 2 ] && [ "$3" = "compose.yaml compose.staging.yaml compose.vpn.yaml compose.analytics.yaml " ]' _ "$RC" "$(compose_calls | grep -c 'compose\.vpn\.yaml')" "$(up_files)"
  new_env; vpn_env "${MS[@]}"; rm "$ROOT/repo/infra/compose/compose.vpn.yaml"; run_deploy "$s" "deploy $A $DA"
  check "a release without the VPN file: the Matomo call gets the tunnel's origin too" bash -c '[ "$1" = 0 ] && [ "$2" = 1 ] && [ "$3" = localhost:18444 ]' _ "$RC" "$(matomo_count)" "$(cat "$T/lastup.bo")"

  # A line compose reads and deploy.sh would not.
  for v in "export MATOMO_DB_ROOT_PASSWORD=FAKE-MATOMO-X" " MATOMO_DATABASE_USERNAME=FAKE-MATOMO-X" "MATOMO_DATABASE_PASSWORD =FAKE-MATOMO-X" \
    "MATOMO_DATABASE_DBNAME: FAKE-MATOMO-X" "export MATOMO_DATABASE_HOST=FAKE-MATOMO-X" "MATOMO_PORT : 443"; do
    for k in on off; do
      new_env; if [ "$k" = on ]; then matomo_env "$v"; else staging_env "DRIVER_DOMAIN=$DRIVER" "$v"; fi
      refused_env "$s" "Matomo $k, staging.env line '${v%%[=:]*}'" "as KEY=value"
      check "that line's value is not shown" no_matomo_leak
    done
  done
}

# WC8: the monitoring settings (fake values, each one recognisable so that a leak shows).
AK=(ALERT_EMAIL_TO ALERT_EMAIL_FROM ALERT_SMTP_HOST ALERT_SMTP_USER ALERT_SMTP_PASSWORD)
AS=("ALERT_EMAIL_TO=FAKE-ALERT-TO@example.invalid" "ALERT_EMAIL_FROM=FAKE-ALERT-FROM@example.invalid" "ALERT_SMTP_HOST=fake-alert-smtp.example.invalid:587"
  "ALERT_SMTP_USER=FAKE-ALERT-USER" "ALERT_SMTP_PASSWORD=FAKE-ALERT-PASS")
WD="ALERT_WATCHDOG_URL=https://watchdog.example.invalid/FAKE-ALERT-URL"
GP="GRAFANA_ADMIN_PASSWORD=FAKE-GRAFANA-PASS"
mon_env() { staging_env "DRIVER_DOMAIN=$DRIVER" "$GP" "$@"; } # extra lines; a later line wins
# The call that starts the stack with the monitoring file, and the one that starts the monitoring. $1: more `-f` files, after it.
mon_main_call() { printf 'docker compose --project-directory %s -f %s/compose.yaml -f %s/compose.staging.yaml -f %s/compose.monitoring.yaml --env-file %s up -d --wait --no-build' "$C_DIR" "$C_DIR" "$C_DIR" "$C_DIR" "$ROOT/secrets/staging.env"; }
mon_call() { printf 'docker compose --project-directory %s -f %s/compose.yaml -f %s/compose.staging.yaml -f %s/compose.monitoring.yaml%s --env-file %s up -d --wait --wait-timeout 300 --no-build --force-recreate prometheus alertmanager grafana loki fluent-bit node-exporter blackbox' "$C_DIR" "$C_DIR" "$C_DIR" "$C_DIR" "${1:-}" "$ROOT/secrets/staging.env"; }
mon_count() { grep -c '^docker compose .* blackbox$' "$CALLS"; }
no_mon_leak() { ! grep -qiF -e FAKE-ALERT -e FAKE-GRAFANA "$CALLS" && ! grep -qiF -e FAKE-ALERT -e FAKE-GRAFANA <<< "$OUT" && no_secret_leak; }
MAIL_WARN="warning: alerts are shown in Grafana only (no ALERT_* e-mail settings in staging.env)"

monitoring_suite() { # script
  local s="$1" v k i label
  local -a lines
  # Off: exactly today's docker calls.
  for label in none empty quoted emptied; do
    new_env; C_DIR="$ROOT/repo/infra/compose"
    case "$label" in
      none) ;;
      empty) staging_env "DRIVER_DOMAIN=$DRIVER" GRAFANA_ADMIN_PASSWORD= "${AK[@]/%/=}" ALERT_WATCHDOG_URL= ;;
      quoted) staging_env "DRIVER_DOMAIN=$DRIVER" 'GRAFANA_ADMIN_PASSWORD=""' "ALERT_SMTP_HOST=''" 'ALERT_WATCHDOG_URL=""' ;;
      emptied) mon_env GRAFANA_ADMIN_PASSWORD= ;; # a later empty line wins, as for compose
    esac
    run_deploy "$s" "deploy $A $DA"
    check "monitoring $label: deployed, one compose call, the two files, no word about it" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && ! grep -q -e monitoring -e grafana "$4" && ! grep -qiE "monitoring|grafana|alert" <<< "$5"' _ "$RC" "$(compose_calls)" "$(main_call)" "$CALLS" "$OUT"
  done
  new_env; staging_env "DRIVER_DOMAIN=$DRIVER" GRAFANA_PORT=abc LOGS_PORT=x; run_deploy "$s" "deploy $A $DA"
  check "monitoring off: GRAFANA_PORT and LOGS_PORT are not looked at" test "$RC" = 0

  # On, without e-mail.
  new_env; C_DIR="$ROOT/repo/infra/compose"; mon_env; run_deploy "$s" "deploy $A $DA"
  check "monitoring: deployed, with the Grafana only warning" bash -c '[ "$1" = 0 ] && [[ "$2" == *"$3"* ]]' _ "$RC" "$OUT" "$MAIL_WARN"
  check "monitoring: the stack with the file first, then the seven services, recreated" test "$(compose_calls)" = "$(mon_main_call)"$'\n'"$(mon_call)"
  check "monitoring: both calls run the same images" bash -c '[ "$(grep -c "^up " "$1")" = 2 ] && [ "$(grep "^up " "$1" | sort -u | wc -l)" = 1 ]' _ "$CALLS"
  check "monitoring: started after the last health probe" bash -c '[ "$(grep -n "^curl " "$1" | tail -1 | cut -d: -f1)" -lt "$(grep -n "^docker .* blackbox$" "$1" | cut -d: -f1)" ]' _ "$CALLS"
  check "monitoring: the release is recorded before it starts" test "$(cat "$T/lastup.monitored" 2> /dev/null)" = "$RA"
  check "monitoring: 10 minutes at most, the main call has no limit" bash -c '[ "$(grep "^timeout" "$1" | cut -d" " -f1-6)" = "timeout -k 10 600 docker compose" ] && grep "^timeout" "$1" | grep -q " blackbox$"' _ "$CALLS"
  check "monitoring: no value of its settings in a call or the output" no_mon_leak

  # With e-mail.
  new_env; mon_env "${AS[@]}" "$WD" GRAFANA_PORT=13500; printf 'LOGS_PORT=443' >> "$ROOT/secrets/staging.env"; run_deploy "$s" "deploy $A $DA"
  check "monitoring with e-mail and a watchdog (LOGS_PORT is UDP: 443 is fine): started, no warning" bash -c '[ "$1" = 0 ] && [ "$2" = 1 ] && [[ "$3" != *warning* ]]' _ "$RC" "$(mon_count)" "$OUT"
  check "monitoring with e-mail: no value in a call or the output" no_mon_leak
  new_env; mon_env "$WD"; run_deploy "$s" "deploy $A $DA"
  check "a watchdog without e-mail is fine, and the Grafana only warning stays" bash -c '[ "$1" = 0 ] && [[ "$2" == *"$3"* ]]' _ "$RC" "$OUT" "$MAIL_WARN"

  # ALERT_* settings without the Grafana password.
  for v in "${AS[@]}" "$WD"; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "$v"; refused_env "$s" "${v%%=*} without the password" "need GRAFANA_ADMIN_PASSWORD"
    check "${v%%=*} alone: no value in the output" no_mon_leak
  done
  new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "${AS[@]}"; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "no password: rollback is refused too, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2"' _ "$RC" "$CALLS"

  # The five e-mail settings: all or none.
  for i in 0 1 2 3 4; do
    for v in absent empty quoted; do
      new_env; lines=("${AS[@]}")
      case "$v" in absent) unset 'lines[i]' ;; empty) lines[i]="${AK[i]}=" ;; quoted) lines[i]="${AK[i]}=\"\"" ;; esac
      mon_env "${lines[@]}"; refused_env "$s" "${AK[i]} $v" "Missing: ${AK[i]}"
      check "${AK[i]} $v: the other names are not named as missing" bash -c '[ "${1#*Missing:}" = " $2" ]' _ "$OUT" "${AK[i]}"
      check "${AK[i]} $v: no value in the output" no_mon_leak
    done
    new_env; mon_env "${AS[i]}"; refused_env "$s" "only ${AK[i]}" "all five or none"
  done

  # The ports.
  for k in GRAFANA_PORT LOGS_PORT; do
    for v in "" 1 00 65536 123456 13001x ' 13001' 127.0.0.1:13001; do
      new_env; mon_env "$k=$v"; refused_env "$s" "$k '$v'" "$k in staging.env is invalid"
    done
  done
  # 18443 is HTTPS_PORT and 18444 BACKOFFICE_PORT here.
  for v in 80 443 18443 18444 0080 00443; do
    new_env; mon_env "GRAFANA_PORT=$v"; refused_env "$s" "GRAFANA_PORT $v" "GRAFANA_PORT in staging.env is taken"
  done
  new_env; mon_env HTTPS_PORT=13001; refused_env "$s" "the default GRAFANA_PORT taken by HTTPS_PORT" "GRAFANA_PORT in staging.env is taken"
  new_env; mon_env BACKOFFICE_PORT=13001 BACKOFFICE_DOMAIN=localhost:13001; refused_env "$s" "the default GRAFANA_PORT taken by BACKOFFICE_PORT" "GRAFANA_PORT in staging.env is taken"
  for v in 18081 "8090 MATOMO_PORT=8090" "08090 MATOMO_PORT=8090"; do
    read -ra lines <<< "GRAFANA_PORT=$v"; new_env; mon_env "${MS[@]}" "${lines[@]}"; refused_env "$s" "GRAFANA_PORT $v with Matomo on it" "GRAFANA_PORT in staging.env is taken by MATOMO_PORT"
  done
  new_env; mon_env GRAFANA_PORT=18081; run_deploy "$s" "deploy $A $DA"
  check "Matomo off: its port is free for Grafana" test "$RC" = 0

  # The SMTP host and the watchdog address (which may hold a secret).
  for v in fake-alert-smtp.example.invalid fake-alert:1 fake-alert:123456 fake-alert:99999 FAKE-ALERT:587 'fake-alert:587 ' smtp://fake-alert:587; do
    new_env; mon_env "${AS[@]}" "ALERT_SMTP_HOST=$v"; refused_env "$s" "ALERT_SMTP_HOST '$v'" "ALERT_SMTP_HOST in staging.env must be host:port"
    check "ALERT_SMTP_HOST '$v': not shown" no_mon_leak
  done
  for v in http://FAKE-ALERT.invalid https:// FAKE-ALERT 'https://x.invalid/FAKE-ALERT?k=1' 'https://x.invalid/FAKE-ALERT ' 'https://u@x.invalid/FAKE-ALERT'; do
    new_env; mon_env "ALERT_WATCHDOG_URL=$v"; refused_env "$s" "ALERT_WATCHDOG_URL '$v'" "ALERT_WATCHDOG_URL in staging.env must be"
    check "ALERT_WATCHDOG_URL '$v': not shown" no_mon_leak
  done

  # Never a gate.
  new_env; mon_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_MONITORING_FAIL=1" run_deploy "$s" "deploy $C $DC"
  check "monitoring does not start: exit 0, deployed, a warning, no rollback" bash -c '[ "$1" = 0 ] && [[ "$2" == *"warning: the monitoring did not start: "* && "$2" == *"deployed cccccccccccc"* && "$2" != *"rolling back"* ]] && [ "$3" = 1 ]' _ "$RC" "$OUT" "$(mon_count)"
  check "monitoring does not start: state/current and state/previous are written" bash -c '[ "$1" = "$2" ] && [ "$3" = "$4" ]' _ "$(state current)" "$C $DC" "$(state previous)" "$RB"
  check "monitoring does not start: no value in the output" no_mon_leak
  new_env; mon_env; set_state current "$RB"; EXTRA="FAKE_HEALTH_FAIL=$CD" run_deploy "$s" "deploy $C $DC"
  check "health fails: rolled back, monitoring started once, with the release that stays" bash -c '[ "$1" = 1 ] && [[ "$2" == *"rolled back"* ]] && [ "$3" = 1 ]' _ "$RC" "$OUT" "$(mon_count)"
  check "health fails: the last up is the running release" last_up_is "$BD" "$BW" "$BC" "$BB" "$BV"
  new_env; mon_env; set_state current "$RB"; EXTRA="FAKE_HEALTH_FAIL=$CD FAKE_MONITORING_FAIL=1" run_deploy "$s" "deploy $C $DC"
  check "health fails and monitoring does not start: still a good rollback (exit 1, not 2)" bash -c '[ "$1" = 1 ] && [[ "$2" == *"rolled back"* && "$2" == *"warning: the monitoring did not start"* ]]' _ "$RC" "$OUT"
  new_env; C_DIR="$ROOT/repo/infra/compose"; mon_env; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "the rollback command starts the monitoring too" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ]' _ "$RC" "$(compose_calls)" "$(mon_main_call)"$'\n'"$(mon_call)"
  new_env; C_DIR="$ROOT/repo/infra/compose"; mon_env; rm "$C_DIR/compose.monitoring.yaml"; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "a release without compose.monitoring.yaml: the usual call alone, rolled back" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && [ "$4" = "$5" ]' _ "$RC" "$(compose_calls)" "$(main_call)" "$(state current)" "$RA"
  check "that release: one warning about it, and none about e-mail" bash -c '[ "$(grep -c warning <<< "$1")" = 1 ] && [[ "$1" == *"warning: this release has no compose.monitoring.yaml"* ]]' _ "$OUT"

  # With Matomo and the VPN.
  new_env; C_DIR="$ROOT/repo/infra/compose"; mon_env "${MS[@]}"; run_deploy "$s" "deploy $A $DA"
  check "Matomo and monitoring: the stack, then matomo, then the monitoring" test "$(compose_calls)" = "$(mon_main_call)"$'\n'"$(matomo_call | sed "s|-f $C_DIR/compose.analytics.yaml|-f $C_DIR/compose.monitoring.yaml &|")"$'\n'"$(mon_call " -f $C_DIR/compose.analytics.yaml")"
  check "Matomo and monitoring: each second call has the limit, once" bash -c '[ "$(grep -c "^timeout -k 10 600 docker compose" "$1")" = 2 ] && ! grep -q "timeout -k.*timeout -k" "$1"' _ "$CALLS"
  new_env; vpn_env "$GP"; run_deploy "$s" "deploy $A $DA"
  check "VPN and monitoring: the monitoring file after the VPN file, in both calls" bash -c '[ "$1" = 0 ] && [ "$2" = 2 ] && [ "$3" = "compose.yaml compose.staging.yaml compose.vpn.yaml compose.monitoring.yaml " ]' _ "$RC" "$(compose_calls | grep -c 'compose\.vpn\.yaml .*compose\.monitoring\.yaml')" "$(up_files)"

  # A line compose reads and deploy.sh would not.
  for k in GRAFANA_ADMIN_PASSWORD GRAFANA_PORT LOGS_PORT "${AK[@]}" ALERT_WATCHDOG_URL; do
    new_env; staging_env "DRIVER_DOMAIN=$DRIVER" "export $k=FAKE-ALERT-X"; refused_env "$s" "staging.env line 'export $k'" "as KEY=value"
    check "that line's value is not shown" no_mon_leak
  done
}

# ---- twins: broken copies of deploy.sh. Each marker is a comment at the end of the line it breaks.
mutate() { # marker, replacement line, output file
  local marker="$1" repl="$2" out="$3" line n=0
  : > "$out"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" == *"# MUT-$marker"* ]]; then printf '%s\n' "$repl" >> "$out"; n=$((n+1)); else printf '%s\n' "$line" >> "$out"; fi
  done < "$REAL"
  [ "$n" -ge 1 ]
}

echo "== deploy.sh against the suite"
suite "$REAL"
vpn_suite "$REAL"
analytics_suite "$REAL"
monitoring_suite "$REAL"
real_fail=$fail
echo "   $pass ok, $fail failed"

twin_fail=0
echo "== twins: each broken copy of deploy.sh must make the suite fail"
declare -a TWINS=(
  'validate|elif [[ "$cmd" == "deploy "* ]]; then action=deploy; read -r _ sha api web caddy backoffice driver <<< "$cmd"'
  'digest|re_deploy='"'"'^deploy ([0-9a-f]{40}) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+)$'"'"
  'pulltag|img() { printf "ghcr.io/%s/%s-%s:latest" "$GHCR_OWNER" "$IMAGE_PREFIX" "$1"; }'
  'older|:'
  'staterec|:'
  'norollback|if false; then'
  'noprevious|:'
  'nostate|:'
  'ancestor|:'
  'labelapi|:'
  'labelweb|:'
  'labelcaddy|:'
  'labelbackoffice|:'
  'labeldriver|:'
  'driverdomain|:'
  'samedomain|:'
  'boport|:'
  'bodomain|:'
  'driverprobe|[ 1 = 1 ] &&'
  'boprobe|probe_bo() { echo 200; }'
  'boprobe|probe_bo() { printf "user = x:%s" "$(cat "$SEC/staging-basic-password")" | curl -K - -k -s -o /dev/null -w "%{http_code}" "https://localhost:$BO_PORT/fr"; }'
  'siteurl|:'
  'tokenargv|docker login ghcr.io -u "$GHCR_USER" -p "$(cat "$SEC/ghcr-token")" > /dev/null'
  'nolock|:'
  'owner|:'
  'imageprefix|:'
  'publicimages|:'
  'staffaccess|:'
  'appenv|:'
  'driverapp|:'
  'clientpass|:'
  'vpnpair|  :'
  'vpnaddr|  :'
  'vpnsubnet|  :'
  'vpnsuffix|  :'
  'vpnhost|  :'
  'vpnsame|  :'
  'vpnport|  :'
  'nonlocal|  :'
  'oddline|:'
  'oldorigin|      :'
  'vpnfile|    if false; then :'
  'vpnwarn|  [ -z "$VPN_ADDR" ] || [ "$(probe_vpn)" = 200 ]'
  'oddnames|odd=$(grep -Ev '"'"'^[A-Z_]+='"'"' "$SEC/staging.env" | grep -Eom 1 '"'"'^[[:space:]]*(export[[:space:]]+)?(STAGING_DOMAIN|DRIVER_DOMAIN|STAGING_USER|HTTPS_PORT|BACKOFFICE_DOMAIN|BACKOFFICE_PORT|VPN_ADDRESS|VPN_SUBNET|STAFF_ACCESS|STAGING_DRIVER_APP|STAGING_CLIENT_PASS)[[:space:]]*[=:]'"'"')'
  'matomopartial|  :'
  'matomoport|  :'
  'matomotaken|  :'
  'matomooff|  :'
  'matomofile|  if true; then'
  'matomowarn|    compose_up --wait-timeout 300 --no-build matomo || exit 1'
  'dollar|:'
  'matomoquotes|given() { [ -z "$1" ] || echo 1; }'
  'matomolimit|    LIMIT=()'
  'matomoafter|matomo_up; printf "%s %s %s %s %s %s\n" "$sha" "$api" "$web" "$caddy" "$backoffice" "$driver" > "$ST/current"'
  'oddnames|odd=$(grep -Ev '"'"'^[A-Z_]+='"'"' "$SEC/staging.env" | grep -Eom 1 '"'"'^[[:space:]]*(export[[:space:]]+)?(STAGING_DOMAIN|DRIVER_DOMAIN|STAGING_USER|HTTPS_PORT|BACKOFFICE_DOMAIN|BACKOFFICE_PORT|VPN_ADDRESS|VPN_SUBNET|STAFF_ACCESS|STAGING_DRIVER_APP|MATOMO_DB_ROOT_PASSWORD|MATOMO_DATABASE_USERNAME|MATOMO_DATABASE_PASSWORD|MATOMO_DATABASE_DBNAME|MATOMO_DATABASE_HOST|MATOMO_PORT)[[:space:]]*[=:]'"'"')'
  'monalone|  :'
  'monpartial|  :'
  'monport|  :'
  'monlogsport|  :'
  'montaken|  :'
  'monmatomoport|  :'
  'monsmtp|  :'
  'monwatchdog|  :'
  'monoff|  :'
  'monfile|  :'
  'monfile|  [ -z "$MONITORING" ] || FILES+=(-f "$REPO/infra/compose/compose.monitoring.yaml")'
  'monnofile|  if true; then'
  'monmail|    :'
  'monwarn|    compose_up --wait-timeout 300 --no-build --force-recreate prometheus alertmanager grafana loki fluent-bit node-exporter blackbox || exit 1'
  'monlimit|    LIMIT=()'
  'readable|  :'
  'portrange|port_ok() { [[ "$1" =~ ^[0-9]{2,5}$ ]]; }'
  'monafter|monitoring_up; printf "%s %s %s %s %s %s\n" "$sha" "$api" "$web" "$caddy" "$backoffice" "$driver" > "$ST/current"'
)
# Each twin runs in a background subshell (at most DEPLOY_TEST_JOBS at once) and writes its result line to $RES/<n>; the lines
# are printed in the order of the list after the last twin. A twin with no result is a failure.
twin_run() { # n, name, replacement line
  local n="$1" name="$2" repl="$3" f="$TMP/mut-$1-$2.sh" u order="suite vpn_suite analytics_suite monitoring_suite"
  if ! mutate "$name" "$repl" "$f"; then echo "  FAIL twin $name: marker MUT-$name not found in deploy.sh" > "$RES/$n"; return; fi
  # The suite most likely to catch it goes first. One failed check is enough; a twin that passes it still meets all three.
  case "$name" in
    vpn* | nonlocal | oddline | oldorigin | staffaccess | driverapp | clientpass) order="vpn_suite suite analytics_suite monitoring_suite" ;;
    matomo* | oddnames) order="analytics_suite monitoring_suite suite vpn_suite" ;;
    mon*) order="monitoring_suite suite vpn_suite analytics_suite" ;;
  esac
  pass=0; fail=0; VERBOSE=0
  for u in $order; do "$u" "$f"; [ "$fail" = 0 ] || break; done
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $name fails the suite as it must ($fail checks failed)" > "$RES/$n"
  else echo "  FAIL twin $name: the suite still passes on the broken copy" > "$RES/$n"; fi
}
RES=$(mktemp -d "$TMP/twins.XXXX"); jobs=${DEPLOY_TEST_JOBS:-$(nproc)}; running=0
for n in "${!TWINS[@]}"; do
  if [ "$running" -ge "$jobs" ]; then wait -n; running=$((running - 1)); fi
  twin_run "$n" "${TWINS[n]%%|*}" "${TWINS[n]#*|}" &
  running=$((running + 1))
done
wait
for n in "${!TWINS[@]}"; do
  line=$(cat "$RES/$n" 2> /dev/null)
  [ -n "$line" ] || line="  FAIL twin ${TWINS[n]%%|*}: no result"
  echo "$line"
  case "$line" in "  ok "*) ;; *) twin_fail=$((twin_fail+1)) ;; esac
done

echo "== result: suite failures $real_fail, twins that did not fail $twin_fail"
[ "$real_fail" -eq 0 ] && [ "$twin_fail" -eq 0 ]
