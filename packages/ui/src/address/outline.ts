export type Position = number[];
/** A GeoJSON MultiPolygon: polygons, rings, [lng, lat]. */
export type Outline = Position[][][];
export type Bounds = { minLng: number; maxLng: number; minLat: number; maxLat: number };

/** The box of every outline, or null when there is no point at all. */
export function boundsOf(outlines: readonly (Outline | null)[]): Bounds | null {
  const box = { minLng: Infinity, maxLng: -Infinity, minLat: Infinity, maxLat: -Infinity };
  for (const outline of outlines) {
    for (const polygon of outline ?? []) {
      for (const [lng, lat] of polygon[0] ?? []) {
        box.minLng = Math.min(box.minLng, lng!);
        box.maxLng = Math.max(box.maxLng, lng!);
        box.minLat = Math.min(box.minLat, lat!);
        box.maxLat = Math.max(box.maxLat, lat!);
      }
    }
  }
  return box.minLng === Infinity ? null : box;
}
