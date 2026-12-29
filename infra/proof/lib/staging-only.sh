#!/usr/bin/env bash
# Staging-only guard (H1, #235). SOURCED by every proof script, then called with the target host the script was given:
#   . "$(dirname "$0")/../lib/staging-only.sh"; staging_only_guard "$target"
# Refuses (exit 2, one-line reason on stderr, nothing else done) unless ALL of these hold:
#   GOFAST_ENV=staging; STAGING_DOMAIN and STAGING_HOST are set; the target equals STAGING_DOMAIN;
#   STAGING_DOMAIN resolves (getent ahosts) to STAGING_HOST and to nothing else; a name in .tn
#   has the label "staging" (staging.<name>.tn, driver.staging.<name>.tn): every other .tn name is production (Helmi, 29 Dec 2026). There is no default target and no host name in the repo.
# The reasons never print a host name or an address.
# Second argument "local" (scripts that run ON the staging host: backup, restore test): STAGING_HOST must also be an
# address of this machine (`ip -o addr`). Without it, a copy of restic.env on another machine would pass.

# production_name <lowercase name>: true for every .tn name that is not under staging.<name>.tn.
production_name() {
  [[ "$1" == *.tn || "$1" == tn ]] || return 1
  [[ ! "$1" =~ (^|\.)staging\.([a-z0-9-]+\.)+tn$ ]] # MUT-tnstaging
}

staging_only_guard() {
  local target="${1:-}" mode="${2:-}" domain host addr n=0 why="" out here=0
  domain=$(printf '%s' "${STAGING_DOMAIN:-}" | tr '[:upper:]' '[:lower:]'); domain=${domain%.}
  target=$(printf '%s' "$target" | tr '[:upper:]' '[:lower:]'); target=${target%.}
  host="${STAGING_HOST:-}"
  if [ "${GOFAST_ENV:-}" != staging ]; then why="GOFAST_ENV is not staging" # MUT-env
  elif [ -z "$domain" ] || [ -z "$host" ]; then why="STAGING_DOMAIN or STAGING_HOST is not set" # MUT-unset
  elif [[ ! "$domain" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]]; then why="STAGING_DOMAIN is not a plain host name"
  elif [ -z "$target" ]; then why="no target host given"
  elif [ "$target" != "$domain" ]; then why="the target is not STAGING_DOMAIN" # MUT-target
  elif production_name "$domain"; then why="a .tn name outside staging.<name>.tn is production, refused" # MUT-tn
  else
    out=$(getent ahosts "$domain" 2>/dev/null) || out=""
    while read -r addr _; do
      [ -n "$addr" ] || continue
      n=$((n+1))
      [ "$addr" = "$host" ] || why="STAGING_DOMAIN resolves to an address that is not STAGING_HOST" # MUT-resolve
    done <<< "$out"
    [ "$n" -gt 0 ] || why="STAGING_DOMAIN does not resolve" # MUT-noresolve
  fi
  if [ -z "$why" ] && [ "$mode" = local ]; then # MUT-local
    while read -r addr; do
      [ "$addr" != "$host" ] || here=1
    done < <(ip -o addr 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "inet" || $i == "inet6") { split($(i + 1), p, "/"); print p[1] }}')
    [ "$here" = 1 ] || why="STAGING_HOST is not an address of this machine"
  fi
  if [ -n "$why" ]; then
    echo "staging-only: refused: $why" >&2
    exit 2
  fi
  return 0
}
