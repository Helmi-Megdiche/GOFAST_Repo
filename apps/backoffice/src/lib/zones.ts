import type { components } from "@fastgo/contract";
import { rightOf, toLatinDigits, type BackofficeRole } from "@fastgo/domain";
import { failureOf, sendStep, type Failure, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import { WORLD, type LngLat, type XY } from "./dispatch-map";

// ADM6 BO-13 R201 DR18 (A17): the zones screen, apart from React so it is tested alone.

export type { LngLat };
export type ZoneOnMap = components["schemas"]["ZoneOnMap"];
export type ZoneCreate = components["schemas"]["ZoneCreate"];
export type ZoneUpdate = components["schemas"]["ZoneUpdate"];
export type ZoneSaved = components["schemas"]["ZoneSaved"];
export type Governorate = ZoneCreate["governorate"];
export type Locale = "fr" | "ar" | "en";

export const GOVERNORATES: readonly Governorate[] = ["Tunis", "Ariana", "Ben Arous", "Manouba"];
export const MIN_CORNERS = 3;
export const MAX_CORNERS = 200;
export const NAME_MAX = 80;
/** ADM6, provisional (migration 0084, contract createZone): a shape is at most this wide and high, in degrees. */
export const MAX_DEGREES = 2;

export const canReadZones = (role: BackofficeRole): boolean => rightOf(role, "DR18") !== "–";
export const canWriteZones = (role: BackofficeRole): boolean =>
  canReadZones(role) && rightOf(role, "DR18") !== "V";

/* ── Reads and writes ────────────────────────────────────────────────────── */

export type ZonesMapAnswer = { status: "ok"; zones: ZoneOnMap[] } | Failure;

/** GET /v1/zones/map: every zone, switched-off ones included. */
export async function fetchZonesMap(client: ApiClient): Promise<ZonesMapAnswer> {
  try {
    const { data, response } = await client.GET("/v1/zones/map");
    if (response.ok && data) return { status: "ok", zones: data.items };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export type ZoneRefusal = "nameTaken" | "badOutline" | "invalid" | "forbidden" | "notFound";

export function zoneRefusalOf(status: number, body: unknown): ZoneRefusal | null {
  const reasons = (
    (body as { error?: { fields?: { reason?: string }[] } } | undefined)?.error?.fields ?? []
  ).map((f) => f.reason);
  if (status === 422 && reasons.includes("zoneNameTaken")) return "nameTaken";
  if (status === 400) return reasons.includes("badOutline") ? "badOutline" : "invalid";
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  return status === 409 || status === 422 ? "invalid" : null;
}

export type ZoneStep = StepAnswerOf<ZoneSaved, ZoneRefusal>;

/** `zoneRefusalOf`, telling `onTaken` which names a `nameTaken` answer points at. */
const refusalTelling =
  (onTaken?: (fields: NameField[]) => void) => (status: number, body: unknown) => {
    const refusal = zoneRefusalOf(status, body);
    if (refusal === "nameTaken") onTaken?.(takenNames(body));
    return refusal;
  };

export const createZone = (
  client: ApiClient,
  body: ZoneCreate,
  onTaken?: (fields: NameField[]) => void,
): Promise<ZoneStep> => sendStep(() => client.POST("/v1/zones", { body }), refusalTelling(onTaken));

export const updateZone = (
  client: ApiClient,
  id: string,
  body: ZoneUpdate,
  onTaken?: (fields: NameField[]) => void,
): Promise<ZoneStep> =>
  sendStep(
    () => client.PATCH("/v1/zones/{id}", { params: { path: { id } }, body }),
    refusalTelling(onTaken),
  );

/* ── Form ────────────────────────────────────────────────────────────────── */

export type ZoneForm = {
  name: string;
  name_ar: string;
  name_en: string;
  governorate: Governorate;
  active: boolean;
  /** GES-09: the daily capacity as typed; empty = not followed. */
  capacity: string;
};
export const NAME_FIELDS = ["name", "name_ar", "name_en"] as const;
export type NameField = (typeof NAME_FIELDS)[number];

/** The names a `zoneNameTaken` answer points at, in the order of the form; the French one when it names none. */
export function takenNames(body: unknown): NameField[] {
  const fields =
    (body as { error?: { fields?: { name?: string; reason?: string }[] } } | undefined)?.error
      ?.fields ?? [];
  const taken = NAME_FIELDS.filter((name) =>
    fields.some((f) => f.name === name && f.reason === "zoneNameTaken"),
  );
  return taken.length ? taken : ["name"];
}

export const emptyForm = (): ZoneForm => ({
  name: "",
  name_ar: "",
  name_en: "",
  governorate: "Tunis",
  active: true,
  capacity: "",
});

export const formOf = (zone: ZoneOnMap): ZoneForm => ({
  name: zone.name,
  name_ar: zone.name_ar,
  name_en: zone.name_en,
  governorate: (GOVERNORATES as readonly string[]).includes(zone.governorate)
    ? (zone.governorate as Governorate)
    : "Tunis",
  active: zone.active,
  capacity: zone.daily_capacity === null ? "" : String(zone.daily_capacity),
});

/** `ZoneCapacity` of the contract (a test reads it there). */
export const CAPACITY_MAX = 10_000;

/** A daily capacity as typed: empty is `null`, `undefined` is not a whole number from 1 to 10000. */
export function parseCapacity(text: string): number | null | undefined {
  const digits = toLatinDigits(text).trim();
  if (!digits) return null;
  if (!/^\d{1,5}$/.test(digits)) return undefined;
  const value = Number(digits);
  return value >= 1 && value <= CAPACITY_MAX ? value : undefined;
}

export const createBody = ({ capacity, ...form }: ZoneForm, points: LngLat[]): ZoneCreate => ({
  ...form,
  // Left out, a new zone has none.
  ...(parseCapacity(capacity) ? { daily_capacity: parseCapacity(capacity) } : {}),
  name: form.name.trim(),
  name_ar: form.name_ar.trim(),
  name_en: form.name_en.trim(),
  points,
});

export const samePoints = (a: readonly LngLat[], b: readonly LngLat[] | null): boolean =>
  b !== null &&
  a.length === b.length &&
  a.every((p, i) => p.lng === b[i]!.lng && p.lat === b[i]!.lat);

/** The PATCH body: only what differs from the zone. */
export function updateBody(zone: ZoneOnMap, form: ZoneForm, points?: LngLat[]): ZoneUpdate {
  const body: ZoneUpdate = {};
  for (const field of NAME_FIELDS)
    if (form[field].trim() !== zone[field]) body[field] = form[field].trim();
  if (form.governorate !== zone.governorate) body.governorate = form.governorate;
  if (form.active !== zone.active) body.active = form.active;
  const capacity = parseCapacity(form.capacity);
  if (capacity !== undefined && capacity !== zone.daily_capacity) body.daily_capacity = capacity;
  if (points && !samePoints(points, zone.points)) body.points = points;
  return body;
}

export const zoneName = (zone: Pick<ZoneOnMap, NameField>, locale: Locale): string =>
  (locale === "ar" ? zone.name_ar : locale === "en" ? zone.name_en : zone.name) || zone.name;

export const governorateName = (zone: ZoneOnMap, locale: Locale): string =>
  locale === "ar" ? zone.governorate_ar : locale === "en" ? zone.governorate_en : zone.governorate;

export const ZONE_FILTERS = ["all", "active", "inactive"] as const;
export type ZoneFilter = (typeof ZONE_FILTERS)[number];

const plain = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase().trim();

/** The search looks in the three names, accents and case aside. */
export function filterZones(
  zones: readonly ZoneOnMap[],
  search: string,
  filter: ZoneFilter,
): ZoneOnMap[] {
  const needle = plain(search);
  return zones.filter(
    (zone) =>
      (filter === "all" || zone.active === (filter === "active")) &&
      NAME_FIELDS.some((field) => plain(zone[field]).includes(needle)),
  );
}

/* ── Coordinates ─────────────────────────────────────────────────────────── */

/** Six decimals: about 10 cm. */
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export const formatCoordinate = (n: number): string => String(round6(n));

/** A latitude or longitude as typed, with a comma or a dot; `null` when it is not one. */
export function parseCoordinate(text: string, axis: "lat" | "lng"): number | null {
  const value = toLatinDigits(text).trim().replace(",", ".");
  if (!/^-?\d{1,3}(\.\d+)?$/.test(value)) return null;
  const n = Number(value);
  return Math.abs(n) <= (axis === "lat" ? 85 : 180) ? round6(n) : null;
}

/** The inverse of `project` (Web Mercator). */
export function unproject({ x, y }: XY): LngLat {
  const lat = (2 * Math.atan(Math.exp((0.5 - y / WORLD) * 2 * Math.PI)) - Math.PI / 2) * 180;
  return { lng: round6((x / WORLD) * 360 - 180), lat: round6(lat / Math.PI) };
}

/* ── Outline ─────────────────────────────────────────────────────────────── */

const cross = (o: LngLat, a: LngLat, b: LngLat) =>
  Math.sign((a.lng - o.lng) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lng - o.lng));
/** `p`, known to be on the line of a-b, is between them. */
const between = (a: LngLat, b: LngLat, p: LngLat) =>
  p.lng >= Math.min(a.lng, b.lng) &&
  p.lng <= Math.max(a.lng, b.lng) &&
  p.lat >= Math.min(a.lat, b.lat) &&
  p.lat <= Math.max(a.lat, b.lat);
const same = (a: LngLat, b: LngLat) => a.lng === b.lng && a.lat === b.lat;

/** Two sides with no corner in common meet: they cross, or one touches the other. */
function meet(a: LngLat, b: LngLat, c: LngLat, d: LngLat): boolean {
  const abc = cross(a, b, c);
  const abd = cross(a, b, d);
  const cda = cross(c, d, a);
  const cdb = cross(c, d, b);
  if (abc * abd < 0 && cda * cdb < 0) return true;
  return (
    (abc === 0 && between(a, b, c)) ||
    (abd === 0 && between(a, b, d)) ||
    (cda === 0 && between(c, d, a)) ||
    (cdb === 0 && between(c, d, b))
  );
}

/**
 * The sides of the closed shape that cross or touch another one (side `i` goes from corner `i` to the next). Two sides in a row only fail
 * when one goes back along the other, or has no length. Empty under 3 corners.
 */
export function crossingSides(points: readonly LngLat[]): number[] {
  const n = points.length;
  if (n < MIN_CORNERS) return [];
  const at = (i: number) => points[i % n]!;
  const bad = new Set<number>();
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      let hit: boolean;
      if (j === i + 1 || (i === 0 && j === n - 1)) {
        const first = j === i + 1 ? i : j;
        const [a, b, c] = [at(first), at(first + 1), at(first + 2)];
        hit =
          same(a, b) ||
          same(b, c) ||
          (cross(a, b, c) === 0 && (between(a, b, c) || between(b, c, a)));
      } else hit = meet(at(i), at(i + 1), at(j), at(j + 1));
      if (hit) {
        bad.add(i);
        bad.add(j);
      }
    }
  }
  return [...bad].sort((a, b) => a - b);
}

const span = (values: number[]) => Math.max(...values) - Math.min(...values);

export type OutlineProblem = "tooFew" | "tooMany" | "tooWide" | "crossing";

export function outlineProblem(points: readonly LngLat[]): OutlineProblem | null {
  if (points.length < MIN_CORNERS) return "tooFew";
  if (points.length > MAX_CORNERS) return "tooMany";
  if (span(points.map((p) => p.lng)) > MAX_DEGREES || span(points.map((p) => p.lat)) > MAX_DEGREES)
    return "tooWide";
  return crossingSides(points).length ? "crossing" : null;
}

/* ── Capacity (GES-09) ───────────────────────────────────────────────────── */

export type ZoneLoad = components["schemas"]["ZoneLoad"];
export type ZoneLoadsAnswer = { status: "ok"; items: ZoneLoad[] } | Failure;

export async function fetchZoneLoads(client: ApiClient, day: string): Promise<ZoneLoadsAnswer> {
  try {
    const { data, response } = await client.GET("/v1/zones/load", { params: { query: { day } } });
    if (response.ok && data) return { status: "ok", items: data.items };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export type FollowedLoad = ZoneLoad & { daily_capacity: number };

/** The zones that have a capacity, the fullest first. */
export const followedLoads = (items: readonly ZoneLoad[]): FollowedLoad[] =>
  items
    .filter((z): z is FollowedLoad => z.daily_capacity !== null)
    .sort(
      (a, b) =>
        b.stops / b.daily_capacity - a.stops / a.daily_capacity ||
        a.name.localeCompare(b.name, "fr"),
    );
