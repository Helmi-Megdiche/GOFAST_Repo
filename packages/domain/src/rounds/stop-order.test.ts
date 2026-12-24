import { describe, expect, it } from "vitest";
import { suggestStopOrder, type StopToOrder } from "./stop-order";

const stop = (key: string, over: Partial<StopToOrder> = {}): StopToOrder => ({
  key,
  windowStart: null,
  windowEnd: null,
  point: null,
  fixed: false,
  ...over,
});
const at = (lat: number, lng = 10) => ({ lat, lng });
const keys = (stops: StopToOrder[]) => suggestStopOrder(stops).map((s) => s.key);
const w = (from: string, to: string) => ({
  windowStart: `2026-12-24T${from}:00Z`,
  windowEnd: `2026-12-24T${to}:00Z`,
});

describe("BO-15 A07 suggestStopOrder", () => {
  it("keeps fixed stops first, in their order", () => {
    expect(
      keys([
        stop("a", w("08:00", "09:00")),
        stop("b", { fixed: true, ...w("14:00", "16:00") }),
        stop("c", { fixed: true }),
      ]),
    ).toEqual(["b", "c", "a"]);
  });

  it("takes the windows by their end, no window last", () => {
    expect(
      keys([stop("none"), stop("late", w("12:00", "14:00")), stop("soon", w("08:00", "10:00"))]),
    ).toEqual(["soon", "late", "none"]);
  });

  it("goes to the nearest inside one window, from the last placed point", () => {
    const same = w("08:00", "10:00");
    expect(
      keys([
        stop("done", { fixed: true, point: at(36.9) }),
        stop("far", { ...same, point: at(36.5) }),
        stop("near", { ...same, point: at(36.88) }),
        stop("middle", { ...same, point: at(36.7) }),
      ]),
    ).toEqual(["done", "near", "middle", "far"]);
  });

  it("starts from the first listed stop of the group when nothing is placed", () => {
    expect(
      keys([
        stop("first", { point: at(36.5) }),
        stop("far", { point: at(36.9) }),
        stop("near", { point: at(36.55) }),
      ]),
    ).toEqual(["first", "near", "far"]);
  });

  it("puts a stop with no point at the end of its group", () => {
    const early = w("08:00", "10:00");
    expect(
      keys([
        stop("lost", early),
        stop("here", { ...early, point: at(36.8) }),
        stop("later", w("10:00", "12:00")),
      ]),
    ).toEqual(["here", "lost", "later"]);
  });

  it("keeps the given order on ties", () => {
    expect(keys([stop("a", { point: at(36.8) }), stop("b", { point: at(36.8) })])).toEqual([
      "a",
      "b",
    ]);
    expect(keys([stop("b"), stop("a")])).toEqual(["b", "a"]);
  });
});
