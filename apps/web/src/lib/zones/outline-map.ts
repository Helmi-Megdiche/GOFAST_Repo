/**
 * The geometry of the public zones map (FE-10): plain functions, for display only (R201: only a zone
 * check says whether an address is served). Equirectangular at the data's mean latitude: x is
 * lng * cos(mean latitude), y is -lat, so shapes keep their proportions at this scale.
 */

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

export type MapFrame = {
  width: number;
  height: number;
  /** [lng, lat] to the drawing's [x, y]. */
  point(position: Position): [number, number];
};

/** A drawing of 1000 units wide and of the given width/height ratio, the data centred inside `margin`. */
export function mapFrame(bounds: Bounds, ratio: number, margin: number): MapFrame {
  const width = 1000;
  const height = width / ratio;
  const k = Math.cos((((bounds.minLat + bounds.maxLat) / 2) * Math.PI) / 180);
  const spanX = (bounds.maxLng - bounds.minLng) * k;
  const spanY = bounds.maxLat - bounds.minLat;
  const scale = Math.min((width - 2 * margin) / (spanX || 1), (height - 2 * margin) / (spanY || 1));
  const startX = (width - spanX * scale) / 2;
  const startY = (height - spanY * scale) / 2;
  return {
    width,
    height,
    point: ([lng, lat]) => [
      startX + (lng! - bounds.minLng) * k * scale,
      startY + (bounds.maxLat - lat!) * scale,
    ],
  };
}

const round = (value: number) => Math.round(value * 10) / 10;

/** The SVG path of an outline, every ring closed; "" for none. */
export function pathOf(outline: Outline | null, frame: MapFrame): string {
  return (outline ?? [])
    .flatMap((polygon) =>
      polygon.map(
        (ring) =>
          `M${ring.map((position) => frame.point(position).map(round).join(",")).join("L")}Z`,
      ),
    )
    .join("");
}

/** The area and centroid of a ring (shoelace), relative to its first point to stay precise. */
function measure(ring: readonly Position[]) {
  const [ox, oy] = ring[0] as [number, number];
  let area = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i + 1 < ring.length; i += 1) {
    const [ax, ay] = [ring[i]![0]! - ox, ring[i]![1]! - oy];
    const [bx, by] = [ring[i + 1]![0]! - ox, ring[i + 1]![1]! - oy];
    const cross = ax * by - bx * ay;
    area += cross;
    x += (ax + bx) * cross;
    y += (ay + by) * cross;
  }
  if (area === 0) return { area: 0, centre: [ox, oy] as [number, number] };
  return {
    area: Math.abs(area / 2),
    centre: [ox + x / (3 * area), oy + y / (3 * area)] as [number, number],
  };
}

/** Where a label of the zone goes: the centroid of its largest polygon. */
export function centroidOf(outline: Outline | null): [number, number] | null {
  let best: { area: number; centre: [number, number] } | null = null;
  for (const polygon of outline ?? []) {
    if (!polygon[0]) continue;
    const found = measure(polygon[0]);
    if (!best || found.area > best.area) best = found;
  }
  return best?.centre ?? null;
}

export function areaOf(outline: Outline | null): number {
  return (outline ?? []).reduce(
    (sum, polygon) => sum + (polygon[0] ? measure(polygon[0]).area : 0),
    0,
  );
}
