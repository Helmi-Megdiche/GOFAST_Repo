#!/usr/bin/env bash
# CMD-02 (#163): builds tunisia.pmtiles, the street map of the order form, by cutting Tunisia out of the Protomaps world file.
# Only the wanted parts are downloaded (about 170 MB). Needs the `pmtiles` command (https://github.com/protomaps/go-pmtiles).
# Run: bash infra/data/tiles/build.sh <output folder>
# TILES_SOURCE: another world file, for example a daily build https://build.protomaps.com/<yyyymmdd>.pmtiles (kept a few days).
set -euo pipefail
OUT="${1:?usage: build.sh <output folder>}"
SOURCE="${TILES_SOURCE:-https://s3.us-west-2.amazonaws.com/us-west-2.opendata.source.coop/protomaps/openstreetmap/v4.pmtiles}"
command -v pmtiles >/dev/null || { echo "pmtiles is not installed: https://github.com/protomaps/go-pmtiles/releases"; exit 1; }
new="$OUT/tunisia.pmtiles.new"
trap 'rm -f "$new"' EXIT
# The box of Tunisia, the same as TUNISIA_BOUNDS in packages/domain/src/address/pin.ts. Zoom 15 has every street and building.
pmtiles extract "$SOURCE" "$new" --bbox=7.4,30.2,11.7,37.6 --maxzoom=15
pmtiles verify "$new"
chmod 644 "$new"
# In one step: a visitor never reads half a file.
mv "$new" "$OUT/tunisia.pmtiles"
ls -l "$OUT/tunisia.pmtiles"
