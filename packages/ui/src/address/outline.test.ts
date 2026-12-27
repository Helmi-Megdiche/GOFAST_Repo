import { describe, expect, it } from "vitest";
import { boundsOf, type Outline } from "./outline";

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

describe("FE-10 the box of outlines", () => {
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
});
