#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies and fake scripts are meant to expand in the child shell
# Tests for infra/proof/k6/accounts.sh (ZC5, #235). Fake docker, getent and ip on PATH: no daemon, no database, no network. The
# fake psql and redis-cli record what they are given. Run: bash infra/proof/test/k6-accounts.test.sh
# RV-12: the suite also runs against broken copies ("twins"); each one MUST make it fail. Fake values only.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
PROOF=$(cd "$HERE/.." && pwd)
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0

check() { local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); echo "  ok   $name"
  else fail=$((fail+1)); echo "  FAIL $name"; fi
  return 0; }

T="$TMP/repo"; K="$T/infra/proof/k6"; R="$TMP/root"
mkdir -p "$K" "$T/infra/proof/zap" "$T/infra/proof/lib" "$T/infra/compose/smoke" "$R/secrets" "$R/repo"
cp "$PROOF"/k6/accounts.sh "$K/"
cp "$PROOF"/zap/targets.sh "$T/infra/proof/zap/"
cp "$PROOF"/lib/staging-only.sh "$PROOF"/lib/backup-common.sh "$T/infra/proof/lib/"
[ -z "${TWIN_FILE:-}" ] || sed -i "$TWIN_SED" "$K/$TWIN_FILE"
printf 'SITE_URL=https://localhost:18443\nCOMPOSE_PROFILES=setup\n' > "$T/infra/compose/smoke/smoke.env"

H=100.64.0.10
PW_FAKE='fake-pw-"q"\x-98765'
printf 'RESTIC_REPOSITORY=fake\nRESTIC_PASSWORD_COMMAND=true\nGOFAST_ENV=staging\nSTAGING_HOST=%s\nSTAGING_DOMAIN=staging.gofast.test\n' "$H" > "$R/secrets/restic.env"
chmod 600 "$R/secrets/restic.env"
printf '%s\n' "$PW_FAKE" > "$R/secrets/staging-basic-password"
echo 'STAGING_USER=proof' > "$R/secrets/staging.env"

BIN="$TMP/bin"; mkdir -p "$BIN"
cat > "$BIN/getent" <<'EOF2'
#!/usr/bin/env bash
echo "$FAKE_GETENT STREAM $2"
EOF2
# FAKE_HYPHENS=1: the first four draws of random bytes read `----...` in base64url, a token the firewall would take for SQL (#697).
cat > "$BIN/head" <<'EOF2'
#!/usr/bin/env bash
if [ "${FAKE_HYPHENS:-}" = 1 ] && [ "$*" = "-c 32 /dev/urandom" ]; then
  echo x >> "$STATE/draws"
  if [ "$(wc -l < "$STATE/draws")" -le 4 ]; then for _ in 1 2 3 4 5 6 7 8 9 10; do printf '\xfb\xef\xbe'; done; printf 'ab'; exit 0; fi
fi
PATH=${PATH#*:} exec head "$@"
EOF2
cat > "$BIN/ip" <<'EOF2'
#!/usr/bin/env bash
echo "2: eth0    inet ${FAKE_IP}/32 scope global eth0"
EOF2
# FAKE_ENV_API / FAKE_ENV_WORKER: the container's variables ("none": no answer). FAKE_SET: "name value" lines over the facts.
cat > "$BIN/docker" <<'EOF2'
#!/usr/bin/env bash
echo "docker $*" >> "$STATE/calls"; env >> "$STATE/env"
fact() { local v=$2 n x; while read -r n x; do [ "$n" != "$1" ] || v=$x; done <<< "${FAKE_SET:-}"; [ "$v" = absent ] || echo "$1 $v"; }
envs() { [ "$1" != none ] || exit 1; printf '%b\n' "$1"; [ "${FAKE_NO_END:-}" = 1 ] || echo END; }
case " $* " in
  *" ps --status running "*) printf '%s\n' ${FAKE_SERVICES:-caddy api} ;;
  *" exec -T api sh -c env "*) envs "${FAKE_ENV_API-NODE_ENV=development\nEMAIL_PROVIDER=fake}" ;;
  *" exec -T worker sh -c env "*) envs "${FAKE_ENV_WORKER-NODE_ENV=development\nEMAIL_PROVIDER=fake}" ;;
  *" exec -T api sh "*) printf 'development\n\n' ;;
  *" exec -T api printenv NODE_ENV "*) echo "${FAKE_NODE_ENV:-development}" ;;
  *" exec -T caddy cat "*) [ "${FAKE_CA:-}" != none ] || exit 1; printf -- '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n' ;;
  *" exec -T postgres "*)
    sql=$(cat); printf '%s\n' "$sql" >> "$STATE/sql"
    [ "${FAKE_PSQL:-}" != down ] || exit 2
    case "$sql" in
      *"'outbox '"*) fact open 21; fact orders 0; fact dispatch off; fact outbox 7 ;;
      *"'dispatch '"*) fact dispatch off; fact zap 0; fact active 0; fact foreign 0; fact orders 42 ;;
      *"insert into core.accounts"*)
        for n in $(seq 401 420) 451; do echo "5a0c0000-0000-4000-8000-000000000$n 0.000000"; done ;;
      *) fact open 21; fact orders 0; fact dispatch off; fact outbox 7 ;;
    esac ;;
  *" exec -T redis redis-cli "*)
    while IFS= read -r line; do
      printf '%s\n' "$line" >> "$STATE/redis"
      case "$line" in
        SMEMBERS*) echo "sess:$(printf 'x%.0s' {1..43})"; echo "not-a-key; FLUSHALL" ;;
        SET\ *) if [ "${FAKE_REDIS:-}" = err ]; then echo "ERR max number of clients reached"; else echo OK; fi ;;
        *) echo 1 ;;
      esac
    done ;;
  *) exit 9 ;;
esac
EOF2
chmod +x "$BIN"/*

run() {
  local envs=()
  STATE="$TMP/run/$1"; shift; rm -rf "$STATE"; mkdir -p "$STATE/tmp"; : > "$STATE/calls"; : > "$STATE/env"; : > "$STATE/sql"; : > "$STATE/redis"
  while [ "$1" != -- ]; do envs+=("$1"); shift; done; shift
  env -i PATH="$BIN:$PATH" HOME="$TMP" STATE="$STATE" TMPDIR="$STATE/tmp" GOFAST_ROOT="$R" FAKE_GETENT="$H" FAKE_IP="$H" ${envs[@]+"${envs[@]}"} \
    bash "$K/accounts.sh" "$@" > "$STATE/stdout" 2> "$STATE/stderr"; RC=$?
}
STAGING_UP="FAKE_SERVICES=caddy api worker"
acc() { printf '5a0c0000-0000-4000-8000-%012d' "$1"; }
session_key() { printf 'sess:%s' "$(printf '%s' "$1" | openssl dgst -sha256 -binary | base64 | tr '+/' '-_' | tr -d '=\n')"; }
not_written() { ! grep -q "insert into" "$STATE/sql" && [ ! -s "$STATE/redis" ] && [ ! -s "$STATE/stdout" ]; }
refused_on() { # name, target, [env...]: exit 2, nothing written, no line
  local name=$1 where=$2; shift 2
  run r "$@" -- on "$where"
  check "$name: exit 2" test "$RC" = 2
  check "$name: nothing written, no line" not_written
}

suite_on() {
  local n name id
  run a -- on local
  check "on: exit 0, 21 cookies, the certificate, senders and the orders count" bash -c '[ "$1" = 0 ] && [ "$(wc -l < "$2")" = 24 ] && [ "$(grep -cP "^(customer(0[1-9]|1[0-9]|20)|agent)\tcookie\tsession=[A-Za-z0-9_-]{43}$" "$2")" = 21 ] && grep -qP "^senders\tfake\tyes$" "$2" && grep -qP "^orders\tcount\t42$" "$2" && [ "$(sed -n "s/^caddy\tca\t//p" "$2" | base64 -d | head -1)" = "-----BEGIN CERTIFICATE-----" ]' _ "$RC" "$STATE/stdout"
  for n in 1 20; do
    name=$(printf 'customer%02d' "$n"); id=$(awk -F'\t' -v r="$name" '$1 == r { sub(/^[^=]*=/, "", $3); print $3 }' "$STATE/stdout")
    check "on: $name: a verified individual, fake name and phone" grep -qF "('$(acc $((400 + n)))', 'customer', 'individual', 'K6 charge $(printf %02d $n)', '+216200007$(printf %02d $n)', now(), null, now())" "$STATE/sql"
    check "on: $name: redis holds the hash of the id, fixed, 4 h" bash -c 'grep -q "^SET $2 .{\"accountId\":\"$3\",.*\"fixed\":true,\"validFrom\":\"0.000000\"}. PX 14400000$" "$1" && grep -qx "SADD sess-by:$3 $2" "$1" && grep -qx "PEXPIRE sess-by:$3 14400000" "$1"' _ "$STATE/redis" "$(session_key "$id")" "$(acc $((400 + n)))"
    check "on: $name: the session id is in no argument, env, SQL, redis command or stderr" bash -c '[ -n "$2" ] && ! grep -aqF -- "$2" "$1/calls" "$1/env" "$1/sql" "$1/redis" "$1/stderr"' _ "$STATE" "$id"
  done
  check "on: the agent" grep -qF "('$(acc 451)', 'staff', 'agent', 'K6 agent', null, null, 'k6.agent@fastgo.example', now())" "$STATE/sql"
  run a FAKE_HYPHENS=1 -- on local
  check "on: a session never holds two hyphens in a row, another one is drawn" bash -c '[ "$1" = 0 ] && [ "$(wc -l < "$2/draws")" -gt 4 ] && [ "$(grep -cP "\tcookie\tsession=[A-Za-z0-9_-]{43}$" "$2/stdout")" = 21 ] && ! grep -q "session=.*--" "$2/stdout"' _ "$RC" "$STATE"
  run a FAKE_NODE_ENV=production -- on local
  check "on: a production-mode api gets the __Host- cookie name" grep -qP "^agent\tcookie\t__Host-session=" "$STATE/stdout"
  run s "$STAGING_UP" PW=x SESSION=x -- on staging
  check "staging on: exit 0, the site's basic line" bash -c '[ "$1" = 0 ] && grep -qxF "$(printf "site\tbasic\tproof:%s" "$3")" "$2"' _ "$RC" "$STATE/stdout" "$PW_FAKE"
  check "staging on: api and worker are both asked" bash -c 'grep -q "exec -T api sh -c env" "$1" && grep -q "exec -T worker sh -c env" "$1"' _ "$STATE/calls"
  check "staging on: the password is in no argument, env, SQL, redis command or stderr" bash -c '! grep -aqF -e fake-pw "$1/calls" "$1/env" "$1/sql" "$1/redis" "$1/stderr"' _ "$STATE"
}
suite_refuse() {
  local one
  run r -- on; check "usage: exit 64" bash -c '[ "$1" = 64 ] && [ ! -s "$2" ]' _ "$RC" "$STATE/calls"
  refused_on "local with GOFAST_ENV" local GOFAST_ENV=staging
  refused_on "local with a worker" local "FAKE_SERVICES=caddy api worker"
  refused_on "staging resolving elsewhere" staging "$STAGING_UP" FAKE_GETENT=100.64.0.99
  refused_on "not on the staging host" staging "$STAGING_UP" FAKE_IP=100.64.0.99
  refused_on "staging without a worker" staging
  for one in SMS_PROVIDER=twilio EMAIL_PROVIDER=brevo WHATSAPP_PROVIDER=meta CALL_PROVIDER=twilio NEW_PROVIDER=x TTN_MODE=live; do
    refused_on "api with $one" local "FAKE_ENV_API=NODE_ENV=development\n$one"
    check "api with $one: the name is said, never the value" bash -c 'grep -q "^k6: refused: ${2%=*} of api" "$1" && ! grep -qF -- "${2#*=}" <(sed "s/^k6: refused: [A-Z_]* of api//" "$1")' _ "$STATE/stderr" "${one/=x/=zzz-secret}"
    refused_on "staging worker with $one" staging "$STAGING_UP" "FAKE_ENV_WORKER=NODE_ENV=development\n$one"
  done
  for one in SMS_PROVIDER= SMS_PROVIDER=off TTN_MODE=off TTN_MODE=fake TTN_MODE=; do
    run r "FAKE_ENV_API=NODE_ENV=development\n$one" -- on local; check "api with $one passes" test "$RC" = 0
  done
  refused_on "staging api in production" staging "$STAGING_UP" "FAKE_ENV_API=NODE_ENV=production"
  refused_on "staging worker in Production" staging "$STAGING_UP" "FAKE_ENV_WORKER=NODE_ENV=Production"
  refused_on "api does not answer" local FAKE_ENV_API=none
  refused_on "api answers nothing useful" local FAKE_ENV_API=
  refused_on "api's answer is cut" local FAKE_NO_END=1
  refused_on "worker does not answer" staging "$STAGING_UP" FAKE_ENV_WORKER=none
  refused_on "automatic dispatch on" local "FAKE_SET=dispatch on"
  refused_on "dispatch not answered" local "FAKE_SET=dispatch absent"
  refused_on "a ZAP scan open" local "FAKE_SET=zap 1"
  refused_on "a K6 account active" local "FAKE_SET=active 1"
  refused_on "a foreign row" local "FAKE_SET=foreign 1"
  refused_on "no orders count" local "FAKE_SET=orders absent"
  refused_on "database down" local FAKE_PSQL=down
  refused_on "no caddy certificate" local FAKE_CA=none
  mv "$R/secrets/staging-basic-password" "$TMP/pw"
  refused_on "no basic password file" staging "$STAGING_UP"
  mv "$TMP/pw" "$R/secrets/staging-basic-password"
  run r FAKE_REDIS=err -- on local; check "redis refuses: exit 1, no line" bash -c '[ "$1" = 1 ] && [ ! -s "$2/stdout" ]' _ "$RC" "$STATE"
  if command -v script > /dev/null 2>&1; then
    STATE="$TMP/run/t"; mkdir -p "$STATE"; : > "$STATE/calls"
    env -i PATH="$BIN:$PATH" STATE="$STATE" script -qec "bash '$K/accounts.sh' on local" /dev/null > "$STATE/out" 2>&1; RC=$?
    check "on a terminal: exit 2, docker never called" bash -c '[ "$1" = 2 ] && [ ! -s "$2/calls" ] && grep -q "stdout is a terminal" "$2/out"' _ "$RC" "$STATE"
  else
    echo "  skip on a terminal: no 'script' command"
  fi
}
suite_off() {
  run o -- off local
  check "off: exit 0, the outbox count" bash -c '[ "$1" = 0 ] && grep -q "not processed since the run started: 7" "$2"' _ "$RC" "$STATE/stdout"
  check "off: the 21 sessions' indexes and keys are deleted, nothing else from the reply" bash -c '[ "$(grep -c "^DEL sess-by:5a0c0000-" "$1")" = 21 ] && [ "$(grep -c "^DEL sess:x\{43\}$" "$1")" = 21 ] && ! grep -q FLUSHALL "$1"' _ "$STATE/redis"
  check "off: counts before closing, only its own rows are closed" bash -c '[ "$(grep -n "from core.outbox" "$1" | cut -d: -f1)" -lt "$(grep -n "update core.accounts" "$1" | cut -d: -f1)" ] && grep -q "a.role = w.role and a.full_name like .K6 %.;" "$1" && grep -q "status in (.received., .confirmed., .assigned., .pickup_failed.)" "$1"' _ "$STATE/sql"
  run o "FAKE_SET=open 0" -- off local
  check "off: no run was open: exit 1, said" bash -c '[ "$1" = 1 ] && grep -q "no run was open" "$2/stderr"' _ "$RC" "$STATE"
  run o "FAKE_SET=dispatch on" -- off local
  check "off: automatic dispatch turned on: exit 1, said" bash -c '[ "$1" = 1 ] && grep -q "automatic dispatch was turned on" "$2/stderr"' _ "$RC" "$STATE"
  run o "FAKE_SET=orders 3" -- off local
  check "off: open orders: exit 1, counted, the way out said" bash -c '[ "$1" = 1 ] && grep -q "3 orders of the run are still open.*--sweep" "$2/stderr"' _ "$RC" "$STATE"
  run o "FAKE_ENV_API=NODE_ENV=development\nEMAIL_PROVIDER=brevo" -- off local
  check "off: a sender became real: exit 1, the accounts closed all the same" bash -c '[ "$1" = 1 ] && grep -q "no longer proved fake: EMAIL_PROVIDER" "$2/stderr" && grep -q "update core.accounts" "$2/sql"' _ "$RC" "$STATE"
  run o "FAKE_SET=orders absent" -- off local; check "off: a count is missing: exit 1" test "$RC" = 1
  run o FAKE_PSQL=down -- off local
  check "off: database down: exit 1, the sessions are removed all the same" bash -c '[ "$1" = 1 ] && grep -q "^DEL sess-by:" "$2/redis"' _ "$RC" "$STATE"
  run o FAKE_GETENT=100.64.0.99 -- off staging; check "off elsewhere: exit 2, nothing written" bash -c '[ "$1" = 2 ] && [ ! -s "$2/sql" ] && [ ! -s "$2/redis" ]' _ "$RC" "$STATE"
}

if [ "${1:-}" = --no-twins ]; then
  "suite_$2"
else
  echo "== accounts.sh"
  for g in on refuse off; do "suite_$g"; done
  echo "== twins (each broken copy must fail the suite)"
  twin() { # group name sed
    local g=$1; shift
    (
      f="$PROOF/k6/accounts.sh"
      if cmp -s "$f" <(sed "$2" "$f"); then echo "  FAIL twin $1: the sed program changed nothing"
      else
        n=$(TWIN_FILE=accounts.sh TWIN_SED=$2 bash "$0" --no-twins "$g" 2>&1 | grep -c '^  FAIL')
        if [ "$n" -gt 0 ]; then echo "  ok   twin $1 fails the suite ($n checks)"; else echo "  FAIL twin $1 passed the suite"; fi
      fi
    ) > "$TMP/twin-$1" &
    while [ "$(jobs -rp | wc -l)" -ge 4 ]; do wait -n; done
  }
  twin refuse tty '/MUT-tty/d'
  twin refuse localcheck '/MUT-localcheck/d'
  twin refuse guard '/MUT-guard/d'
  twin refuse worker '/MUT-worker/d'
  twin refuse running '/MUT-running/d'
  twin refuse answer '/MUT-answer/d'
  twin refuse provider '/MUT-provider/d'
  twin refuse ttn '/MUT-ttn/d'
  twin refuse prod '/MUT-prod/d'
  twin refuse senders '/MUT-senders/d'
  twin refuse dispatch '/MUT-dispatch/d'
  twin refuse zap '/MUT-zap/d'
  twin refuse again '/MUT-again/d'
  twin refuse row '/MUT-row/d'
  twin refuse redis '/MUT-redis/d'
  twin off sessions 's/} | redis > \/dev\/null # MUT-sessions/} > \/dev\/null/'
  twin off notopen '/MUT-notopen/s/rc=1; fi/:; fi/'
  twin off left 's/>\&2; rc=1 # MUT-left/>\&2/'
  twin on exported '/MUT-exported/d'
  twin off offdispatch '/MUT-offdispatch/d'
  twin off offsenders '/MUT-offsenders/d'
  twin on hyphens 's/\[\[ .* || break # MUT-hyphens/break/'
  wait
  for f in "$TMP"/twin-*; do
    cat "$f"
    if grep -q '^  ok' "$f"; then pass=$((pass + 1)); else fail=$((fail + 1)); fi
  done
  while read -r m; do check "a twin for $m" test -f "$TMP/twin-${m#MUT-}"; done < <(grep -o 'MUT-[a-z0-9]*' "$PROOF/k6/accounts.sh" | sort -u)
fi
echo "k6-accounts.test.sh: $pass passed, $fail failed"
[ "$fail" = 0 ]
