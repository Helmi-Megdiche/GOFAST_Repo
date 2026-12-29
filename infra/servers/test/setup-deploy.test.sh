#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies are meant to expand in the child shell
# Tests for the "deploy user" block of infra/servers/setup.sh (#14 PR 4), and for its "team list" block with offboard.sh
# (GH-736): a removed person stays removed.
# It changes users and /opt/gofast, so it must run as root in a throwaway Linux, never on a real host:
#   docker run --rm -v "$PWD/infra/servers:/s:ro" ubuntu:24.04 bash /s/test/setup-deploy.test.sh
# RV-12: it is also run against broken copies of the block (twins); each must make it fail.
# Fake keys only.
set -uo pipefail
[ "$(id -u)" -eq 0 ] && [ -f /.dockerenv ] || { echo "run this as root inside a container (see the header)"; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(cd "$HERE/.." && pwd)
SETUP="${SETUP_SH:-$SRC/setup.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1
KEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI$(printf 'A%.0s' $(seq 43)) ci-fake"
LINE='restrict,command="/opt/gofast/deploy.sh"'
AK=/home/deploy/.ssh/authorized_keys

check() { local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass=$((pass+1)); [ "$VERBOSE" = 1 ] && echo "  ok   $name"
  else fail=$((fail+1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"; fi
  return 0; }

reset() { pkill -u deploy 2>/dev/null; userdel -r deploy >/dev/null 2>&1; rm -rf /opt/gofast /home/deploy; getent group docker >/dev/null || groupadd docker; }
extract() { sed -n '/^# --- deploy user begin/,/^# --- deploy user end/p' "$1" > "$2"; [ -s "$2" ]; }
run_block() { # block file, key; sets RC and OUT
  cat > "$TMP/harness.sh" <<EOF
log() { printf '\n== %s\n' "\$*"; }
die() { printf 'ERROR: %s\n' "\$*" >&2; exit 1; }
set -euo pipefail
. "$1"
EOF
  OUT=$(DEPLOY_PUBKEY="$2" SRC_DIR="$SRC" bash "$TMP/harness.sh" 2>&1); RC=$?
}
tree_state() { { find /opt/gofast /home/deploy -printf '%p %m %u:%g\n' | sort; cat "$AK" 2>/dev/null; id deploy; } | sha256sum; }
mode() { stat -c '%a %U:%G' "$1"; }

suite() { # block file
  local b="$1" k i
  reset; run_block "$b" "$KEY"
  check "valid key: exit 0" test "$RC" = 0
  check "authorized_keys is exactly the forced-command line plus the key" test "$(cat $AK)" = "$LINE $KEY"
  check "authorized_keys is root-owned 644 in a root-owned 755 .ssh" bash -c '[ "$(stat -c "%a %U:%G" '$AK')" = "644 root:root" ] && [ "$(stat -c "%a %U:%G" /home/deploy/.ssh)" = "755 root:root" ]'
  check "password locked" bash -c 'passwd -S deploy | awk "{print \$2}" | grep -qx L'
  check "shell is bash (sshd runs the forced command through it)" bash -c '[ "$(getent passwd deploy | cut -d: -f7)" = /bin/bash ]'
  check "member of docker" bash -c 'id -nG deploy | tr " " "\n" | grep -qx docker'
  check "/opt/gofast root:root 755" test "$(mode /opt/gofast)" = "755 root:root"
  check "secrets root:deploy 750" test "$(mode /opt/gofast/secrets)" = "750 root:deploy"
  check "state and repo owned by deploy" bash -c '[ "$(stat -c %U /opt/gofast/state)" = deploy ] && [ "$(stat -c %U /opt/gofast/repo)" = deploy ]'
  check "deploy.sh root:root 755 and identical to the source" bash -c '[ "$(stat -c "%a %U:%G" /opt/gofast/deploy.sh)" = "755 root:root" ] && cmp -s /opt/gofast/deploy.sh '"$SRC"'/deploy.sh'
  check "deploy.env is a root:deploy 640 template" bash -c '[ "$(stat -c "%a %U:%G" /opt/gofast/deploy.env)" = "640 root:deploy" ]'
  before=$(tree_state); run_block "$b" "$KEY"
  check "second run: exit 0 and nothing changed" test "$RC" = 0 -a "$before" = "$(tree_state)"
  echo "ssh-ed25519 KEEP-MY-ENV=1" > /opt/gofast/deploy.env; run_block "$b" "$KEY"
  check "second run does not overwrite an existing deploy.env" test "$(cat /opt/gofast/deploy.env)" = "ssh-ed25519 KEEP-MY-ENV=1"

  # Keys that must be refused, each one leaves the machine as it was.
  i=0
  for k in "" "command=\"x\" $KEY" "$KEY"$'\n'"$KEY" "ssh-rsa AAAAB3NzaC1yc2E$(printf 'A%.0s' $(seq 60)) x" "${KEY% *} a b" \
           "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI$(printf 'A%.0s' $(seq 43)),environment=\"X=1\"" "no-pty $KEY" "${KEY%AA} " "${KEY}\" ,permitopen=\"x"; do
    i=$((i+1)); reset; run_block "$b" "$k"
    check "bad key #$i refused: exit non-zero, no authorized_keys" bash -c '[ "$1" != 0 ] && [ ! -e "$2" ]' _ "$RC" "$AK"
  done

  # No key at all: the user exists, can log in nowhere.
  reset; run_block "$b" ""
  check "no key: refused with a clear message" bash -c '[[ "$1" == *DEPLOY_PUBKEY* ]]' _ "$OUT"

  ssh_proof "$b"
}

# ---- The real login. A key line that LOOKS right proves nothing: here a real sshd (UsePAM yes, password login off,
# AllowGroups deploy, like setup.sh) takes a real login of the locked user with a throwaway key.
SSHD_PORT=2222; SSHD_PID=""
SSH=(ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR
     -o IdentitiesOnly=yes -o ConnectTimeout=5 -i "$TMP/id" -p "$SSHD_PORT")
APT_LIMIT=${APT_LIMIT:-150} # seconds per apt call
apt_install_sshd() { # one bounded try: update, then install the ssh server and client
  local opts=(-qq -o Acquire::Retries=2 -o Acquire::http::Timeout=20)
  timeout "$APT_LIMIT" apt-get update "${opts[@]}" >/dev/null &&
    DEBIAN_FRONTEND=noninteractive timeout "$APT_LIMIT" apt-get install -y "${opts[@]}" openssh-server openssh-client >/dev/null
}
prepare_sshd() { # once: packages, a test key, host key, config
  if ! command -v sshd >/dev/null 2>&1; then
    # CI passes APT_MIRROR so one outside mirror being down cannot turn every PR red (GH-134). Unset: Ubuntu's own sources.
    # Every apt call has a time limit: a mirror that stalls (10 Dec: 12 min, until the 15-min job limit) fails in
    # minutes, and with APT_MIRROR set the install is tried once more on Ubuntu's own sources.
    local sources=/etc/apt/sources.list.d/ubuntu.sources
    cp "$sources" "$TMP/ubuntu.sources.orig" || return 1
    if [ -n "${APT_MIRROR:-}" ]; then
      sed -i -E "s#^(URIs:[[:space:]]*).*#\1${APT_MIRROR}#" "$sources" || return 1
      echo "apt sources now: $(grep -h '^URIs:' "$sources" | sort -u | tr '\n' ' ')"
      if ! apt_install_sshd; then
        echo "apt on ${APT_MIRROR} failed or stalled: trying Ubuntu's own sources once"
        cp "$TMP/ubuntu.sources.orig" "$sources" && apt_install_sshd || return 1
      fi
    else
      apt_install_sshd || return 1
    fi
  fi
  mkdir -p /run/sshd
  ssh-keygen -q -t ed25519 -N '' -C ci-fake -f "$TMP/id" && ssh-keygen -q -t ed25519 -N '' -f "$TMP/hostkey" || return 1
  REALKEY=$(cut -d' ' -f1-3 "$TMP/id.pub")
  # pam_loginuid cannot write /proc/self/loginuid inside a container and would refuse every login: made optional
  # here, in this test container only. Everything else in /etc/pam.d/sshd stays as Ubuntu ships it.
  sed -i -E 's/^(session[[:space:]]+)required([[:space:]]+pam_loginuid\.so)/\1optional\2/' /etc/pam.d/sshd
  cat > "$TMP/sshd_config" <<EOF
Port $SSHD_PORT
ListenAddress 127.0.0.1
HostKey $TMP/hostkey
PidFile $TMP/sshd.pid
UsePAM yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin no
AllowGroups deploy
EOF
  /usr/sbin/sshd -t -f "$TMP/sshd_config"
}
start_sshd() {
  /usr/sbin/sshd -D -e -f "$TMP/sshd_config" 2> "$TMP/sshd.log" & SSHD_PID=$!
  local i; for i in $(seq 50); do (exec 3<>"/dev/tcp/127.0.0.1/$SSHD_PORT") 2>/dev/null && return 0; sleep 0.1; done; return 1
}
stop_sshd() { pkill -f 'ssh -o BatchMode=yes.*-N -L' 2>/dev/null; [ -z "$SSHD_PID" ] || { kill "$SSHD_PID" 2>/dev/null; wait "$SSHD_PID" 2>/dev/null; }; SSHD_PID=""; }
ssh_deploy() { OUT=$("${SSH[@]}" deploy@127.0.0.1 "$@" 2>&1 < /dev/null); RC=$?; }
banner_through() { # port -> prints the first 4 bytes the other end sends, nothing when the tunnel is shut
  timeout 4 bash -c 'exec 3<>/dev/tcp/127.0.0.1/$1 && head -c 4 <&3' _ "$1" 2>/dev/null
}

ssh_proof() { # block file
  reset; run_block "$1" "$REALKEY"
  check "ssh: the block accepts a real ed25519 key" test "$RC" = 0
  if ! start_sshd; then check "ssh: sshd started" false; return 0; fi
  check "ssh: the user's password is locked (passwd -S says L) while the login below works" bash -c 'passwd -S deploy | awk "{print \$2}" | grep -qx L'
  ssh_deploy "deploy not-a-sha"
  check "ssh: login works with a locked password and UsePAM yes: deploy.sh itself answers and refuses" bash -c '[ "$1" = 1 ] && [[ "$2" == *"refused: only"* ]]' _ "$RC" "$OUT"
  ssh_deploy bash
  check "ssh: 'bash' gets the refusal, not a shell" bash -c '[ "$1" != 0 ] && [[ "$2" == *"refused: only"* ]]' _ "$RC" "$OUT"
  ssh_deploy "id"
  check "ssh: 'id' runs nothing (no uid= in the answer)" bash -c '[[ "$1" != *uid=* ]] && [[ "$1" == *refused* ]]' _ "$OUT"
  ssh_deploy
  check "ssh: an interactive login (no command) is refused too" bash -c '[ "$1" != 0 ] && [[ "$2" == *refused* ]]' _ "$RC" "$OUT"
  # Port forwarding: ask for a tunnel to sshd itself; if it were allowed, the first bytes through would be "SSH-".
  "${SSH[@]}" -f -N -o ExitOnForwardFailure=yes -L "2223:127.0.0.1:$SSHD_PORT" deploy@127.0.0.1 >/dev/null 2>&1
  check "ssh: -N -L port forwarding is refused (no SSH banner comes through the tunnel)" bash -c '[ "$1" != "SSH-" ]' _ "$(banner_through 2223)"
  stop_sshd
}

mutate() { # marker, replacement, in, out
  local line n=0; : > "$4"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" == *"# MUT-$1"* ]]; then printf '%s\n' "$2" >> "$4"; n=$((n+1)); else printf '%s\n' "$line" >> "$4"; fi
  done < "$3"; [ "$n" -ge 1 ]
}

# ---- GH-736: offboard.sh records the removed login, and the team list of setup.sh reads the record. Fake logins.
REC=/etc/gofast/offboarded
team() { OUT=$(TEAM_BLOCK="$1" bash -c 'set -euo pipefail; . "$TEAM_BLOCK"; team_list "$@"' _ "$2" "$3" "$REC" 2> "$TMP/team.err"); RC=$?; ERR=$(cat "$TMP/team.err"); }
offboard() { OUT=$(bash "$OFFBOARD" "$@" 2>&1); RC=$?; }

team_suite() { # block file
  local b="$1"
  rm -rf /etc/gofast; userdel -r test-person >/dev/null 2>&1
  team "$b" "Test-Person Other-One" ""
  check "team: no record, every login" test "$RC:$OUT" = "0:Test-Person Other-One"

  useradd --uid 4242 --create-home test-person # a uid of its own: 1001 may own the mounted checkout
  OUT=$(DRY_RUN=1 bash "$OFFBOARD" Test-Person 2>&1); RC=$?
  check "offboard DRY_RUN: exit 0, no record" test "$RC" = 0 -a ! -e "$REC"
  offboard Test-Person
  check "offboard: the account is gone and the lowercase login recorded" bash -c '! id test-person && [ "$(cat "$1")" = test-person ]' _ "$REC"
  check "offboard: the record is root's, 644" test "$(mode "$REC")" = "644 root:root"
  check "offboard: its own record is not listed as something that remains" bash -c 'r=${1#*== remaining}; [[ "$r" == *"clean: nothing left"* && "$r" != *offboarded* ]]' _ "$OUT"
  offboard TEST-PERSON
  check "offboard again, account already gone: no duplicate" test "$RC:$(cat "$REC")" = "0:test-person"
  offboard Never-There
  check "offboard of an account that was never there records it too" test "$(tr '\n' ' ' < "$REC")" = "test-person never-there "

  team "$b" "Test-Person Other-One" ""
  check "team by default: a recorded login is left out" test "$RC:$OUT" = "0:Other-One"
  check "team by default: and a line says so" bash -c '[[ "$1" == *"test-person: removed by offboard.sh, skipped"* ]]' _ "$ERR"
  check "team by default: the record is kept" grep -qx test-person "$REC"
  team "$b" "Test-Person" "1"
  check "team given by name: set up again" test "$RC:$OUT" = "0:Test-Person"
  check "team given by name: that line leaves the record, the others stay" test "$(cat "$REC")" = never-there
}
OFFBOARD="${OFFBOARD_SH:-$SRC/offboard.sh}"
sed -n '/^# --- team list begin/,/^# --- team list end/p' "$SETUP" > "$TMP/team.sh"
[ -s "$TMP/team.sh" ] || { echo "FAIL: no team list block (markers) in setup.sh"; exit 1; }
echo "== team list block and offboard.sh"
pass=0; fail=0; team_suite "$TMP/team.sh"
check "setup.sh takes its team from that block, with the record offboard.sh writes" grep -qxF "TEAM=\$(team_list \"\$TEAM\" \"\$TEAM_GIVEN\" $REC)" "$SETUP"
team_fail=$fail; echo "   $pass ok, $fail failed"
for t in 'skip|:' 'return|:'; do
  name=${t%%|*}; repl=${t#*|}
  if ! mutate "$name" "$repl" "$TMP/team.sh" "$TMP/mut.sh"; then echo "  FAIL twin $name: no marker"; team_fail=$((team_fail+1)); continue; fi
  pass=0; fail=0; VERBOSE=0; team_suite "$TMP/mut.sh"; VERBOSE=1
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $name fails the suite as it must ($fail checks failed)"
  else echo "  FAIL twin $name: the suite still passes"; team_fail=$((team_fail+1)); fi
done

# ---- The final check list of setup.sh: a long output cut short by `grep -q` is not a failure.
check_line() { # file with the check() of setup.sh, condition: prints ok or FAIL
  CHECK_FN="$1" bash -c 'set -euo pipefail; fail=0; . "$CHECK_FN"; check x "$1"' _ "$2" | awk '{ print $1 }'; }
LONG='{ echo yes; seq 200000; }'
sed -n '/^check() {/p' "$SETUP" > "$TMP/check.sh"
sed 's/(set +o pipefail; eval "$2")/eval "$2"/' "$TMP/check.sh" > "$TMP/check-twin.sh"
echo "== check list of setup.sh"
pass=0; fail=0
check "a match on the first line of a long output is ok" test "$(check_line "$TMP/check.sh" "$LONG | grep -qx yes")" = ok
check "no match is a FAIL" test "$(check_line "$TMP/check.sh" "$LONG | grep -qx no")" = FAIL
check "a command that does not exist is a FAIL" test "$(check_line "$TMP/check.sh" "no-such-command | grep -qx yes")" = FAIL
check "twin: with pipefail left on, the match reads as a FAIL" test "$(check_line "$TMP/check-twin.sh" "$LONG | grep -qx yes")" = FAIL
team_fail=$((team_fail+fail)); echo "   $pass ok, $fail failed"

pass=0; fail=0
prepare_sshd || { echo "FAIL: could not prepare sshd in the test container (needs apt and network)"; exit 1; }
extract "$SETUP" "$TMP/real.sh" || { echo "FAIL: no deploy user block (markers) in setup.sh"; exit 1; }
echo "== deploy user block"
suite "$TMP/real.sh"; real_fail=$fail; echo "   $pass ok, $fail failed"

twin_fail=0
echo "== twins"
for t in 'keycheck|:' 'forced|printf "%s\n" "$DEPLOY_PUBKEY" > "$DEPLOY_AK"' 'locked|passwd -d deploy >/dev/null' 'ownership|install -d -m 755 -o deploy -g deploy /home/deploy/.ssh' \
         'restrict|FORCED='"'"'command="/opt/gofast/deploy.sh"'"'"; do
  name=${t%%|*}; repl=${t#*|}
  if ! mutate "$name" "$repl" "$TMP/real.sh" "$TMP/mut.sh"; then echo "  FAIL twin $name: no marker"; twin_fail=$((twin_fail+1)); continue; fi
  pass=0; fail=0; VERBOSE=0; suite "$TMP/mut.sh"; VERBOSE=1
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $name fails the suite as it must ($fail checks failed)"
  else echo "  FAIL twin $name: the suite still passes"; twin_fail=$((twin_fail+1)); fi
done
echo "== result: suite failures $real_fail, twins that did not fail $twin_fail, team list and check list failures $team_fail"
[ "$real_fail" -eq 0 ] && [ "$twin_fail" -eq 0 ] && [ "$team_fail" -eq 0 ]
