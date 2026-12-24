# Address search data (CMD-02, #163)

The order form suggests places while the customer types. The API asks our own [Photon](https://github.com/komoot/photon) server (compose
service `search`); no outside provider gets the text.

**© OpenStreetMap contributors**, ODbL 1.0 (https://www.openstreetmap.org/copyright). The credit beside the suggestions must stay. The data is
not in git.

Without it (no `ADDRESS_SEARCH_URL`, or the server down) the form works as before: the customer types the address and picks the délégation or
the map pin.

## What it needs

- Building (measured once on 4 cores with the 112 MB Tunisia file): 8 minutes. Nominatim used about 2 GB of memory; the Java steps may take
  2 GB of heap each, so plan 4 GB free. Disk: up to 400 MB in the output folder, 1.8 GB in the Nominatim container while it runs, and the two
  images (about 2 GB). The file is 112 MB, the dump 69 MB, the finished data 48 MB.
- Serving: the container is limited to 1 GB of memory (Java heap 512 MB); it used about 300 MB just started.
- Docker, `curl`, `sha256sum`, Linux, and access to download.geofabrik.de, github.com and Docker Hub.

## Put it on a server

1. `install -d -m 755 /opt/gofast/search`
2. `bash infra/data/search/build.sh /opt/gofast/search` (on a busy production server, rather build on another machine and copy the folder,
   keeping the owner 10001 of `db-*`: `rsync -a --numeric-ids`).
3. In the compose env file (staging: `/opt/gofast/secrets/staging.env`): `COMPOSE_PROFILES=search`, `SEARCH_DIR=/opt/gofast/search`,
   `ADDRESS_SEARCH_URL=http://search:2322`, then deploy. A deploy waits for every started service: with the profile on and no data, it fails.
4. Check: `docker compose ... ps search` says healthy.

On a laptop: `bash infra/data/search/build.sh infra/compose/search`, then `COMPOSE_PROFILES=setup,search` and
`ADDRESS_SEARCH_URL=http://search:2322` in the env file.

`PBF_SOURCE` is another URL or a local `.osm.pbf` file.

## Refresh

Once a month, run the same command, then restart the service: `docker compose ... restart search`. The script builds into a new folder
`db-<date>` and moves the link `current` to it in one step; the running server keeps its old folder until the restart. Older folders
stay (about 50 MB each): remove them by hand after the restart.

The data folder is writable by the service (user 10001): the OpenSearch inside Photon writes its locks and state there. The rest of the
container is read-only.
