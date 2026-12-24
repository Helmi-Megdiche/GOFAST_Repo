import type { components } from "@fastgo/contract";

// Fake answers of the zones screen (ADM6, BO-13). Simple shapes around Tunis, no real outline.

type Zone = components["schemas"]["ZoneOnMap"];
type Point = components["schemas"]["MapPoint"];

export const Z_CENTRE = "00000000-0000-4000-8000-000000000201";
export const Z_LAC = "00000000-0000-4000-8000-000000000202";
export const Z_MARSA = "00000000-0000-4000-8000-000000000203";
export const Z_NEW = "00000000-0000-4000-8000-000000000204";

const rect = (w: number, s: number, e: number, n: number): Point[] => [
  { lng: w, lat: s },
  { lng: e, lat: s },
  { lng: e, lat: n },
  { lng: w, lat: n },
];

export function zone(
  id: string,
  name: string,
  name_ar: string,
  name_en: string,
  points: Point[],
  over: Partial<Zone> = {},
): Zone {
  const ring = [...points, points[0]!].map((p) => [p.lng, p.lat]);
  const mean = (axis: "lng" | "lat") => points.reduce((sum, p) => sum + p[axis], 0) / points.length;
  return {
    id,
    name,
    name_ar,
    name_en,
    governorate: "Tunis",
    governorate_ar: "تونس",
    governorate_en: "Tunis",
    active: true,
    center: { lng: mean("lng"), lat: mean("lat") },
    outline: [[ring]],
    points,
    drivers: 0,
    orders_today: 0,
    daily_capacity: null,
    stops_today: 0,
    load: "none",
    ...over,
  };
}

export const CENTRE = zone(
  Z_CENTRE,
  "Centre-ville",
  "وسط المدينة",
  "City centre",
  rect(10.15, 36.78, 10.2, 36.82),
  { drivers: 9, orders_today: 68 },
);
/** A délégation: too large to edit corner by corner. */
export const LAC = zone(Z_LAC, "Lac", "البحيرة", "Lake", rect(10.22, 36.82, 10.29, 36.86), {
  drivers: 1,
  orders_today: 1,
  points: null,
});
export const MARSA = zone(
  Z_MARSA,
  "La Marsa",
  "المرسى",
  "La Marsa",
  rect(10.29, 36.86, 10.35, 36.9),
  { active: false, drivers: 2, orders_today: 0 },
);
export const ZONE_MAP = { items: [CENTRE, LAC, MARSA] };
