import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";

/** A small cut of the centre of Tunis (zooms 13 to 15), © OpenStreetMap contributors, ODbL. */
// In this package, not in an app: the image of one app is built without the other apps' packages. By the working directory (an app's own):
// Playwright loads this file as CommonJS for one app and as ESM for another.
const TILES = fs.readFileSync(path.resolve("../../packages/config/e2e/tunis-centre.pmtiles"));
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
