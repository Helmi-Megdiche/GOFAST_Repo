import type { components } from "@fastgo/contract";
import type { ApiClient } from "./api";
import type { Failure } from "./dispatch";

// BOR1 BO-02 DR07 (A06): the two reads of the live map and everything it computes, apart from React so it is tested alone. The map is our
// own drawing: no tile provider, so no address and no position leaves our servers.

export type DispatchMap = components["schemas"]["DispatchMap"];
export type DispatchZone = components["schemas"]["DispatchZone"];
export type MapDriver = components["schemas"]["MapDriver"];
export type MapRide = components["schemas"]["MapRide"];
export type MapStop = components["schemas"]["MapStop"];
export type LngLat = components["schemas"]["MapPoint"];

export type MapAnswer = { status: "ok"; map: DispatchMap } | Failure;
export type ZonesAnswer = { status: "ok"; zones: DispatchZone[] } | Failure;

const failure = (code: number): Failure["status"] =>
  code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable";

/** GET /v1/dispatch/map. */
export async function fetchMap(client: ApiClient): Promise<MapAnswer> {
  try {
    const { data, response } = await client.GET("/v1/dispatch/map");
    if (response.ok && data) return { status: "ok", map: data };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/dispatch/zones. */
export async function fetchZones(client: ApiClient): Promise<ZonesAnswer> {
  try {
    const { data, response } = await client.GET("/v1/dispatch/zones");
    if (response.ok && data) return { status: "ok", zones: data.items };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/* ── Projection ──────────────────────────────────────────────────────────── */

/** A point of the drawing, in Web Mercator units: x grows to the east, y to the south. */
export type XY = { x: number; y: number };
/** The width of the whole world in drawing units (one unit is about 33 m in Tunis). */
export const WORLD = 1_000_000;

export function project({ lng, lat }: LngLat): XY {
  const rad = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return {
    x: ((lng + 180) / 360) * WORLD,
    y: (0.5 - Math.log(Math.tan(Math.PI / 4 + rad / 2)) / (2 * Math.PI)) * WORLD,
  };
}

const round = (n: number) => Math.round(n * 100) / 100;

/** The `[lng, lat]` points of an outline, projected. */
export const outlinePoints = (outline: DispatchZone["outline"]): XY[] =>
  outline.flatMap((polygon) =>
    polygon.flatMap((ring) => ring.map((p) => project({ lng: p[0]!, lat: p[1]! }))),
  );

/** The path `d` of a MultiPolygon outline: one closed sub-path per ring (holes are cut by `fill-rule: evenodd`). */
export function outlinePath(outline: DispatchZone["outline"]): string {
  return outline
    .flatMap((polygon) =>
      polygon.map(
        (ring) =>
          ring
            .map((p, i) => {
              const { x, y } = project({ lng: p[0]!, lat: p[1]! });
              return `${i === 0 ? "M" : "L"}${round(x)} ${round(y)}`;
            })
            .join("") + "Z",
      ),
    )
    .join("");
}

/* ── View ────────────────────────────────────────────────────────────────── */

/** The part of the drawing on screen: its center and its width in drawing units. The height follows the box. */
export type View = { x: number; y: number; span: number };
export type Size = { width: number; height: number };
export type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

/** The narrowest view a fit makes (about 5 km), so one lone point is not shown at street level on a map with no streets. */
export const FIT_MIN_SPAN = 150;
/** The closest zoom by hand (about 1.3 km). */
export const ZOOM_MIN_SPAN = 40;
export const ZOOM_STEP = 1.6;
const FIT_PADDING = 36;

export function boundsOf(points: readonly XY[]): Bounds | null {
  if (points.length === 0) return null;
  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const { x, y } of points) {
    b.minX = Math.min(b.minX, x);
    b.minY = Math.min(b.minY, y);
    b.maxX = Math.max(b.maxX, x);
    b.maxY = Math.max(b.maxY, y);
  }
  return b;
}

/** The view that shows all the points with a margin, never narrower than `minSpan`; null with no point. */
export function fitView(
  points: readonly XY[],
  size: Size,
  minSpan = FIT_MIN_SPAN,
  padding = FIT_PADDING,
): View | null {
  const b = boundsOf(points);
  if (!b) return null;
  const width = Math.max(1, size.width - 2 * padding);
  const height = Math.max(1, size.height - 2 * padding);
  return {
    x: (b.minX + b.maxX) / 2,
    y: (b.minY + b.maxY) / 2,
    span: Math.max(
      minSpan,
      ((b.maxX - b.minX) * size.width) / width,
      ((b.maxY - b.minY) * size.width) / height,
    ),
  };
}

/** The width the zoom buttons take on the right of the box (the drawing never mirrors). */
const CONTROLS_WIDTH = 48;

/** `fitView` in the part of the box left of the zoom buttons, so no marker is drawn under them. */
export function fitBesideControls(points: readonly XY[], size: Size): View | null {
  const width = Math.max(1, size.width - CONTROLS_WIDTH);
  const view = fitView(points, { width, height: size.height });
  if (!view) return null;
  const unit = view.span / width;
  return { x: view.x + (CONTROLS_WIDTH / 2) * unit, y: view.y, span: size.width * unit };
}

/** The span that shows all `points` with `center` kept in the middle, never narrower than `span`. */
export function spanAround(
  center: XY,
  points: readonly XY[],
  size: Size,
  span: number,
  padding = FIT_PADDING,
): number {
  const halfWidth = Math.max(1, size.width / 2 - padding);
  const halfHeight = Math.max(1, size.height / 2 - padding);
  return points.reduce(
    (widest, p) =>
      Math.max(
        widest,
        (Math.abs(p.x - center.x) * size.width) / halfWidth,
        (Math.abs(p.y - center.y) * size.width) / halfHeight,
      ),
    span,
  );
}

/** Keeps the span between the closest zoom and `maxSpan`, and the center inside what there is to see (the pan limit). */
export function clampView(view: View, bounds: Bounds | null, maxSpan: number): View {
  const span = Math.max(ZOOM_MIN_SPAN, Math.min(view.span, Math.max(maxSpan, ZOOM_MIN_SPAN)));
  if (!bounds) return { ...view, span };
  return {
    x: Math.max(bounds.minX, Math.min(view.x, bounds.maxX)),
    y: Math.max(bounds.minY, Math.min(view.y, bounds.maxY)),
    span,
  };
}

/** Pixels from the top-left of the box. */
export function toPixel(point: XY, view: View, size: Size): XY {
  const scale = size.width / view.span;
  return {
    x: (point.x - view.x) * scale + size.width / 2,
    y: (point.y - view.y) * scale + size.height / 2,
  };
}

/** Zoom by `factor` (above 1 is closer), keeping the drawing under `anchor` (pixels; the center by default) where it is. */
export function zoomView(view: View, factor: number, size: Size, anchor?: XY): View {
  const at = anchor ?? { x: size.width / 2, y: size.height / 2 };
  const span = view.span / factor;
  const shift = (view.span - span) / size.width;
  return {
    x: view.x + (at.x - size.width / 2) * shift,
    y: view.y + (at.y - size.height / 2) * shift,
    span,
  };
}

/** The drawing follows the pointer: moved by `dx`, `dy` pixels. */
export function panView(view: View, dx: number, dy: number, size: Size): View {
  const unit = view.span / size.width;
  return { ...view, x: view.x - dx * unit, y: view.y - dy * unit };
}

export const viewBoxOf = (view: View, size: Size): string => {
  const height = (view.span * size.height) / size.width;
  return `${view.x - view.span / 2} ${view.y - height / 2} ${view.span} ${height}`;
};

export const isInside = (pixel: XY, size: Size, margin = 20): boolean =>
  pixel.x >= margin &&
  pixel.y >= margin &&
  pixel.x <= size.width - margin &&
  pixel.y <= size.height - margin;

/* ── Markers ─────────────────────────────────────────────────────────────── */

/** At most this many overlapping drivers are drawn side by side; more make one counted marker. */
export const SPREAD_MAX = 4;
/** A driver drawn beside his real place is never further from it than this many gaps. */
const REACH = 1.5;

export type Cluster = XY & { ids: string[] };
type Marker = XY & { id: string };

const middle = (group: readonly Marker[]): XY => ({
  x: group.reduce((sum, m) => sum + m.x, 0) / group.length,
  y: group.reduce((sum, m) => sum + m.y, 0) / group.length,
});
const near = (a: XY, b: XY, gap: number) => Math.hypot(a.x - b.x, a.y - b.y) < gap;

/** Offsets in gaps, side by side; `aside` leaves the real spot free, for the selected driver drawn there. */
const BESIDE: readonly (readonly (readonly [number, number])[])[] = [
  [[0, 0]],
  [
    [-0.5, 0],
    [0.5, 0],
  ],
  [
    [-1, 0],
    [0, 0],
    [1, 0],
  ],
  [
    [-0.5, -0.5],
    [0.5, -0.5],
    [-0.5, 0.5],
    [0.5, 0.5],
  ],
];
const ASIDE: typeof BESIDE = [
  [[0, 1]],
  [
    [-0.5, 1],
    [0.5, 1],
  ],
  [
    [-1, 1],
    [0, 1],
    [1, 1],
  ],
  [
    [-0.5, -1],
    [0.5, -1],
    [-0.5, 1],
    [0.5, 1],
  ],
];

/**
 * Markers closer than `gap` pixels overlap and make a group. Up to `SPREAD_MAX` are drawn side by side near their real place; a larger
 * group is one cluster at its middle. The `alone` marker (the selected driver) always keeps its own place, and the others move out from
 * under it. A place inside the box stays inside it. The order of the ids decides the places, so they do not jump between reads.
 */
export function layoutMarkers(
  markers: readonly Marker[],
  gap: number,
  size: Size,
  alone?: string | null,
): { places: Map<string, XY>; clusters: Cluster[] } {
  const places = new Map<string, XY>();
  const chosen = markers.find((m) => m.id === alone);
  if (chosen) places.set(chosen.id, { x: chosen.x, y: chosen.y });
  const groups: Marker[][] = [];
  for (const marker of [...markers].sort((a, b) => a.id.localeCompare(b.id))) {
    if (marker === chosen) continue;
    const group = groups.find((g) => near(g[0]!, marker, gap));
    if (group) group.push(marker);
    else groups.push([marker]);
  }
  // Two groups whose middles overlap would be drawn on each other: they make one.
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      if (!near(middle(groups[i]!), middle(groups[j]!), gap)) continue;
      groups[i]!.push(...groups.splice(j, 1)[0]!);
      j = i;
    }
  }
  const inside = (place: XY, real: XY): XY => {
    const half = gap / 2 + 5;
    const hold = (value: number, from: number, length: number) =>
      from >= 0 && from <= length ? Math.max(half, Math.min(value, length - half)) : value;
    return { x: hold(place.x, real.x, size.width), y: hold(place.y, real.y, size.height) };
  };
  const clusters: Cluster[] = [];
  for (const group of groups) {
    const center = middle(group);
    const under = chosen !== undefined && near(center, chosen, gap);
    const from = under ? chosen : center;
    if (group.length > SPREAD_MAX) {
      const point = inside(under ? { x: from.x, y: from.y + gap } : center, center);
      clusters.push({ ...point, ids: group.map((m) => m.id) });
      continue;
    }
    const offsets = (under ? ASIDE : BESIDE)[group.length - 1]!;
    group.forEach((m, i) => {
      const [dx, dy] = offsets[i]!;
      let x = from.x + dx * gap - m.x;
      let y = from.y + dy * gap - m.y;
      const far = Math.hypot(x, y) / (REACH * gap);
      if (far > 1) {
        x /= far;
        y /= far;
      }
      places.set(m.id, inside({ x: m.x + x, y: m.y + y }, m));
    });
  }
  return { places, clusters };
}

/** The names that fit: inside their area on screen and not over a name already placed, the largest areas first. */
export function placeLabels(
  areas: readonly { id: string; text: string; center: XY; width: number; height: number }[],
): Set<string> {
  const placed: { x: number; y: number; w: number; h: number }[] = [];
  const shown = new Set<string>();
  for (const area of [...areas].sort((a, b) => b.width * b.height - a.width * a.height)) {
    // An estimate of a 12 px label: close enough to decide whether there is room.
    const w = area.text.length * 6.5 + 8;
    const h = 18;
    if (area.width < w || area.height < h) continue;
    const { x, y } = area.center;
    if (placed.some((p) => Math.abs(p.x - x) < (p.w + w) / 2 && Math.abs(p.y - y) < (p.h + h) / 2))
      continue;
    placed.push({ x, y, w, h });
    shown.add(area.id);
  }
  return shown;
}

/** True when a marker (30 px) sits on a name: about 6.5 px a letter and 16 px high. */
export const isCovered = (
  label: { text: string; center: XY },
  points: readonly XY[],
  marker = 15,
): boolean =>
  points.some(
    (p) =>
      Math.abs(p.x - label.center.x) < label.text.length * 3.25 + marker &&
      Math.abs(p.y - label.center.y) < 8 + marker,
  );

/** The first letter of the first word of a name, as the mockup's marker; empty with no name. */
export const initialOf = (name: string): string =>
  Array.from(name.trim())[0]?.toLocaleUpperCase() ?? "";

/* ── Ages ────────────────────────────────────────────────────────────────── */

/** Seconds since the position was taken, on the server's clock: its `at` plus the local time since the answer arrived. */
export function ageSeconds(
  positionAt: string,
  serverAt: string,
  receivedAt: number,
  now: number,
): number {
  const elapsed = Math.max(0, now - receivedAt);
  return Math.max(0, (Date.parse(serverAt) + elapsed - Date.parse(positionAt)) / 1000);
}

/** Lost as the server says, or because the position got older than the delay since the answer (no event says it). */
export function isLost(
  position: NonNullable<MapDriver["position"]>,
  map: Pick<DispatchMap, "at" | "lost_after_seconds">,
  receivedAt: number,
  now: number,
): boolean {
  return position.lost || ageSeconds(position.at, map.at, receivedAt, now) > map.lost_after_seconds;
}

/* ── Rides ───────────────────────────────────────────────────────────────── */

/** Where a ride goes now: the pickup of a pickup mission, else the delivery. */
export const targetOf = (ride: MapRide): MapStop =>
  ride.kind === "pickup" ? ride.pickup : ride.delivery;
