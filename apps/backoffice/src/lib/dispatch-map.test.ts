import { describe, expect, it } from "vitest";
import type { ApiClient } from "./api";
import {
  FIT_MIN_SPAN,
  ZOOM_MIN_SPAN,
  ageSeconds,
  clampView,
  fetchMap,
  fetchZones,
  fitBesideControls,
  fitView,
  initialOf,
  isCovered,
  isLost,
  outlinePath,
  panView,
  placeLabels,
  project,
  spanAround,
  layoutMarkers,
  targetOf,
  toPixel,
  zoomView,
  type MapRide,
} from "./dispatch-map";

const size = { width: 600, height: 400 };
const client = (status: number, data?: unknown) =>
  ({
    GET: async () => ({ data, response: { ok: status < 300, status } }),
  }) as unknown as ApiClient;
const cut = {
  GET: async () => {
    throw new Error("cut");
  },
} as unknown as ApiClient;

describe("BO-02 DR07 the two reads of the map", () => {
  it("answers as the other dispatch reads do", async () => {
    const map = { at: "x", drivers: [] };
    expect(await fetchMap(client(200, map))).toEqual({ status: "ok", map });
    expect(await fetchZones(client(200, { items: [] }))).toEqual({ status: "ok", zones: [] });
    for (const [code, status] of [
      [401, "unauthorized"],
      [403, "forbidden"],
      [500, "unavailable"],
    ] as const) {
      expect(await fetchMap(client(code))).toEqual({ status });
      expect(await fetchZones(client(code))).toEqual({ status });
    }
    expect(await fetchMap(cut)).toEqual({ status: "unavailable" });
    expect(await fetchZones(cut)).toEqual({ status: "unavailable" });
  });
});

describe("projection and outlines", () => {
  it("is Web Mercator: east grows x, north shrinks y", () => {
    expect(project({ lng: 0, lat: 0 })).toEqual({ x: 500_000, y: 500_000 });
    const tunis = project({ lng: 10.18, lat: 36.8 });
    expect(project({ lng: 10.3, lat: 36.8 }).x).toBeGreaterThan(tunis.x);
    expect(project({ lng: 10.18, lat: 36.9 }).y).toBeLessThan(tunis.y);
  });
  it("writes one closed sub-path per ring", () => {
    const ring = [
      [0, 0],
      [0.36, 0],
      [0.36, 0.36],
      [0, 0],
    ];
    const d = outlinePath([[ring, ring], [ring]]);
    expect(d.match(/M/g)).toHaveLength(3);
    expect(d.match(/Z/g)).toHaveLength(3);
    expect(d.startsWith("M500000 500000L501000 500000L")).toBe(true);
  });
});

describe("view", () => {
  const points = [
    { x: 100, y: 100 },
    { x: 1100, y: 300 },
  ];
  it("fits the points with a margin", () => {
    const view = fitView(points, size)!;
    expect(view).toMatchObject({ x: 600, y: 200 });
    for (const p of points) {
      const pixel = toPixel(p, view, size);
      expect(pixel.x).toBeGreaterThanOrEqual(35.9);
      expect(pixel.x).toBeLessThanOrEqual(564.1);
    }
  });
  it("BO-02 DR07 fits the points left of the zoom buttons", () => {
    const view = fitBesideControls(points, size)!;
    const [west, east] = points.map((p) => toPixel(p, view, size).x);
    expect(west).toBeCloseTo(36, 5);
    expect(east).toBeCloseTo(600 - 48 - 36, 5);
  });
  it("keeps a minimum span around one point, and has none with no point", () => {
    expect(fitView([{ x: 5, y: 5 }], size)).toEqual({ x: 5, y: 5, span: FIT_MIN_SPAN });
    expect(fitView([], size)).toBeNull();
  });
  it("widens around a center until every point shows, and never narrows", () => {
    const center = { x: 0, y: 0 };
    const view = { ...center, span: spanAround(center, points, size, 10) };
    for (const p of points) expect(toPixel(p, view, size).x).toBeLessThanOrEqual(564.1);
    expect(spanAround(center, [{ x: 1, y: 1 }], size, 500)).toBe(500);
  });
  it("clamps the zoom and the pan", () => {
    const bounds = { minX: 0, minY: 0, maxX: 100, maxY: 100 };
    expect(clampView({ x: -50, y: 500, span: 1 }, bounds, 900)).toEqual({
      x: 0,
      y: 100,
      span: ZOOM_MIN_SPAN,
    });
    expect(clampView({ x: 50, y: 50, span: 9999 }, bounds, 900).span).toBe(900);
    expect(clampView({ x: 7, y: 7, span: 100 }, null, 900)).toEqual({ x: 7, y: 7, span: 100 });
  });
  it("zooms around the anchor and pans with the pointer", () => {
    const view = { x: 0, y: 0, span: 600 };
    const anchor = { x: 100, y: 50 };
    const under = { x: -200, y: -150 };
    expect(toPixel(under, view, size)).toEqual(anchor);
    const closer = zoomView(view, 2, size, anchor);
    expect(closer.span).toBe(300);
    expect(toPixel(under, closer, size)).toEqual(anchor);
    expect(zoomView(view, 2, size)).toEqual({ x: 0, y: 0, span: 300 });
    expect(toPixel(under, panView(view, 30, -10, size), size)).toEqual({ x: 130, y: 40 });
  });
});

describe("markers", () => {
  const box = { width: 328, height: 340 };
  const at = (n: number, x: number, y: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `d${String(i).padStart(2, "0")}`, x, y }));
  const apart = (places: { x: number; y: number }[], gap: number) =>
    places.forEach((p, i) =>
      places
        .slice(i + 1)
        .forEach((q) => expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThan(gap - 0.01)),
    );

  it("BO-02 DR07 draws up to four overlapping drivers side by side, near their real place", () => {
    for (const n of [1, 2, 3, 4]) {
      const { places, clusters } = layoutMarkers(at(n, 100, 100), 34, box);
      expect(clusters).toEqual([]);
      apart([...places.values()], 34);
      for (const p of places.values())
        expect(Math.hypot(p.x - 100, p.y - 100)).toBeLessThanOrEqual(51.01);
    }
    expect(layoutMarkers(at(1, 100, 100), 34, box).places.get("d00")).toEqual({ x: 100, y: 100 });
  });
  it("BO-02 DR07 makes one cluster of five or more, at their place", () => {
    for (const n of [5, 30]) {
      const { places, clusters } = layoutMarkers(at(n, 100, 100), 34, box);
      expect(places.size).toBe(0);
      expect(clusters).toHaveLength(1);
      expect(clusters[0]).toMatchObject({ x: 100, y: 100 });
      expect(clusters[0]!.ids).toHaveLength(n);
    }
  });
  it("BO-02 DR07 keeps the selected driver at his own place, the others out from under him", () => {
    for (const n of [2, 3, 4, 5, 30]) {
      const { places, clusters } = layoutMarkers(at(n, 100, 100), 34, box, "d00");
      expect(places.get("d00")).toEqual({ x: 100, y: 100 });
      apart([...places.values(), ...clusters], 34);
    }
  });
  it("BO-02 DR07 never draws a marker of the box outside it", () => {
    for (const n of [2, 4, 30]) {
      const { places, clusters } = layoutMarkers(at(n, 2, 338), 34, box);
      for (const p of [...places.values(), ...clusters]) {
        expect(p.x).toBeGreaterThanOrEqual(22);
        expect(p.y).toBeLessThanOrEqual(318);
      }
    }
  });
  it("takes the first letter of a name, Latin or Arabic", () => {
    expect(initialOf(" sami T.")).toBe("S");
    expect(initialOf("مهدي")).toBe("م");
    expect(initialOf("")).toBe("");
  });
  it("names an area only when the name fits and covers no other name", () => {
    const area = (id: string, x: number, width: number) => ({
      id,
      text: "Carthage",
      center: { x, y: 0 },
      width,
      height: 40,
    });
    expect([...placeLabels([area("small", 0, 20), area("big", 300, 200)])]).toEqual(["big"]);
    expect([...placeLabels([area("one", 0, 100), area("two", 10, 120)])]).toEqual(["two"]);
  });
});

describe("BO-02 lost positions", () => {
  const map = { at: "2026-12-18T10:00:00Z", lost_after_seconds: 300 };
  const position = {
    lat: 36.8,
    lng: 10.2,
    accuracy_m: 5,
    at: "2026-12-18T09:58:00Z",
    source: "phone" as const,
    lost: false,
  };
  it("counts the age on the server's clock, whatever the browser's says", () => {
    expect(ageSeconds(position.at, map.at, 1_000, 1_000)).toBe(120);
    expect(ageSeconds(position.at, map.at, 1_000, 61_000)).toBe(180);
    expect(ageSeconds(position.at, map.at, 61_000, 1_000)).toBe(120);
  });
  it("is lost past the delay, or when the server says so", () => {
    expect(isLost(position, map, 0, 180_000)).toBe(false);
    expect(isLost(position, map, 0, 181_000)).toBe(true);
    expect(isLost({ ...position, lost: true }, map, 0, 0)).toBe(true);
  });
});

it("a ride heads to its pickup on a pickup mission, else to its delivery", () => {
  const ride = { kind: "pickup", pickup: "P", delivery: "D" } as unknown as MapRide;
  expect(targetOf(ride)).toBe("P");
  expect(targetOf({ ...ride, kind: "delivery" })).toBe("D");
});

it("a name is covered by a marker on it, not by one beside or under it", () => {
  const label = { text: "La Marsa", center: { x: 100, y: 100 } };
  expect(isCovered(label, [{ x: 130, y: 110 }])).toBe(true);
  expect(isCovered(label, [{ x: 142, y: 100 }])).toBe(false);
  expect(isCovered(label, [{ x: 100, y: 124 }])).toBe(false);
  expect(isCovered(label, [])).toBe(false);
});
