#!/usr/bin/env bash
# Chromium for Playwright and the Ubuntu packages it needs, without the Ubuntu mirror on a normal run (CI4).
# Used by .github/actions/chromium. Run from the app folder.
#   install-chromium.sh plan     writes `version`, `packages` (their hash) and `debs` (their folder) to $GITHUB_OUTPUT
#   install-chromium.sh install  installs the browser and the packages, from the cache when it holds them
# Tested, with broken copies that must fail, by .github/scripts/install-chromium.test.sh.
#
# Why: on 23 Dec 2026 the mirror of GitHub's runners (azure.archive.ubuntu.com) served some jobs at 60 to 300 kB/s
# instead of 10 MB/s. It never stalled, so no apt timeout fired, and 13 + 23 MB took up to 8 minutes. The runner image
# already has every library: only font packages are missing, and those never change. So their .deb files are cached.
set -uo pipefail

# Worst case, everything slow and a bad cache entry: 2 x 80 + 3 x 100 + 2 x 50 = 560 s, under the 600 s of the step in ci.yml.
limit="${TRY_SECONDS:-90}"              # per try of the packages
browser_limit="${BROWSER_SECONDS:-70}" # per try of the browser
install_limit=40                       # the install itself, normally 10 s
grace="${GRACE_SECONDS:-10}"
debs="${DEBS_DIR:-$HOME/.cache/gofast-chromium-debs}"
mirrors="${APT_MIRRORS:-/etc/apt/apt-mirrors.txt}"
apt_conf="${APT_CONF_DIR:-/etc/apt/apt.conf.d}"
apt_sources="${APT_SOURCES_DIR:-/etc/apt/sources.list.d}"

# The packages Playwright asks for that this machine does not have, one per line. Playwright has no command that prints
# its list, but its dry run hands it to `apt-get install -s`: an apt-get of ours, first in the PATH, writes it down.
missing_packages() {
  local dir wanted p
  dir=$(mktemp -d)
  # shellcheck disable=SC2016  # expanded by the fake apt-get, not here
  printf '%s\n' '#!/bin/sh' 'printf "%s\n" "$@" > "$APT_ARGS"' > "$dir/apt-get"
  chmod +x "$dir/apt-get"
  APT_ARGS="$dir/args" PATH="$dir:$PATH" pnpm exec playwright install-deps --dry-run chromium > "$dir/out" 2>&1
  wanted=$(grep -E '^[a-z0-9][a-z0-9.+-]+$' "$dir/args" 2> /dev/null | grep -vx install | sort -u)
  if [ -z "$wanted" ]; then # MUT-nolist
    echo "Playwright's package list could not be read; its dry run said:" >&2
    cat "$dir/out" >&2
    return 1
  fi
  rm -rf "$dir"
  for p in $wanted; do
    [ "$(dpkg-query -W -f '${db:Status-Status}' "$p" 2> /dev/null)" = installed ] || echo "$p" # MUT-installed
  done
}

plan() {
  local list version
  list=$(missing_packages) || return 1
  version=$(pnpm exec playwright --version | awk '{print $2}')
  [ -n "$version" ] || { echo "No Playwright version." >&2; return 1; }
  echo "Playwright $version; packages this runner does not have: ${list//$'\n'/ }"
  {
    echo "version=$version"
    echo "packages=$(sha256sum <<< "$list" | cut -c1-16)" # the cache key changes when the list does
    echo "debs=$debs"
  } >> "$GITHUB_OUTPUT"
}

install_browser() { # does nothing, without network, when the cache holds this version
  local try
  for try in 1 2; do # MUT-browser-retry
    timeout -k "$grace" "$browser_limit" pnpm exec playwright install chromium && return 0 # MUT-browser-limit
    echo "Chromium download, try $try of 2: failed"
  done
  return 1
}

prepare_apt() {
  {
    echo 'Acquire::http::Timeout "15";'
    echo 'Acquire::https::Timeout "15";'
    echo 'Acquire::Retries "3";'
    echo 'Acquire::Languages "none";'
    echo 'DPkg::Lock::Timeout "60";'
  } | sudo -n tee "$apt_conf/99-gofast-ci" > /dev/null || echo "apt settings not written"
  # GH-207: packages.microsoft.com sometimes answers 403 to `apt-get update`, and nothing is installed from it. Its list
  # is set aside (renamed, so apt ignores it), not deleted.
  local f
  for f in "$apt_sources"/*.list "$apt_sources"/*.sources; do
    [ -f "$f" ] && grep -q 'packages\.microsoft\.com' "$f" && { sudo -n mv "$f" "$f.off" || true; } # MUT-source
  done
  return 0
}

# `timeout` runs as root, under sudo: it can stop apt-get and its downloads itself. From outside, sudo does not pass the
# signal on, and the apt-get left behind keeps the lock (this failed a back-office shard on 23 Dec 2026).
apt_limited() { sudo -n timeout -k "$grace" "$1" apt-get "${@:2}"; } # MUT-limit

# Downloads only, so a cut never lands in the middle of an install. A later try goes on from what is already there.
download() { # packages
  local try end left
  mkdir -p "$debs/partial"
  prepare_apt
  for try in 1 2 3; do # MUT-retry
    if [ "$try" = 2 ] && [ -n "$(sed -n 2p "$mirrors" 2> /dev/null)" ]; then # MUT-mirror
      echo "The first mirror is slow or down; using the next one: $(sed -n 2p "$mirrors")"
      sudo -n sed -i 1d "$mirrors"
    fi
    echo "Package download, try $try of 3 (at most $limit s)"
    end=$((SECONDS + limit))
    if apt_limited "$limit" update && left=$((end - SECONDS)) && [ "$left" -gt 0 ] \
      && apt_limited "$left" install -y --no-install-recommends --download-only \
        -o "Dir::Cache::archives=$debs" "$@"; then
      sudo -n rm -rf "$debs/partial" "$debs/lock" # root's, the cache could not read them
      return 0
    fi
  done
  return 1
}

# No network: apt is given no package source, so all it can use is these files. It checks each file and every dependency
# before it touches the system.
install_debs() {
  compgen -G "$debs/*.deb" > /dev/null || return 1
  apt_limited "$install_limit" install -y --no-install-recommends \
    -o Dir::Etc::sourcelist=/dev/null -o Dir::Etc::sourceparts=/dev/null "$debs"/*.deb
}

install() {
  local list left
  install_browser || { echo "::error::Chromium could not be downloaded."; return 1; }
  list=$(missing_packages) || return 1
  [ -n "$list" ] || { echo "Every package is already there."; return 0; }
  if [ "${CACHE_HIT-}" = true ]; then # MUT-cache
    install_debs && left=$(missing_packages) && [ -z "$left" ] && { echo "Packages installed from the cache."; return 0; }
    echo "::warning::The cached Chromium packages are not usable, downloading them. If this comes back, raise v1 in the key of .github/actions/chromium/action.yml."
    sudo -n rm -rf "$debs" # MUT-wipe
  fi
  # shellcheck disable=SC2086  # one word per package
  download $list || { echo "::error::The Ubuntu packages of Chromium could not be downloaded in 3 tries."; return 1; }
  install_debs || return 1
  list=$(missing_packages) || return 1
  [ -z "$list" ] || { echo "::error::Still missing after the install: ${list//$'\n'/ }"; return 1; } # MUT-verify
  echo "Packages downloaded and installed."
}

case "${1-}" in
  plan) plan ;;
  install) install ;;
  *) echo "usage: install-chromium.sh plan|install" >&2; exit 2 ;;
esac
