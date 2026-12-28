#!/usr/bin/env bash
# Tests where.sh with a fake docker: `exec -T <service> <command>` runs the command here, /sourcemaps being a folder of this test.
# shellcheck disable=SC2015 # ok() and bad() cannot fail
set -uo pipefail
cd "$(dirname "$0")" || exit 1
fail=0
ok()  { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin" "$tmp/sourcemaps"
: >"$tmp/env"
cat >"$tmp/bin/docker" <<'FAKE'
#!/usr/bin/env bash
while [ "$1" != -T ]; do shift; done
echo "$2 $3" >>"$MAPS/../calls"
shift 2
args=()
for a in "$@"; do args+=("${a/#\/sourcemaps/$MAPS}"); done
exec "${args[@]}"
FAKE
chmod +x "$tmp/bin/docker"
# Line 1, column 1 of 0abc.js is line 3, column 5 of src/price.ts.
echo '{"version":3,"sources":["turbopack:///[project]/apps/web/src/price.ts"],"names":["total"],"mappings":"AAEIA"}' >"$tmp/sourcemaps/0abc.js.map"

where() { MAPS="$tmp/sourcemaps" PATH="$tmp/bin:$PATH" bash where.sh "$tmp/env" "$@" 2>&1; }

check() { # label, expected, arguments
  local label=$1 want=$2 got
  shift 2
  got=$(where "$@")
  [ "$got" = "$want" ] && ok "$label" || bad "$label: got $got"
}

check "a frame is resolved" "0abc.js:1:1 -> apps/web/src/price.ts:3:5 (total)" web n@0abc.js:1:1
check "a frame with no function name" "0abc.js:1:9 -> apps/web/src/price.ts:3:5 (total)" web @0abc.js:1:9
check "a file that is not in the image" "gone.js:1:1 -> not in this release" driver a@gone.js:1:1

: >"$tmp/calls"
for frame in 'a@../../etc/passwd:1:1' "a@x.js:1:1; touch $tmp/pwned" "a\$(touch $tmp/pwned)@x.js:1:1" 'a@x.js:1'; do
  out=$(where web "$frame")
  [ $? = 2 ] && [[ $out == "where.sh: not a frame:"* ]] && ok "refused: $frame" || bad "not refused: $frame: $out"
done
[ ! -e "$tmp/pwned" ] && ok "nothing of a frame is run" || bad "a frame was run"
grep -qv ' test$' "$tmp/calls" && bad "a refused frame reached a container" || ok "a refused frame reaches no container"
where api a@0abc.js:1:1 >/dev/null
[ $? = 2 ] && ok "only web, backoffice and driver" || bad "another service was taken"
exit $fail
