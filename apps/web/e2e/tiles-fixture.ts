import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";

/** A small cut of the centre of Tunis (zooms 13 to 15), © OpenStreetMap contributors, ODbL. */
// From this file, not the working directory: the client app's e2e reads it too.
const TILES = fs.readFileSync(path.join(__dirname, "fixtures/tunis-centre.pmtiles"));
/** In the fixture, on Avenue Habib Bourguiba's quarter. */
export const CENTRE = { x: 10.1805, y: 36.7988 };

/** The tile file answered with Range, as Caddy does; 404 without `present`. */
export async function routeTiles(page: Page, present = true) {
  await page.route("**/tiles/tunisia.pmtiles", (route) => {
    if (!present) return route.fulfill({ status: 404, body: "Not found" });
    const range = /bytes=(\d+)-(\d+)/.exec(route.request().headers().range ?? "");
    const from = range ? Number(range[1]) : 0;
    const to = range ? Math.min(Number(range[2]), TILES.length - 1) : TILES.length - 1;
    return route.fulfill({
      status: range ? 206 : 200,
      body: TILES.subarray(from, to + 1),
      headers: {
        "content-type": "application/octet-stream",
        "accept-ranges": "bytes",
        ...(range ? { "content-range": `bytes ${from}-${to}/${TILES.length}` } : {}),
      },
    });
  });
}
