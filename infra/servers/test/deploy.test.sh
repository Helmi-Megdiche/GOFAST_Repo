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
# One api, web and caddy digest per commit (fake, one repeated hex digit).
AD="sha256:$(printf '1%.0s' $(seq 64))"; AW="sha256:$(printf '2%.0s' $(seq 64))"
BD="sha256:$(printf '3%.0s' $(seq 64))"; BW="sha256:$(printf '4%.0s' $(seq 64))"
CD="sha256:$(printf '5%.0s' $(seq 64))"; CW="sha256:$(printf '6%.0s' $(seq 64))"
# The caddy (WAF) image digests, one per commit too. A state record is "<sha> <api> <web> <caddy>".
AC="sha256:$(printf '7%.0s' $(seq 64))"; BC="sha256:$(printf '8%.0s' $(seq 64))"; CC="sha256:$(printf '9%.0s' $(seq 64))"
RA="$A $AD $AW $AC"; RB="$B $BD $BW $BC"
TOKEN="FAKE-PULL-TOKEN-VALUE"; PW="fake-basic-password"; DOMAIN="staging.example.invalid"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1

check() { # name, then a command that must succeed
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); [ "$VERBOSE" = 1 ] && echo "  ok   $name"
  else fail=$((fail+1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"; fi
  return 0
}

new_env() { # fresh server root, fake bin, empty call log
  T=$(mktemp -d "$TMP/t.XXXX"); ROOT="$T/root"; BIN="$T/bin"; CALLS="$T/calls"; : > "$CALLS"
  mkdir -p "$ROOT/secrets" "$ROOT/state" "$ROOT/repo/.git" "$BIN"
  printf 'GHCR_OWNER=owner-x\nGHCR_USER=user-x\nREPO_URL=https://example.invalid/repo.git\n' > "$ROOT/deploy.env"
  printf '%s\n' "$TOKEN" > "$ROOT/secrets/ghcr-token"
  printf '%s\n' "$PW" > "$ROOT/secrets/staging-basic-password"
  printf 'STAGING_DOMAIN=%s\nSTAGING_USER=gofast\nHTTPS_PORT=18443\n' "$DOMAIN" > "$ROOT/secrets/staging.env"
  cat > "$BIN/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
case "$1" in
  login) cat > /dev/null ;;
  pull) if [ -n "${FAKE_PULL_FAIL:-}" ] && [[ "$*" == *"$FAKE_PULL_FAIL"* ]]; then exit 1; fi ;;
  compose) if [[ " $* " == *" up "* ]]; then echo "up API_IMAGE=$API_IMAGE WEB_IMAGE=$WEB_IMAGE CADDY_IMAGE=$CADDY_IMAGE" >> "$CALLS"; echo "$API_IMAGE $WEB_IMAGE $CADDY_IMAGE" > "$FAKE_LAST_UP"; fi ;;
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
  cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
cat > /dev/null
echo "curl $*" >> "$CALLS"
last=$(cat "$FAKE_LAST_UP" 2>/dev/null || true)
if [ -n "${FAKE_HEALTH_FAIL:-}" ] && [[ "$last" == *"$FAKE_HEALTH_FAIL"* ]]; then printf 503; else printf 200; fi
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
  chmod +x "$BIN"/*
  printf '%s\n' "$AD $A" "$AW $A" "$BD $B" "$BW $B" "$CD $C" "$CW $C" "$AC $A" "$BC $B" "$CC $C" > "$T/revmap"
}

run_deploy() { # script, command ("UNSET" leaves SSH_ORIGINAL_COMMAND unset); sets OUT and RC; extra env via EXTRA
  local script="$1" cmd="$2"
  local -a envv=(PATH="$BIN:$PATH" GOFAST_ROOT="$ROOT" CALLS="$CALLS" FAKE_LAST_UP="$T/lastup" FAKE_REVMAP="$T/revmap" HEALTH_TRIES=2 HEALTH_SLEEP=0)
  [ "$cmd" = UNSET ] || envv+=("SSH_ORIGINAL_COMMAND=$cmd")
  # shellcheck disable=SC2086
  OUT=$(env -i "${envv[@]}" ${EXTRA:-} bash "$script" 2>&1); RC=$?
}

state() { cat "$ROOT/state/$1" 2>/dev/null || true; }
set_state() { printf '%s\n' "$2" > "$ROOT/state/$1"; }
has_call() { grep -qF -- "$1" "$CALLS"; }
no_secret_leak() { ! grep -qF -e "$TOKEN" -e "$PW" "$CALLS" && ! printf '%s' "$OUT" | grep -qF -e "$TOKEN" -e "$PW" -e "$DOMAIN"; }
img() { printf 'ghcr.io/owner-x/gofast-%s@%s' "$1" "$2"; } # name digest: the only form that may be pulled or run

suite() { # script
  local s="$1" bad c i holder
  # 1. Refused before any action: one loop over every bad command (RV-12). Zero calls of any kind.
  bad=("" "deploy" "deploy " "deploy abc" "deploy ${A:0:39}" "deploy ${A}a" "deploy ${A^^}" "deploy $A;id" "deploy $A extra"
       "deploy  $A" " deploy $A" "deploy $A"$'\n' "deploy $A"$'\nid' "deploy"$'\t'"$A" "rollback now" "rollback;id" "rollback "
       "ls" "docker ps" "deploy $A && id" 'deploy $(id)' "deploy ../$A" "bash" "scp -t /tmp"
       # the commit alone, or with fewer than three digests, or with more, is no command (3 or 5 words after "deploy")
       "deploy $A" "deploy $A $AD" "deploy $A $AD $AW" "deploy $A $AD $AW $AC extra" "deploy $A $AD $AW $AC $AC" "deploy $A $AD $AW $AC "$'\n'
       "deploy $A $AD;id $AW $AC" "deploy $A $AD  $AW $AC" "deploy $A $AD $AW  $AC"
       # a digest must be sha256: and exactly 64 lowercase hex characters, for api, web and caddy alike
       "deploy $A tag:latest $AW $AC" "deploy $A latest $AW $AC" "deploy $A $AD latest $AC" "deploy $A $AD $AW latest" "deploy $A $AD $AW tag:v1"
       "deploy $A ${AD}0 $AW $AC" "deploy $A ${AD%?} $AW $AC" "deploy $A $AD $AW ${AC}0" "deploy $A $AD $AW ${AC%?}"
       "deploy $A ${AD^^} $AW $AC" "deploy $A $AD $AW ${AC^^}" "deploy $A $AD $AW sha256:${AC#sha256:}G" "deploy $A sha1:${AD#sha256:} $AW $AC"
       "deploy $A ${AD/1/g} $AW $AC" "deploy $A $AD ${AW/2/G} $AC" "deploy $A $AD $AW ${AC/7/G}" "deploy $A @$AD $AW $AC" "deploy $A $AD $AW @$AC"
       "deploy $A $AD $AW $AC@$BD")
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
  new_env; run_deploy "$s" "deploy $A $AD $AW $AC"
  check "first deploy: exit 0" test "$RC" = 0
  check "first deploy: current holds the sha and the three digests" test "$(state current)" = "$RA"
  check "first deploy: no previous yet" test -z "$(state previous)"
  check "first deploy: pulls the api image by digest" has_call "docker pull $(img api "$AD")"
  check "first deploy: pulls the web image by digest" has_call "docker pull $(img web "$AW")"
  check "first deploy: nothing is pulled by tag" bash -c '! grep "^docker pull" "$1" | grep -q "gofast-[a-z]*:"' _ "$CALLS"
  check "first deploy: pulls the caddy image by digest" has_call "docker pull $(img caddy "$AC")"
  check "first deploy: compose up runs the three digests, not tags" has_call "up API_IMAGE=$(img api "$AD") WEB_IMAGE=$(img web "$AW") CADDY_IMAGE=$(img caddy "$AC")"
  check "first deploy: staging override, --wait, no build" bash -c 'grep -q "compose.staging.yaml" "$1" && grep -q -- "--wait" "$1" && grep -q -- "--no-build" "$1"' _ "$CALLS"
  check "first deploy: checks /v1/health and /fr" bash -c 'grep -q "/v1/health" "$1" && grep -q "/fr" "$1"' _ "$CALLS"
  check "first deploy: login is on stdin (no -p, no token in a call)" bash -c 'grep -q "docker login ghcr.io -u user-x --password-stdin" "$1"' _ "$CALLS"
  check "first deploy: neither token, password nor domain in any call or output" no_secret_leak
  check "first deploy: code is checked out after the pull" bash -c 'p=$(grep -n "docker pull" "$1" | head -1 | cut -d: -f1); c=$(grep -n "checkout" "$1" | head -1 | cut -d: -f1); [ "$p" -lt "$c" ]' _ "$CALLS"

  # 3. Second deploy moves current to previous; the same sha again keeps previous.
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $BD $BW $BC"
  check "second deploy: current B, previous A, digests kept with them" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && [ "$4" = "$5" ]' _ "$RC" "$(state current)" "$RB" "$(state previous)" "$RA"
  run_deploy "$s" "deploy $B $BD $BW $BC"
  check "same sha again: previous is not overwritten" bash -c '[ "$1" = "$2" ] && [ "$3" = "$4" ]' _ "$(state current)" "$RB" "$(state previous)" "$RA"

  # 4. Failed health check: roll back to what was running, by its digests, exit non-zero.
  new_env; set_state current "$RB"; set_state previous "$RA"
  EXTRA="FAKE_HEALTH_FAIL=$CD" run_deploy "$s" "deploy $C $CD $CW $CC"
  check "failed health: exit non-zero" test "$RC" != 0
  check "failed health: tried the new digests first" has_call "up API_IMAGE=$(img api "$CD") WEB_IMAGE=$(img web "$CW") CADDY_IMAGE=$(img caddy "$CC")"
  check "failed health: then brought back the running digests" bash -c 'grep "^up " "$1" | tail -1 | grep -q "gofast-api@$2 .*gofast-web@$3 .*gofast-caddy@$4$" && true' _ "$CALLS" "$BD" "$BW" "$BC"
  check "failed health: pulled the running release by digest again" has_call "docker pull $(img api "$BD")"
  check "failed health: state unchanged (current B, previous A)" bash -c '[ "$1" = "$2" ] && [ "$3" = "$4" ]' _ "$(state current)" "$RB" "$(state previous)" "$RA"
  check "failed health: says it rolled back" bash -c '[[ "$1" == *"rolled back"* ]]' _ "$OUT"
  # The caddy switch is part of the health check: only the new caddy fails, all three images go back to what ran.
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_HEALTH_FAIL=$CC" run_deploy "$s" "deploy $C $CD $CW $CC"
  check "health fails after the caddy switch: exit non-zero, the last up is all three of the running release" bash -c '[ "$1" != 0 ] && grep "^up " "$2" | tail -1 | grep -q "gofast-api@$3 .*gofast-web@$4 .*gofast-caddy@$5$" && grep "^up " "$2" | head -1 | grep -q "gofast-caddy@$6$"' _ "$RC" "$CALLS" "$BD" "$BW" "$BC" "$CC"
  check "health fails after the caddy switch: the running caddy is pulled again by digest, state unchanged" bash -c 'grep -q "docker pull .*gofast-caddy@$2" "$1" && [ "$(cat "$3/current")" = "$4" ] && [ "$(cat "$3/previous")" = "$5" ]' _ "$CALLS" "$BC" "$ROOT/state" "$RB" "$RA"
  new_env; EXTRA="FAKE_HEALTH_FAIL=$AD" run_deploy "$s" "deploy $A $AD $AW $AC"
  check "first deploy failing: exit non-zero, nothing to roll back to, no state written" bash -c '[ "$1" != 0 ] && [[ "$2" == *"nothing to roll back"* ]] && [ ! -e "$3/current" ]' _ "$RC" "$OUT" "$ROOT/state"

  # 5. rollback command: runs the digests stored with `previous`.
  new_env; set_state current "$RB"; run_deploy "$s" rollback
  check "rollback without previous: refused, exit 1, zero calls" bash -c '[ "$1" = 1 ] && [ ! -s "$2" ] && [[ "$3" == *refused* ]]' _ "$RC" "$CALLS" "$OUT"
  new_env; run_deploy "$s" rollback
  check "rollback with no state at all: refused, zero calls" bash -c '[ "$1" = 1 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"
  new_env; set_state current "$RB"; set_state previous "$RA"; run_deploy "$s" rollback
  check "rollback: exit 0, current A, previous B" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && [ "$4" = "$5" ]' _ "$RC" "$(state current)" "$RA" "$(state previous)" "$RB"
  check "rollback: compose up with the previous digests, caddy included (not the current caddy)" bash -c 'grep "^up " "$1" | tail -1 | grep -qF "CADDY_IMAGE=$2" && ! grep -qF "$3" "$1"' _ "$CALLS" "$(img caddy "$AC")" "$(img caddy "$BC")"
  check "rollback: pulls the previous digests, not tags" bash -c 'grep -q "docker pull .*gofast-api@$2" "$1" && ! grep "^docker pull" "$1" | grep -q "gofast-[a-z]*:"' _ "$CALLS" "$AD"
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_NOT_ANCESTOR=$B,$A" run_deploy "$s" rollback
  check "rollback to an older commit is allowed (that is what it is for)" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ]' _ "$RC" "$(state current)" "$RA"

  # 6. A sha that is not on main is refused before any docker call (a fork commit can be fetched by hash).
  new_env; set_state current "$RA"; EXTRA="FAKE_NOT_ANCESTOR=$B,origin/main" run_deploy "$s" "deploy $B $BD $BW $BC"
  check "sha not on main: refused, no docker call, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"

  # 6b. RV-25: CI finishes in any order, so an older commit must never replace a newer one that already runs.
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_NOT_ANCESTOR=$B,$A" run_deploy "$s" "deploy $A $AD $AW $AC"
  check "older than current: exit 1, zero docker calls, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^docker" "$2" && [ "$(cat "$3/current")" = "$4" ] && [ "$(cat "$3/previous")" = "$5" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RB" "$RA"
  check "older than current: the message says to use rollback" bash -c '[[ "$1" == *"older than current"* && "$1" == *"use rollback"* ]]' _ "$OUT"
  new_env; set_state current "$RB"; EXTRA="FAKE_NOT_ANCESTOR=$B,$B" run_deploy "$s" "deploy $B $BD $BW $BC"
  check "the same sha again is never 'older'" test "$RC" = 0
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $BD $BW $BC"
  check "a descendant of current deploys" test "$RC" = 0
  new_env; run_deploy "$s" "deploy $A $AD $AW $AC"
  check "with no current the ancestor question is not asked" bash -c '! grep "merge-base" "$1" | grep -qv "origin/main"' _ "$CALLS"

  # 7. Pull failure changes nothing.
  new_env; set_state current "$RA"; EXTRA="FAKE_PULL_FAIL=$BD" run_deploy "$s" "deploy $B $BD $BW $BC"
  check "pull failure: exit non-zero, no compose up, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"

  # 7b. Each digest must belong to the commit: the image's revision label must equal the sha, for BOTH images.
  # Refused after the pulls and before compose up, nothing changed (a valid main commit paired with another real image).
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $BD $BW $BC"
  check "labels match: all three images are inspected with the revision label, then it deploys" bash -c '[ "$1" = 0 ] && [ "$(grep -c "^docker image inspect --format {{index .Config.Labels \"org.opencontainers.image.revision\"}} ghcr.io/owner-x/gofast-" "$2")" = 3 ]' _ "$RC" "$CALLS"
  new_env; set_state current "$RA"; set_state previous "$RA"; run_deploy "$s" "deploy $B $AD $BW $BC"
  check "api digest built from another commit: refused, no compose up, no checkout, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && ! grep -q "checkout" "$2" && [ "$(cat "$3/current")" = "$4" ] && [ "$(cat "$3/previous")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  check "api digest built from another commit: says which image" bash -c '[[ "$1" == *"api image"*"not built from"* ]]' _ "$OUT"
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $BD $AW $BC"
  check "web digest built from another commit: refused, no compose up, no checkout, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && ! grep -q "checkout" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  check "web digest built from another commit: says which image" bash -c '[[ "$1" == *"web image"*"not built from"* ]]' _ "$OUT"
  new_env; set_state current "$RA"; run_deploy "$s" "deploy $B $BD $BW $AC"
  check "caddy digest built from another commit: refused, no compose up, no checkout, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && ! grep -q "checkout" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  check "caddy digest built from another commit: says which image" bash -c '[[ "$1" == *"caddy image"*"not built from"* ]]' _ "$OUT"
  new_env; set_state current "$RA"; EXTRA="FAKE_MISLABEL=$BC=" run_deploy "$s" "deploy $B $BD $BW $BC"
  check "a caddy image with no revision label is refused, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_MISLABEL=$AC=$B" run_deploy "$s" rollback
  check "rollback checks the caddy label too: refused, no compose up, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RB"
  new_env; set_state current "$RA"; EXTRA="FAKE_PULL_FAIL=$BC" run_deploy "$s" "deploy $B $BD $BW $BC"
  check "caddy pull failure: exit non-zero, no compose up, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  new_env; set_state current "$RA"; EXTRA="FAKE_MISLABEL=$BD=" run_deploy "$s" "deploy $B $BD $BW $BC"
  check "an image with no revision label is refused, no compose up, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RA"
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_MISLABEL=$AD=$B" run_deploy "$s" rollback
  check "rollback checks the labels too: a previous record whose api image is another commit is refused" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RB"

  # 7c. The website image must carry the address deploy.yml labels it with when its settings are good (#438): no label = mock data or no address.
  for c in none '<no-value>' http://www.example.invalid https://; do
    new_env; set_state current "$RA"; EXTRA="FAKE_SITE=$c" run_deploy "$s" "deploy $B $BD $BW $BC"
    check "a web image with the address '$c' is refused, no compose up, no checkout, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && ! grep -q "checkout" "$2" && [ "$(cat "$3/current")" = "$4" ] && [[ "$5" == *"built without its settings"* ]]' _ "$RC" "$CALLS" "$ROOT/state" "$RA" "$OUT"
    check "the refusal for '$c' prints no domain" no_secret_leak
  done
  new_env; set_state current "$RB"; set_state previous "$RA"; EXTRA="FAKE_SITE=none" run_deploy "$s" rollback
  check "rollback checks the address label too: refused, state unchanged" bash -c '[ "$1" = 1 ] && ! grep -q "^up " "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$RB"

  # 8. Not configured: refuse before docker.
  new_env; printf 'GHCR_USER=user-x\n' > "$ROOT/deploy.env"; run_deploy "$s" "deploy $A $AD $AW $AC"
  check "deploy.env without GHCR_OWNER: exit non-zero, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2"' _ "$RC" "$CALLS"
  new_env; printf 'GHCR_OWNER=Bad/Owner\nGHCR_USER=user-x\nREPO_URL=https://example.invalid/r.git\n' > "$ROOT/deploy.env"; run_deploy "$s" "deploy $A $AD $AW $AC"
  check "an owner that is not a plain lowercase name is refused, zero docker calls" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2"' _ "$RC" "$CALLS"
  new_env; set_state current "$A $AD $AW"; run_deploy "$s" "deploy $B $BD $BW $BC"
  check "a two-digest state record (the old format) is refused, zero docker calls, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$A $AD $AW"
  new_env; set_state current "$A"; run_deploy "$s" "deploy $B $BD $BW $BC"
  check "a state record without digests is refused, zero docker calls, state unchanged" bash -c '[ "$1" != 0 ] && ! grep -q "^docker" "$2" && [ "$(cat "$3/current")" = "$4" ]' _ "$RC" "$CALLS" "$ROOT/state" "$A"

  # 9. Two deploys at once: the second is refused, nothing runs.
  new_env; ( flock 9; sleep 4 ) 9> "$ROOT/state/lock" & holder=$!; sleep 0.6
  run_deploy "$s" "deploy $A $AD $AW $AC"; kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
  check "a deploy already running: refused, zero calls" bash -c '[ "$1" != 0 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"

  # 10. First run clones the repo; later runs do not.
  new_env; rmdir "$ROOT/repo/.git" "$ROOT/repo"; run_deploy "$s" "deploy $A $AD $AW $AC"
  check "no checkout yet: clones once" has_call "git clone"
  new_env; run_deploy "$s" "deploy $A $AD $AW $AC"
  check "checkout present: no clone" bash -c '! grep -q "git clone" "$1"' _ "$CALLS"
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
real_fail=$fail
echo "   $pass ok, $fail failed"

twin_fail=0
echo "== twins: each broken copy of deploy.sh must make the suite fail"
declare -a TWINS=(
  'validate|elif [[ "$cmd" == "deploy "* ]]; then action=deploy; read -r _ sha api web caddy <<< "$cmd"'
  'digest|re_deploy='"'"'^deploy ([0-9a-f]{40}) ([^ ]+) ([^ ]+) ([^ ]+)$'"'"
  'pulltag|img() { printf "ghcr.io/%s/gofast-%s:latest" "$GHCR_OWNER" "$1"; }'
  'older|:'
  'staterec|:'
  'norollback|if false; then'
  'noprevious|:'
  'nostate|:'
  'ancestor|:'
  'labelapi|:'
  'labelweb|:'
  'labelcaddy|:'
  'siteurl|:'
  'tokenargv|docker login ghcr.io -u "$GHCR_USER" -p "$(cat "$SEC/ghcr-token")" > /dev/null'
  'nolock|:'
  'owner|:'
)
for t in "${TWINS[@]}"; do
  name=${t%%|*}; repl=${t#*|}
  if ! mutate "$name" "$repl" "$TMP/mut-$name.sh"; then echo "  FAIL twin $name: marker MUT-$name not found in deploy.sh"; twin_fail=$((twin_fail+1)); continue; fi
  pass=0; fail=0; VERBOSE=0; suite "$TMP/mut-$name.sh"; VERBOSE=1
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $name fails the suite as it must ($fail checks failed)"
  else echo "  FAIL twin $name: the suite still passes on the broken copy"; twin_fail=$((twin_fail+1)); fi
done

echo "== result: suite failures $real_fail, twins that did not fail $twin_fail"
[ "$real_fail" -eq 0 ] && [ "$twin_fail" -eq 0 ]
