import { beforeEach, describe, expect, it, vi } from "vitest";
import { streetStyle } from "./style";
import { hasTiles, resetTiles, setTilesOrigin, tilesUrl } from "./tiles";

// CMD-02 (GH-163): no map without the tile file.
const answer = (body: string, status = 206) => new Response(body, { status });

beforeEach(() => resetTiles());

describe("the tile file probe", () => {
  it("reads the first 127 bytes once and shares the answer", async () => {
    const fetcher = vi.fn(async () => answer("PMTiles\u0003"));
    expect(await Promise.all([hasTiles(fetcher), hasTiles(fetcher)])).toEqual([true, true]);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith("/tiles/tunisia.pmtiles", {
      headers: { Range: "bytes=0-126" },
    });
  });

  it.each([
    ["no file", () => answer("Not found", 404)],
    ["another file", () => answer("<!DOCTYPE html>", 200)],
  ])("is false for %s, and asks again later", async (_, first) => {
    expect(await hasTiles(async () => first())).toBe(false);
    expect(await hasTiles(async () => answer("PMTiles"))).toBe(true);
  });

  it("lets go of an answer it does not read, so the request ends", async () => {
    const response = answer("Not found", 404);
    const cancel = vi.spyOn(response.body!, "cancel");
    await hasTiles(async () => response);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("is false when the request fails", async () => {
    expect(await hasTiles(async () => Promise.reject(new Error("cut")))).toBe(false);
  });
});

describe("APP-03 the tile file's origin", () => {
  it("is the page's own until the app names a server, for the probe and the style", async () => {
    const source = () => streetStyle(() => "", "fr", "https://site.test").sources.base;
    expect(tilesUrl()).toBe("/tiles/tunisia.pmtiles");
    expect(source()).toMatchObject({ url: "pmtiles://https://site.test/tiles/tunisia.pmtiles" });
    setTilesOrigin("https://api.test");
    const fetcher = vi.fn(async () => answer("PMTiles"));
    await hasTiles(fetcher);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith("https://api.test/tiles/tunisia.pmtiles", {
      headers: { Range: "bytes=0-126" },
    });
    expect(source()).toMatchObject({ url: "pmtiles://https://api.test/tiles/tunisia.pmtiles" });
  });
});
