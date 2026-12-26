import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  MAX_LABEL_ORDERS,
  dropUnprintable,
  fetchOrderLabels,
  labelsFileName,
  pageTick,
  togglePage,
  toggleOrder,
} from "./order-labels";

const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `o${from + i}`);

describe("ZB7 BO-08 labels of the ticked orders", () => {
  it("ticks and unticks one order, never past the route's 50", () => {
    expect(MAX_LABEL_ORDERS).toBe(50);
    expect(toggleOrder(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleOrder(["a", "b"], "a")).toEqual(["b"]);
    expect(toggleOrder(ids(50), "more")).toHaveLength(50);
    expect(toggleOrder(ids(50), "o0")).toHaveLength(49);
  });

  it("tells the header whether the page is all, part or not ticked", () => {
    expect(pageTick([], ["a", "b"])).toBe("none");
    expect(pageTick(["a", "z"], ["a", "b"])).toBe("some");
    expect(pageTick(["a", "b"], ["a", "b"])).toBe("all");
    expect(pageTick(["a"], [])).toBe("none");
  });

  it("ticks the whole page up to the limit, and unticks it", () => {
    expect(togglePage(["z"], ["a", "b"])).toEqual(["z", "a", "b"]);
    expect(togglePage(["z", "a", "b"], ["a", "b"])).toEqual(["z"]);
    expect(togglePage(ids(49), ["a", "b"])).toEqual([...ids(49), "a"]);
    // Full, with part of the page ticked: the only move left is to untick it.
    expect(togglePage([...ids(49), "a"], ["a", "b"])).toEqual(ids(49));
  });

  it("drops the rows of the page that have nothing left to print, and keeps the other pages", () => {
    const rows = [
      { id: "a", printable: false },
      { id: "b", printable: true },
    ];
    expect(dropUnprintable(["a", "b", "other"], rows)).toEqual(["b", "other"]);
    const same = ["b"];
    expect(dropUnprintable(same, rows)).toBe(same);
  });

  it("names the file after the day in Tunis", () => {
    expect(labelsFileName(new Date("2026-12-10T23:30:00Z"))).toBe("etiquettes-2026-12-11.pdf");
  });

  const client = (status: number, reason: string | null, seen: Request[] = []) =>
    createApiClient({
      baseUrl: "http://test",
      fetch: async (request) => {
        seen.push(request);
        return status === 200
          ? new Response("%PDF", { status, headers: { "content-type": "application/pdf" } })
          : new Response(
              JSON.stringify({
                error: { code: "X", fields: reason ? [{ name: "order_id", reason }] : [] },
              }),
              { status, headers: { "content-type": "application/json" } },
            );
      },
    });

  it("asks for the ticked orders, repeated, in the language and the format", async () => {
    const seen: Request[] = [];
    const answer = await fetchOrderLabels(client(200, null, seen), ["a", "b"], "ar", "thermal");
    expect(answer.status).toBe("ok");
    const url = new URL(seen[0]!.url);
    expect(url.pathname).toBe("/v1/parcel-labels");
    expect(url.search).toBe("?order_id=a&order_id=b&lang=ar&format=thermal");
  });

  it.each([
    [401, null, "unauthorized"],
    [403, null, "forbidden"],
    [404, null, "notFound"],
    [409, "noParcelToLabel", "nothingToPrint"],
    [409, "busy", "unavailable"],
    [500, null, "unavailable"],
  ] as const)("answers a %i %s as %s", async (status, reason, expected) => {
    expect((await fetchOrderLabels(client(status, reason), ["a"], "fr", "a6")).status).toBe(
      expected,
    );
  });
});
