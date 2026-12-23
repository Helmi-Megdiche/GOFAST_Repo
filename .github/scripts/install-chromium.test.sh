#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted sed programs and fake scripts contain a literal $ on purpose
# Tests for .github/scripts/install-chromium.sh (#155, CI4): the package list, the cache, the tries and their time limit.
# Run: bash .github/scripts/install-chromium.test.sh (under a minute). Fake pnpm, sudo, dpkg-query and apt-get, no root.
# RV-12: twins (broken copies of the script) MUST make the table fail. Every fake sleeps a bounded time.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="${INSTALL_SH:-$HERE/install-chromium.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0

mkdir "$TMP/bin"
# Playwright asks for liba, fontb and fontc. BROWSER, UPDATE and PLAN hold one word per call: ok, fail or hang.
cat > "$TMP/bin/pnpm" <<'EOS'
#!/usr/bin/env bash
echo "pnpm $*" >> "$CASE/log"
case "$*" in
  "exec playwright --version") echo "Version 1.2.3" ;;
  "exec playwright install-deps --dry-run chromium")
    [ "${NOLIST:-}" = 1 ] && { echo "the dry run changed"; exit 0; }
    apt-get install -s --no-install-recommends liba fontb fontc; exit 1 ;; # exits 1 when packages are missing
  "exec playwright install chromium")
    n=$(grep -c '^pnpm exec playwright install chromium$' "$CASE/log")
    read -r -a plan <<< "$BROWSER"
    case "${plan[$((n - 1))]-fail}" in ok) exit 0 ;; hang) exec sleep 20 ;; *) exit 1 ;; esac ;;
  *) echo "unexpected pnpm call" >> "$CASE/log"; exit 1 ;;
esac
EOS
printf '%s\n' '#!/usr/bin/env bash' '[ "$1" = -n ] && shift' 'exec "$@"' > "$TMP/bin/sudo"
cat > "$TMP/bin/dpkg-query" <<'EOS'
#!/usr/bin/env bash
grep -qx -- "${*: -1}" "$CASE/installed" && { printf installed; exit 0; }
exit 1
EOS
# A package file holds the word good, or it is broken. HALF=1: apt says yes but fontc does not get installed.
cat > "$TMP/bin/apt-get" <<'EOS'
#!/usr/bin/env bash
echo "apt-get $*" >> "$CASE/log"
if [ "$1" = update ]; then
  n=$(grep -c '^apt-get update' "$CASE/log")
  read -r -a plan <<< "$UPDATE"
  [ "${plan[$((n - 1))]-ok}" = hang ] && exec sleep 20
  exit 0
fi
if [[ "$*" == *--download-only* ]]; then
  n=$(grep -c -- '--download-only' "$CASE/log")
  cp "$APT_MIRRORS" "$CASE/mirrors.$n" 2> /dev/null
  read -r -a plan <<< "$PLAN"
  case "${plan[$((n - 1))]-fail}" in
    ok) for p in fontb fontc; do echo good > "$DEBS_DIR/$p.deb"; done; touch "$DEBS_DIR/lock"; exit 0 ;;
    hang) exec sleep 20 ;;
    *) exit 1 ;;
  esac
fi
[[ "$*" == *sourcelist=/dev/null*sourceparts=/dev/null* ]] || { echo "install may use the network" >> "$CASE/log"; exit 1; }
for f in "$@"; do [[ "$f" == *.deb ]] && { grep -qx good "$f" || exit 1; }; done
for f in "$@"; do
  [[ "$f" == *.deb ]] || continue
  f=$(basename "$f" .deb)
  [ "${HALF:-}" = 1 ] && [ "$f" = fontc ] && continue
  echo "$f" >> "$CASE/installed"
done
EOS
chmod +x "$TMP/bin/"*

# start: a new case folder (a runner that has liba only). run <script> <plan|install> [VAR=value ...]: sets rc, seconds, out
start() {
  CASE=$(mktemp -d "$TMP/case.XXXXXX"); : > "$CASE/log"; : > "$CASE/output"
  mkdir -p "$CASE/conf" "$CASE/src" "$CASE/debs"
  echo liba > "$CASE/installed"
  printf 'http://slow.example/\tpriority:1\nhttps://next.example/\tpriority:2\n' > "$CASE/mirrors"
  echo 'deb https://packages.microsoft.com/ubuntu/24.04/prod noble main' > "$CASE/src/microsoft-prod.list"
  echo 'deb http://azure.archive.ubuntu.com/ubuntu noble main' > "$CASE/src/ubuntu.list"
}
run() {
  local start=$SECONDS
  rc=0
  out=$(env PATH="$TMP/bin:$PATH" CASE="$CASE" BROWSER=ok UPDATE=ok PLAN=ok TRY_SECONDS=2 BROWSER_SECONDS=2 GRACE_SECONDS=1 DEBS_DIR="$CASE/debs" \
    APT_MIRRORS="$CASE/mirrors" APT_CONF_DIR="$CASE/conf" APT_SOURCES_DIR="$CASE/src" GITHUB_OUTPUT="$CASE/output" \
    "${@:3}" timeout 60 bash "$1" "$2" 2>&1) || rc=$?
  seconds=$((SECONDS - start))
}
downloads() { grep -c -- '--download-only' "$CASE/log"; }
logged() { grep -qF -- "$1" "$CASE/log"; }
said() { grep -qF -- "$1" <<< "$out"; }
key() { grep '^packages=' "$CASE/output"; }
cached() { echo "${1:-good}" > "$CASE/debs/fontb.deb"; echo good > "$CASE/debs/fontc.deb"; }
check() { # name, command
  local name="$1"; shift
  if "$@"; then pass=$((pass + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  ok   $name"
  else fail=$((fail + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  FAIL $name (exit $rc, ${seconds} s)"; fi
  return 0
}
is() { [ "$1" = "$2" ]; }

suite() {
  local s="$1" first; pass=0; fail=0
  start; run "$s" plan
  check "plan: exit 0" is "$rc" 0
  check "plan: names the missing packages only" said "does not have: fontb fontc"
  check "plan: the version for the key" grep -qx 'version=1.2.3' "$CASE/output"
  first=$(key)
  check "plan: a hash for the key" grep -qE '^packages=[0-9a-f]{16}$' <<< "$first"
  start; echo fontb >> "$CASE/installed"; run "$s" plan
  check "plan: another list, another key" eval '[ -n "$(key)" ] && [ "$(key)" != "$first" ]'
  start; run "$s" plan NOLIST=1
  check "plan: an unreadable list fails" eval '[ "$rc" != 0 ] && said "the dry run changed"'

  start; run "$s" install
  check "no cache: exit 0" is "$rc" 0
  check "no cache: one download" is "$(downloads)" 1
  check "no cache: both packages in" eval 'grep -qx fontb "$CASE/installed" && grep -qx fontc "$CASE/installed"'
  check "no cache: the folder to save holds no lock of root" eval '[ ! -e "$CASE/debs/lock" ] && [ ! -e "$CASE/debs/partial" ]'
  check "no cache: Microsoft's list set aside" eval '[ ! -f "$CASE/src/microsoft-prod.list" ] && [ -f "$CASE/src/ubuntu.list" ]'

  start; cached; run "$s" install CACHE_HIT=true
  check "cache: exit 0" is "$rc" 0
  check "cache: no network" eval '! logged "apt-get update" && ! logged "--download-only"'
  check "cache: installed" said "Packages installed from the cache."

  start; cached broken; run "$s" install CACHE_HIT=true
  check "broken cache: exit 0" is "$rc" 0
  check "broken cache: a warning" said "::warning::"
  check "broken cache: downloaded again" is "$(downloads)" 1

  start; echo old > "$CASE/debs/fontz.deb"; run "$s" install CACHE_HIT=true
  check "old file in the cache: wiped, then works" is "$rc" 0

  start; printf 'fontb\nfontc\n' >> "$CASE/installed"; run "$s" install
  check "nothing missing: exit 0, apt not used" eval '[ "$rc" = 0 ] && ! logged "apt-get update"'

  start; run "$s" install PLAN="hang ok"
  check "slow mirror: cut, then works" is "$rc" 0
  check "slow mirror: well before the fake would end by itself" [ "$seconds" -lt 12 ]
  check "slow mirror: try 1 uses the first mirror" grep -qs slow.example "$CASE/mirrors.1"
  check "slow mirror: try 2 uses the next one" eval 'grep -qs next.example "$CASE/mirrors.2" && ! grep -qs slow.example "$CASE/mirrors.2"'

  start; run "$s" install UPDATE="hang ok"
  check "slow package lists: cut, next mirror, then works" eval '[ "$rc" = 0 ] && [ "$seconds" -lt 12 ] && ! grep -qs slow.example "$CASE/mirrors.1"'

  start; rm "$CASE/mirrors"; run "$s" install PLAN="fail ok"
  check "no mirror list: works, no shell error" eval '[ "$rc" = 0 ] && ! said "expected"'

  start; echo 'http://only.example/' > "$CASE/mirrors"; run "$s" install PLAN="fail ok"
  check "one mirror only: kept" grep -qs only.example "$CASE/mirrors.2"

  start; run "$s" install PLAN="fail fail ok"
  check "fails twice: the third try works" is "$rc" 0
  start; run "$s" install PLAN="fail fail fail ok"
  check "fails three times: exit 1, no fourth try" eval '[ "$rc" = 1 ] && [ "$(downloads)" = 3 ]'

  start; run "$s" install HALF=1
  check "a package still missing: exit 1" eval '[ "$rc" = 1 ] && said "Still missing after the install: fontc"'

  start; run "$s" install BROWSER="hang ok"
  check "browser: cut, then works" eval '[ "$rc" = 0 ] && [ "$seconds" -lt 12 ]'
  start; run "$s" install BROWSER="fail fail ok"
  check "browser: fails twice, exit 1, nothing installed" eval '[ "$rc" = 1 ] && ! logged "apt-get update"'
}

echo "== the script"
VERBOSE=1 suite "$REAL"
real_pass=$pass
[ "$fail" = 0 ] || { echo "FAIL: $fail case(s)"; exit 1; }

echo "== twins (each broken copy must fail the table)"
twins=()
twin() { # name, sed expression applied to the script. They wait on fakes, not on the CPU, so they run side by side.
  local f="$TMP/twin-$1.sh"
  twins+=("$1")
  sed "$2" "$REAL" > "$f"
  if cmp -s "$f" "$REAL"; then echo "  BROKEN TWIN $1: the sed did not change the script" > "$f.result"; return; fi
  (suite "$f"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $1 fails ($fail cases)"; else echo "  FAIL twin $1 still passes"; fi) > "$f.result" 2>&1 &
}
twin no-list-check   '/# MUT-nolist$/s/-z "\$wanted"/1 = 2/'
twin all-missing     '/# MUT-installed$/s/= installed \]/= never ]/'
twin browser-once    '/# MUT-browser-retry$/s/in 1 2/in 1/'
twin browser-no-limit '/# MUT-browser-limit$/s/timeout -k "\$grace" "\$browser_limit"/timeout 0/'
twin keeps-ms-list   '/# MUT-source$/s/sudo -n mv "\$f" "\$f.off"/true/'
twin no-time-limit   '/# MUT-limit$/s/timeout -k "\$grace" "\$1"/timeout 0/'
twin no-retry        '/# MUT-retry$/s/in 1 2 3/in 1/'
twin same-mirror     '/# MUT-mirror$/s/= 2 \]/= 9 ]/'
twin drops-only-mirror '/# MUT-mirror$/s/sed -n 2p/sed -n 1p/'
twin cache-ignored   '/# MUT-cache$/s/= true/= never/'
twin no-wipe         '/# MUT-wipe$/s/sudo -n rm -rf "\$debs"/:/'
twin uses-network    's/-o Dir::Etc::sourcelist=\/dev\/null -o Dir::Etc::sourceparts=\/dev\/null//'
twin no-verify       '/# MUT-verify$/s/-z "\$list"/1 = 1/'
twin leaves-lock     's/^      sudo -n rm -rf "\$debs\/partial".*/      :/'
wait
bad=0
for t in "${twins[@]}"; do cat "$TMP/twin-$t.sh.result"; grep -q '^  ok ' "$TMP/twin-$t.sh.result" || bad=$((bad + 1)); done
if [ "$bad" != 0 ]; then echo "FAIL: $bad twin(s) did not fail"; exit 1; fi
echo "all good: $real_pass cases, ${#twins[@]} twins failed as required"
