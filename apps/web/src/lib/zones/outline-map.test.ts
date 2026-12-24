import { describe, expect, it } from "vitest";
import { boundsOf, centroidOf, mapFrame, pathOf, type Outline } from "./outline-map";

/** A square of side `size` degrees at (lng, lat), as a one-polygon MultiPolygon. */
const square = (lng: number, lat: number, size: number): Outline => [
  [
    [
      [lng, lat],
      [lng + size, lat],
      [lng + size, lat + size],
      [lng, lat + size],
      [lng, lat],
    ],
  ],
];

describe("FE-10 the zones map projection", () => {
  it("FE-10 bounds hold every outline and skip the null ones", () => {
    expect(boundsOf([square(10, 36, 1), null, square(12, 34, 1)])).toEqual({
      minLng: 10,
      maxLng: 13,
      minLat: 34,
      maxLat: 37,
    });
    expect(boundsOf([null, []])).toBeNull();
    expect(boundsOf([])).toBeNull();
  });

  it("FE-10 north is up, east is right, and longitude shrinks by cos(mean latitude)", () => {
    // At 60°, one degree of longitude is half a degree of latitude.
    const frame = mapFrame({ minLng: 0, maxLng: 2, minLat: 59.5, maxLat: 60.5 }, 1, 0);
    const [west, south] = frame.point([0, 59.5]);
    const [east, north] = frame.point([2, 60.5]);
    expect(north).toBeLessThan(south);
    expect(east - west).toBeCloseTo(south - north, 6);
  });

  it("FE-10 the frame keeps the asked ratio and centres the data inside the margin", () => {
    const frame = mapFrame({ minLng: 0, maxLng: 1, minLat: -0.5, maxLat: 0.5 }, 2, 10);
    expect(frame.width).toBe(1000);
    expect(frame.height).toBe(500);
    const [x0, y0] = frame.point([0, 0.5]);
    const [x1, y1] = frame.point([1, -0.5]);
    expect(y0).toBeCloseTo(10, 6);
    expect(y1).toBeCloseTo(490, 6);
    expect(x0 + x1).toBeCloseTo(1000, 6);
  });

  it("FE-10 a path closes every ring; a null outline has no path", () => {
    const frame = mapFrame({ minLng: 0, maxLng: 1, minLat: -0.5, maxLat: 0.5 }, 1, 0);
    const d = pathOf(square(0, -0.5, 1), frame);
    expect(d.startsWith("M0,1000L1000,1000")).toBe(true);
    expect(d.endsWith("Z")).toBe(true);
    const two = pathOf([...square(0, 0, 0.1), ...square(0.5, 0, 0.1)], frame);
    expect(two.match(/M/g)).toHaveLength(2);
    expect(pathOf(null, frame)).toBe("");
  });

  it("FE-10 the label point is the centroid of the largest polygon", () => {
    const [lng, lat] = centroidOf([...square(0, 0, 0.1), ...square(1, 1, 1)])!;
    expect(lng).toBeCloseTo(1.5, 6);
    expect(lat).toBeCloseTo(1.5, 6);
    expect(centroidOf(null)).toBeNull();
  });
});
