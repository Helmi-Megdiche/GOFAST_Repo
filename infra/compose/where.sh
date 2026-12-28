#!/usr/bin/env bash
# #32: where in the source an error of the tracker happened.
#   bash where.sh <env file> <web|backoffice|driver> <frame> [frame...]     # frames as the tracker prints them: fn@file.js:1:2345
# Reads the file's source map from /sourcemaps of the running container and resolves it in the api container (the server has no node).
# `web` and `backoffice` hold the frames of their browser and of their server.
set -uo pipefail
export LC_ALL=C

usage() { echo "usage: bash where.sh <env file> <web|backoffice|driver> <fn@file.js:line:column>..." >&2; exit 2; }
[ $# -ge 3 ] || usage
envfile=$1 app=$2
shift 2
[ -f "$envfile" ] || { echo "where.sh: no env file $envfile" >&2; exit 2; }
case $app in web | backoffice | driver) ;; *) usage ;; esac

dc=(docker compose -f "$(dirname "$0")/compose.yaml" --env-file "$envfile")
"${dc[@]}" exec -T "$app" test -d /sourcemaps </dev/null ||
  { echo "where.sh: no /sourcemaps in a running $app container" >&2; exit 1; }

# The map comes on stdin; file, line, column and function name are arguments, never part of the program.
# shellcheck disable=SC2016 # $ is JavaScript here
js='
const { SourceMap } = require("node:module");
const [frame, file, line, column, fn] = process.argv.slice(1);
const map = new SourceMap(JSON.parse(require("node:fs").readFileSync(0, "utf8")));
const found = map.findEntry(line - 1, column - 1);
if (!found.originalSource) console.log(`${file}:${line}:${column} -> no source there`);
else {
  const source = found.originalSource.replace(/^turbopack:\/\/\/\[project\]\/|^(\.\.\/)+/, "");
  const name = found.name || fn;
  console.log(`${file}:${line}:${column} -> ${source}:${found.originalLine + 1}:${found.originalColumn + 1}${name ? ` (${name})` : ""}`);
}
'

# A frame is text that anyone could have sent: only this shape goes on.
shape='^([[:alnum:]_$.]*)@([[:alnum:]_.~-]+):([0-9]+):([0-9]+)$'
status=0
for frame in "$@"; do
  if ! [[ $frame =~ $shape ]]; then
    printf 'where.sh: not a frame: %q\n' "$frame" >&2
    status=2
    continue
  fi
  fn=${BASH_REMATCH[1]} file=${BASH_REMATCH[2]} line=${BASH_REMATCH[3]} column=${BASH_REMATCH[4]}
  if ! map=$("${dc[@]}" exec -T "$app" cat "/sourcemaps/$file.map" </dev/null 2>/dev/null); then
    echo "$file:$line:$column -> not in this release"
    continue
  fi
  printf '%s' "$map" | "${dc[@]}" exec -T api node -e "$js" -- "$frame" "$file" "$line" "$column" "$fn" || status=1
done
exit "$status"
