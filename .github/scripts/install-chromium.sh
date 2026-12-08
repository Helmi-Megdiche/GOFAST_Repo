#!/usr/bin/env bash
# Chromium for Playwright and its system libraries, with one retry when the apt mirror is slow (#155).
# Run from the app folder. CACHE_HIT=true: the browser comes from the cache, only the libraries are installed.
# Tested, with broken copies that must fail, by .github/scripts/install-chromium.test.sh.
set -uo pipefail

limit="${TRY_SECONDS:-300}" # per try
grace="${GRACE_SECONDS:-10}"
pause="${PAUSE_SECONDS:-15}"

cmd=(pnpm exec playwright install --with-deps chromium)
[ "${CACHE_HIT-}" = true ] && cmd=(pnpm exec playwright install-deps chromium) # MUT-cache

# Playwright runs apt-get as root through sudo. `timeout` cannot signal it, and sudo ignores a signal sent from its
# own process group, so what is left of a failed try would keep the apt lock. It is signalled here as root, and only
# this try's process group. TERM first: sudo passes TERM on to a command it runs on its own pty (use_pty), not KILL.
stop_try() {
  sudo -n kill -TERM -- "-$1" 2> /dev/null || return 0 # MUT-term (an error means nothing is left)
  local waited=0
  while [ "$waited" -lt "$grace" ]; do
    sudo -n kill -0 -- "-$1" 2> /dev/null || return 0
    sleep 1
    waited=$((waited + 1))
  done
  sudo -n kill -KILL -- "-$1" 2> /dev/null || true # MUT-kill
}

for try in 1 2; do # MUT-retry
  echo "Chromium install try $try of 2"
  timeout -k "$grace" "$limit" "${cmd[@]}" & # MUT-limit
  group=$!                                   # timeout makes itself the leader of a new process group
  rc=0
  wait "$group" || rc=$?
  [ "$rc" = 0 ] && exit 0
  echo "Chromium install try $try of 2 failed (exit $rc, 124 = over ${limit} s)"
  stop_try "$group"
  [ "$try" = 2 ] && break
  sudo -n timeout 60 dpkg --configure -a || true # MUT-repair (apt may have been cut in the middle of an install)
  sleep "$pause"
done
echo "Chromium install failed after 2 tries."
exit 1
