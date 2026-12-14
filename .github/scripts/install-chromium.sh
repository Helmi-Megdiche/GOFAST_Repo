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

# GH-207: apt settings for both tries, written once. Seen on runners: a mirror that stalls mid-download (try 1 cut
# at 300 s), the leftover apt of try 1 still holding the lock (try 2 fails at once), and packages.microsoft.com
# answering 403 to `apt-get update`. A failure here is logged and the install still runs.
apt_conf="${APT_CONF_DIR:-/etc/apt/apt.conf.d}"
apt_sources="${APT_SOURCES_DIR:-/etc/apt/sources.list.d}"
prepare_apt() {
  {
    echo 'Acquire::http::Timeout "30";'   # MUT-stall (a stalled connection fails after 30 s...)
    echo 'Acquire::https::Timeout "30";'
    echo 'Acquire::Retries "3";'          # MUT-retries (...and is tried again)
    echo 'DPkg::Lock::Timeout "240";'     # MUT-lock (wait for a leftover apt, below the 300 s of a try)
  } | sudo -n tee "$apt_conf/99-gofast-ci" > /dev/null || echo "apt settings not written"
  # Nothing is installed from Microsoft's repository; its list is set aside (renamed, so apt ignores it), not deleted.
  local f
  for f in "$apt_sources"/*.list "$apt_sources"/*.sources; do
    [ -f "$f" ] && grep -q 'packages\.microsoft\.com' "$f" && { sudo -n mv "$f" "$f.off" || true; } # MUT-source
  done
  return 0
}
prepare_apt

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
