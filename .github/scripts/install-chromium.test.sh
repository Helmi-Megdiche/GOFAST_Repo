#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted sed programs and fake scripts contain a literal $ on purpose
# Tests for .github/scripts/install-chromium.sh (#155): the two tries, the time limit and the leftovers of a failed
# try. Run: bash .github/scripts/install-chromium.test.sh (about 2 minutes, mostly the twins). Fake pnpm, sudo and
# dpkg, no root: what only a real sudo can show (apt-get as root, use_pty) is checked by hand, see #155.
# RV-12: twins (broken copies of the script) MUST make the table fail. Every fake sleeps a bounded time.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="${INSTALL_SH:-$HERE/install-chromium.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0

mkdir "$TMP/bin"
# PLAN holds one word per call: ok, fail, hang, stubborn (ignores TERM) or leftover (fails, leaves a process behind).
cat > "$TMP/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo "pnpm $*" >> "$CASE/log"
n=$(grep -c '^pnpm ' "$CASE/log")
read -r -a plan <<< "$PLAN"
[ -f "$CASE/child" ] && kill -0 "$(cat "$CASE/child")" 2> /dev/null && echo "child still alive" >> "$CASE/log"
case "${plan[$((n - 1))]-fail}" in
  ok) exit 0 ;;
  fail) exit 1 ;;
  hang) # a child that ignores TERM, like a process `timeout` cannot signal
    (trap '' TERM; exec sleep 20) > /dev/null 2>&1 &
    echo $! > "$CASE/child"
    exec sleep 20 ;;
  stubborn) trap '' TERM; exec sleep 20 ;;
  leftover) # notes the TERM it gets, which a KILL would not let it do
    bash -c 'trap "echo got TERM >> \"$CASE/log\"; exit 0" TERM; sleep 20 & wait' > /dev/null 2>&1 &
    sleep 1
    exit 1 ;;
esac
EOF
printf '%s\n' '#!/usr/bin/env bash' '[ "$1" = -n ] && shift' '[ "$1" = kill ] && { shift; kill "$@"; exit; }' 'exec "$@"' > "$TMP/bin/sudo"
printf '%s\n' '#!/usr/bin/env bash' 'echo "dpkg $*" >> "$CASE/log"' > "$TMP/bin/dpkg"
chmod +x "$TMP/bin/"*

# run <script> <CACHE_HIT> <PLAN>: sets rc, seconds, out, and CASE (the folder holding the fakes' log)
run() {
  CASE=$(mktemp -d "$TMP/case.XXXXXX"); : > "$CASE/log"
  # GH-207: a fake apt folder per case: one Microsoft list, one Ubuntu list.
  local conf_dir="$CASE/conf" src_dir="$CASE/src"
  mkdir -p "$conf_dir" "$src_dir"
  echo 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main' > "$CASE/src/microsoft-prod.list"
  echo 'deb http://azure.archive.ubuntu.com/ubuntu noble main' > "$CASE/src/ubuntu.list"
  local start=$SECONDS
  rc=0
  out=$(PATH="$TMP/bin:$PATH" CASE="$CASE" PLAN="$3" CACHE_HIT="$2" TRY_SECONDS=2 GRACE_SECONDS=2 PAUSE_SECONDS=0 \
    APT_CONF_DIR="$conf_dir" APT_SOURCES_DIR="$src_dir" \
    timeout 60 bash "$1" 2>&1) || rc=$?
  seconds=$((SECONDS - start))
}
calls() { grep -c '^pnpm ' "$CASE/log"; }
logged() { grep -qF -- "$1" "$CASE/log"; }
said() { grep -qF -- "$1" <<< "$out"; }
check() { # name, command
  local name="$1"; shift
  if "$@"; then pass=$((pass + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  ok   $name"
  else fail=$((fail + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  FAIL $name (exit $rc, ${seconds} s)"; fi
  return 0
}
is() { [ "$1" = "$2" ]; }

suite() {
  local s="$1"; pass=0; fail=0
  run "$s" "" "ok"
  check "first try works: exit 0" is "$rc" 0
  check "first try works: one call" is "$(calls)" 1
  check "first try works: its log line" said "Chromium install try 1 of 2"

  run "$s" "" "fail ok"
  check "fails once: exit 0" is "$rc" 0
  check "fails once: two calls" is "$(calls)" 2
  check "fails once: the retry is logged" said "Chromium install try 2 of 2"
  check "fails once: dpkg is repaired between the tries" logged "dpkg --configure -a"

  run "$s" "" "fail fail ok"
  check "fails twice: exit 1" is "$rc" 1
  check "fails twice: no third try" is "$(calls)" 2

  run "$s" "" "hang ok"
  check "hangs: cut by the time limit, then works" is "$rc" 0
  check "hangs: well before the fake would end by itself" [ "$seconds" -lt 15 ]
  check "hangs: no process of try 1 left at try 2" eval '! logged "child still alive"'

  run "$s" "" "stubborn ok"
  check "ignores TERM: killed, then works" is "$rc" 0
  check "ignores TERM: well before the fake would end by itself" [ "$seconds" -lt 15 ]

  run "$s" "" "leftover ok"
  check "leftover process: gets TERM before any KILL" logged "got TERM"

  run "$s" true "ok"
  check "cache hit: libraries only" logged "pnpm exec playwright install-deps chromium"
  run "$s" false "ok"
  check "no cache hit: browser and libraries" logged "pnpm exec playwright install --with-deps chromium"
  run "$s" "" "ok"
  check "empty cache-hit output: browser and libraries" logged "pnpm exec playwright install --with-deps chromium"

  # GH-207: apt settings and sources, written before the first try.
  run "$s" "" "fail ok"
  conf="$CASE/conf/99-gofast-ci"
  check "apt: a stalled download times out" grep -qsF 'Acquire::http::Timeout "30";' "$conf"
  check "apt: and is tried again" grep -qsF 'Acquire::Retries "3";' "$conf"
  check "apt: try 2 waits for the lock" grep -qsF 'DPkg::Lock::Timeout "240";' "$conf"
  check "apt: the Microsoft list is set aside" eval '[ ! -e "$CASE/src/microsoft-prod.list" ] && [ -f "$CASE/src/microsoft-prod.list.off" ]'
  check "apt: the Ubuntu list stays" [ -f "$CASE/src/ubuntu.list" ]
  check "apt: still two tries" is "$(calls)" 2
}

echo "== install-chromium.sh: the table"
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
twin no-retry       '/# MUT-retry$/s/in 1 2/in 1/'
twin no-time-limit  '/# MUT-limit$/s/timeout -k "\$grace" "\$limit"/timeout 0/'
twin no-cleanup     's/^  stop_try "\$group"$/  :/'
twin no-term        '/# MUT-term /d'
twin no-kill        '/# MUT-kill$/d'
twin no-repair      '/# MUT-repair /d'
twin cache-swapped  '/# MUT-cache$/s/= true/!= true/'
twin cache-ignored  '/# MUT-cache$/d'
twin no-stall       '/# MUT-stall /d'
twin no-retries     '/# MUT-retries /d'
twin no-lock-wait   '/# MUT-lock /d'
twin keeps-ms-list  '/# MUT-source$/s/sudo -n mv "\$f" "\$f.off"/true/'
twin no-prepare     's/^prepare_apt$/:/'

if [ "$twins_bad" != 0 ]; then echo "FAIL: $twins_bad twin(s) did not fail"; exit 1; fi
echo "all good: $real_pass cases, $n twins failed as required"
