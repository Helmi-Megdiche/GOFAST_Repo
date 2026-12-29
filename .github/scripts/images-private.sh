#!/usr/bin/env bash
# The five server images must be private: whoever can pull them has the back office and the API as they run (infra/servers/README.md).
# GitHub never makes a public package private again, and a package created by a workflow of a public repository can start public. So the
# private packages are created by hand first, under a new prefix, and this script stops the workflow from creating one itself.
# Usage: images-private.sh exist|private <owner> <prefix>
#   exist   (before the push) every package answers the workflow's own login, IMAGES_USER and IMAGES_TOKEN. Exit 1 = one is missing.
#   private (before and after it) no package answers a visitor without a login. Exit 1 = one is public, or GHCR gave no clear answer.
# One line per problem on stdout. The token goes to curl on stdin, never in an argument.
set -euo pipefail

mode="$1" owner="$2" prefix="$3"
[[ "$prefix" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || { echo "IMAGE_PREFIX must be plain lowercase words joined by hyphens."; exit 1; } # MUT-prefix
registry=https://ghcr.io

ask() { # package, then "login" or nothing -> the HTTP status of its tag list, 000 without an answer
  local repo="$owner/$1" answer token
  if [ "${2:-}" = login ]; then
    answer=$(printf 'user = "%s:%s"\n' "$IMAGES_USER" "$IMAGES_TOKEN" | curl -sS --max-time 20 --retry 3 -K - "$registry/token?service=ghcr.io&scope=repository:$repo:pull" 2> /dev/null) || answer=""
  else
    answer=$(curl -sS --max-time 20 --retry 3 "$registry/token?service=ghcr.io&scope=repository:$repo:pull" 2> /dev/null) || { printf 000; return; }
  fi
  token=$(jq -r '.token // empty' <<< "$answer" 2> /dev/null) || token=""
  # GHCR refuses a visitor the token itself: UNAUTHORIZED when the package is private, DENIED when it is missing (seen 29 Dec 2026).
  if [ -z "$token" ]; then
    if jq -e '.errors[0].code | . == "DENIED" or . == "UNAUTHORIZED"' <<< "$answer" > /dev/null 2>&1; then printf 403; else printf 000; fi # MUT-refusal
    return
  fi
  printf 'header = "Authorization: Bearer %s"\n' "$token" \
    | curl -s -o /dev/null -w '%{http_code}' --max-time 20 --retry 3 -K - "$registry/v2/$repo/tags/list?n=1" 2> /dev/null || true
}

bad=0
for name in api web caddy backoffice driver; do
  package="$prefix-$name"
  if [ "$mode" = exist ]; then
    status=$(ask "$package" login)
    [ "$status" = 200 ] || { echo "$package: the workflow cannot read it (answer $status). Create it by hand, private, and give this repository Write on it."; bad=1; } # MUT-exist
  else
    status=$(ask "$package")
    case "$status" in
      401 | 403 | 404) ;;
      200) echo "$package: anyone can download it."; bad=1 ;; # MUT-public
      *) echo "$package: GHCR gave no clear answer ($status), so it does not count as private."; bad=1 ;; # MUT-unclear
    esac
  fi
done
exit "$bad"
