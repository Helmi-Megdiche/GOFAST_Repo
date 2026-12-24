# Street map file (CMD-02, #163)

The map of the order form reads one file, `tunisia.pmtiles`: all of Tunisia, zoom 0 to 15, about **164 MB**. It sits on our own server; no
outside map service is called (Helmi, 24 Dec 2026).

**© OpenStreetMap contributors**, ODbL 1.0 (https://www.openstreetmap.org/copyright). The credit under the map must stay. The file is an
extract of the Protomaps basemap (schema v4). It is not in git.

## Put it on a server

1. `install -d -m 755 -o root -g root /opt/gofast/tiles`
2. `bash infra/data/tiles/build.sh /opt/gofast/tiles` (a few minutes; or build it on a PC and copy the file)
3. In the compose env file (staging: `/opt/gofast/secrets/staging.env`): `TILES_DIR=/opt/gofast/tiles`, then deploy.
4. Check: `curl -sI https://<site>/tiles/tunisia.pmtiles` answers 200 (with the staging login on staging).

On a laptop, `bash infra/data/tiles/build.sh infra/compose/tiles` is enough.

Without the file the site works: the form shows a line instead of the map, the customer picks the délégation, and an agent confirms the order
(R209), as before.

## Refresh

Run the same command again, once a month or when streets change. It replaces the file in one step; no restart. Browsers keep parts for a day.
