import { beforeEach, describe, expect, it, vi } from "vitest";
import { hasTiles, resetTiles } from "./tiles";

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
