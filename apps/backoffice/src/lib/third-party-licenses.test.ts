import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** CMD-02: the street map's libraries ship with their notices. In brand/: proxy.ts lets no other file through. */
describe("third-party licence notice", () => {
  const notice = readFileSync("public/brand/third-party-licenses.txt", "utf8");

  it("carries the text of MapLibre", () => {
    const licence = readFileSync(
      "../../packages/ui/node_modules/maplibre-gl/LICENSE.txt",
      "utf8",
    ).trim();
    expect(notice).toContain(licence);
  });

  // The package ships no licence file.
  it("carries the PMTiles notice", () => {
    expect(notice).toContain("PMTiles (npm package pmtiles)");
    expect(notice).toContain("BSD 3-Clause License");
  });
});
