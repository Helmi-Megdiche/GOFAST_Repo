import { describe, expect, it } from "vitest";
import { project } from "./dispatch-map";
import {
  canReadZones,
  canWriteZones,
  CAPACITY_MAX,
  createBody,
  followedLoads,
  formOf,
  parseCapacity,
  crossingSides,
  filterZones,
  formatCoordinate,
  outlineProblem,
  parseCoordinate,
  samePoints,
  takenNames,
  unproject,
  updateBody,
  zoneRefusalOf,
  type LngLat,
  type ZoneForm,
  type ZoneOnMap,
} from "./zones";

const p = (lng: number, lat: number): LngLat => ({ lng, lat });
const SQUARE = [p(10, 36), p(10.1, 36), p(10.1, 36.1), p(10, 36.1)];
const zone = (over: Partial<ZoneOnMap> = {}): ZoneOnMap => ({
  id: "z1",
  name: "Médina",
  name_ar: "المدينة",
  name_en: "Medina",
  governorate: "Tunis",
  governorate_ar: "تونس",
  governorate_en: "Tunis",
  active: true,
  center: null,
  outline: null,
  points: SQUARE,
  drivers: 0,
  orders_today: 0,
  daily_capacity: null,
  stops_today: 0,
  load: "none",
  ...over,
});
const form: ZoneForm = {
  name: "Médina",
  name_ar: "المدينة",
  name_en: "Medina",
  governorate: "Tunis",
  active: true,
  capacity: "",
};

describe("BO-13 DR18 outline checks", () => {
  it("accepts a simple shape, in both directions, and a concave one", () => {
    expect(crossingSides(SQUARE)).toEqual([]);
    expect(crossingSides([...SQUARE].reverse())).toEqual([]);
    expect(crossingSides([p(0, 0), p(4, 0), p(4, 4), p(2, 1), p(0, 4)])).toEqual([]);
  });
  it("names the two sides that cross", () => {
    expect(crossingSides([p(0, 0), p(1, 1), p(1, 0), p(0, 1)])).toEqual([0, 2]);
    expect(outlineProblem([p(0, 0), p(1, 1), p(1, 0), p(0, 1)])).toBe("crossing");
  });
  it("counts a touch, a repeated corner and a way back along a side as crossing", () => {
    expect(crossingSides([p(0, 0), p(4, 0), p(4, 4), p(2, 0), p(0, 4)])).not.toEqual([]);
    expect(crossingSides([p(0, 0), p(0, 0), p(1, 0), p(1, 1)])).not.toEqual([]);
    expect(crossingSides([p(0, 0), p(2, 0), p(1, 0), p(1, 1)])).not.toEqual([]);
  });
  it("refuses three corners in a line, fewer than 3 and more than 200", () => {
    expect(outlineProblem([p(0, 0), p(1, 0), p(2, 0)])).toBe("crossing");
    expect(outlineProblem([p(0, 0), p(1, 0)])).toBe("tooFew");
    expect(outlineProblem(Array.from({ length: 201 }, (_, i) => p(i, i * i)))).toBe("tooMany");
    expect(outlineProblem(SQUARE)).toBeNull();
  });
});

describe("BO-13 coordinates", () => {
  it("reads a comma, a dot and Arabic digits, and refuses the rest", () => {
    expect(parseCoordinate("36,8065", "lat")).toBe(36.8065);
    expect(parseCoordinate(" 10.1815 ", "lng")).toBe(10.1815);
    expect(parseCoordinate("٣٦٫٥", "lat")).toBe(36.5);
    for (const bad of ["", "abc", "36.8.1", "91", "1e1"])
      expect(parseCoordinate(bad, "lat")).toBeNull();
    expect(parseCoordinate("181", "lng")).toBeNull();
    expect(formatCoordinate(36.80650012)).toBe("36.8065");
  });
  it("unproject is the inverse of project", () => {
    const back = unproject(project(p(10.1815, 36.8065)));
    expect(back).toEqual(p(10.1815, 36.8065));
  });
});

describe("BO-13 DR18 bodies and rights", () => {
  it("creates with every field, names trimmed", () => {
    expect(createBody({ ...form, name: "  Médina " }, SQUARE)).toEqual({
      name: "Médina",
      name_ar: form.name_ar,
      name_en: form.name_en,
      governorate: form.governorate,
      active: form.active,
      points: SQUARE,
    });
  });
  it("sends only what changed", () => {
    expect(updateBody(zone(), { ...form, name_en: "Old town " })).toEqual({ name_en: "Old town" });
    expect(updateBody(zone(), form, SQUARE)).toEqual({});
    expect(updateBody(zone(), form, SQUARE.slice(0, 3))).toEqual({ points: SQUARE.slice(0, 3) });
    expect(samePoints(SQUARE, null)).toBe(false);
  });
  it("Direction reads, Opérations, Logistique and Admin write, the others get nothing", () => {
    expect([canReadZones("management"), canWriteZones("management")]).toEqual([true, false]);
    for (const role of ["operations", "logistics", "admin"] as const)
      expect(canWriteZones(role)).toBe(true);
    expect(canReadZones("agent")).toBe(false);
  });
  it("names the refusals", () => {
    const body = (reason: string) => ({ error: { fields: [{ reason }] } });
    expect(zoneRefusalOf(422, body("zoneNameTaken"))).toBe("nameTaken");
    expect(zoneRefusalOf(400, body("badOutline"))).toBe("badOutline");
    expect(zoneRefusalOf(400, body("required"))).toBe("invalid");
    expect(zoneRefusalOf(403, {})).toBe("forbidden");
    expect(zoneRefusalOf(404, {})).toBe("notFound");
    expect(zoneRefusalOf(500, {})).toBeNull();
  });
  it("searches the three names without accents, and filters by state", () => {
    const list = [zone(), zone({ id: "z2", name: "Lac", name_en: "Lake", active: false })];
    expect(filterZones(list, "medina", "all").map((z) => z.id)).toEqual(["z1"]);
    expect(filterZones(list, "lake", "all").map((z) => z.id)).toEqual(["z2"]);
    expect(filterZones(list, "", "inactive").map((z) => z.id)).toEqual(["z2"]);
    expect(filterZones(list, "lake", "active")).toEqual([]);
  });
});

describe("ADM6 R201 a shape the server refuses for its size", () => {
  it("is flagged over 2 degrees wide or high, not at 2", () => {
    expect(outlineProblem([p(10, 36), p(12, 36), p(12, 38)])).toBeNull();
    expect(outlineProblem([p(10, 36), p(12.01, 36), p(10, 36.1)])).toBe("tooWide");
    expect(outlineProblem([p(10, 36), p(10.1, 36), p(10, 38.01)])).toBe("tooWide");
  });
  it("says tooWide before crossing", () => {
    expect(outlineProblem([p(10, 36), p(13, 36.1), p(13, 36), p(10, 36.1)])).toBe("tooWide");
  });
});

describe("ADM6 zoneNameTaken names each field", () => {
  const body = (...names: string[]) => ({
    error: { fields: names.map((name) => ({ name, reason: "zoneNameTaken" })) },
  });
  it("in the order of the form, the French name when the answer says none", () => {
    expect(takenNames(body("name_en", "name_ar"))).toEqual(["name_ar", "name_en"]);
    expect(takenNames(body("name"))).toEqual(["name"]);
    expect(takenNames(body("points"))).toEqual(["name"]);
    expect(takenNames(undefined)).toEqual(["name"]);
  });
});

describe("GES-09 the capacity of a zone", () => {
  it("reads a whole number from 1 to 10000 in Latin or Arabic digits, empty as none", () => {
    expect(parseCapacity("  ")).toBeNull();
    expect(parseCapacity("30")).toBe(30);
    expect(parseCapacity("٣٠")).toBe(30);
    expect(parseCapacity("10000")).toBe(CAPACITY_MAX);
    for (const bad of ["0", "10001", "1,5", "-2", "a"]) expect(parseCapacity(bad)).toBeUndefined();
  });
  it("is sent by a change only when it changed", () => {
    const followed = zone({ daily_capacity: 30 });
    expect(updateBody(followed, formOf(followed))).toEqual({});
    expect(updateBody(followed, { ...formOf(followed), capacity: "" })).toEqual({
      daily_capacity: null,
    });
    expect(updateBody(zone(), { ...formOf(zone()), capacity: "12" })).toEqual({
      daily_capacity: 12,
    });
  });
  it("lists the followed zones, the fullest first", () => {
    const load = (name: string, daily_capacity: number | null, stops: number) => ({
      zone_id: name,
      name,
      name_ar: name,
      name_en: name,
      daily_capacity,
      stops,
      load: "ok" as const,
    });
    expect(
      followedLoads([load("A", 30, 3), load("B", null, 9), load("C", 10, 9)]).map((z) => z.name),
    ).toEqual(["C", "A"]);
  });
});
