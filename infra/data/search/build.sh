#!/usr/bin/env bash
# CMD-02 (#163): builds the data of the address search (our own Photon server) from the OpenStreetMap extract of Tunisia: a throwaway
# Nominatim imports it, Photon dumps that database and imports the dump. Needs Docker, curl and sha256sum. Linux.
# Run: bash infra/data/search/build.sh <output folder>
# PBF_SOURCE: a URL or a local .osm.pbf file. BUILD_NAME: the name of the throwaway container.
set -euo pipefail
OUT="${1:?usage: build.sh <output folder>}"
SOURCE="${PBF_SOURCE:-https://download.geofabrik.de/africa/tunisia-latest.osm.pbf}"
NAME="${BUILD_NAME:-gofast-search-build}"
NOMINATIM=mediagis/nominatim@sha256:3c49ad9443baab1f1ea13a6b1355fa377ae5fb0874dc328cba9b97a0ca7914bb # 5.2
JRE=eclipse-temurin@sha256:29a28010cbba870b62ada5c495c258393aef8476c9ba886059de4901024bbd6b # 21-jre
JAR_URL=https://github.com/komoot/photon/releases/download/1.3.0/photon-1.3.0.jar
JAR_SHA=a89707c0045e4807b2a1180e132e68e108d998709f48b6c94b98a6e281f571a5
# The user of the `search` service in infra/compose/compose.yaml: it writes into the data.
OWNER=10001:10001

command -v docker >/dev/null || { echo "docker is not installed"; exit 1; }
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
chmod 755 "$OUT"
if docker inspect "$NAME" >/dev/null 2>&1; then echo "a container named $NAME exists: another build is running, or remove it"; exit 1; fi
work="$(mktemp -d "$OUT/.build.XXXXXX")"
db="db-$(date +%Y%m%d%H%M%S)"
done_=0
# Containers write as other users, so a container removes too. Only the folders this script makes can be named.
remove() {
  case "$1" in
    .build.?* | db-?*) docker run --rm -v "$OUT:/out" "$JRE" rm -rf -- "/out/$1" ;;
    *) echo "not removing '$1'"; return 1 ;;
  esac
}
cleanup() {
  docker rm -f -v "$NAME" "$NAME-java" >/dev/null 2>&1 || true
  remove "$(basename "$work")" || true
  [ "$done_" = 1 ] || remove "$db" || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM
java_run() { docker run --rm --name "$NAME-java" -v "$OUT:/out" "$@"; }

echo "1/5 photon.jar"
if ! echo "$JAR_SHA  $OUT/photon.jar" | sha256sum -c --status 2>/dev/null; then
  curl -fsSL -o "$work/photon.jar" "$JAR_URL"
  echo "$JAR_SHA  $work/photon.jar" | sha256sum -c --quiet
  chmod 644 "$work/photon.jar"
  mv "$work/photon.jar" "$OUT/photon.jar"
fi

echo "2/5 map file"
case "$SOURCE" in
  http://* | https://*) curl -fsSL -o "$work/tunisia.osm.pbf" "$SOURCE" ;;
  *) cp "$SOURCE" "$work/tunisia.osm.pbf" ;;
esac
chmod 755 "$work"
chmod 644 "$work/tunisia.osm.pbf"

echo "3/5 Nominatim import (the long step)"
password="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
docker run -d --name "$NAME" --shm-size=1g -e PBF_PATH=/data/tunisia.osm.pbf -e FREEZE=true -e NOMINATIM_PASSWORD="$password" \
  -e THREADS="$(nproc)" -e POSTGRES_SHARED_BUFFERS=512MB -e POSTGRES_MAINTENANCE_WORK_MEM=1GB -e POSTGRES_AUTOVACUUM_WORK_MEM=512MB \
  -e POSTGRES_EFFECTIVE_CACHE_SIZE=2GB -v "$work/tunisia.osm.pbf:/data/tunisia.osm.pbf:ro" "$NOMINATIM" >/dev/null
# It answers once the import is over. Two hours at most.
ready=0
for _ in $(seq 1440); do
  if docker exec "$NAME" curl -fs -o /dev/null http://127.0.0.1:8080/status 2>/dev/null; then ready=1; break; fi
  [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = true ] || break
  sleep 5
done
[ "$ready" = 1 ] || { docker logs --tail 30 "$NAME"; echo "Nominatim did not finish its import"; exit 1; }

echo "4/5 dump"
java_run --network "container:$NAME" "$JRE" java -Xmx2g -jar /out/photon.jar dump-nominatim-db \
  -export-file "/out/$(basename "$work")/tn.jsonl" -user nominatim -password "$password" -country-codes tn -languages fr,ar,en \
  -extra-tags ALL >"$work/dump.log" 2>&1 || { tail -30 "$work/dump.log"; exit 1; }
docker stop "$NAME" >/dev/null

echo "5/5 Photon import"
java_run "$JRE" sh -c 'java -Xmx2g -jar /out/photon.jar import -import-file "/out/$1/tn.jsonl" -data-dir "/out/$2" -languages fr,ar,en \
  >"/out/$1/import.log" 2>&1 || { tail -30 "/out/$1/import.log"; exit 1; }
  test -d "/out/$2/photon_data" && chown -R "$3" "/out/$2"' sh "$(basename "$work")" "$db" "$OWNER"

# In one step: `current` points at the old data or at the new, never at half of one. The running server keeps the old folder until its
# restart, so that one stays; older ones go.
previous="$(readlink "$OUT/current" || true)"
ln -s "$db" "$work/current"
mv -T "$work/current" "$OUT/current"
done_=1
for dir in "$OUT"/db-*; do
  name="$(basename "$dir")"
  if [ "$name" != "$db" ] && [ "$name" != "$previous" ]; then remove "$name"; fi
done
echo "done: $OUT/current -> $db. Restart the service to use it: docker compose ... restart search"
du -sh "$OUT/$db"
