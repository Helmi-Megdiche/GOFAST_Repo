import { describe, expect, it } from "vitest";
import { locales, messages } from "@fastgo/i18n";
import { createApiClient } from "./api";
import {
  EMPTY_FORM,
  changeBody,
  createBody,
  createVehicle,
  fetchVehicles,
  formFromVehicle,
  isRed,
  paperLevel,
  writeRefusal,
  type Vehicle,
} from "./vehicles";

// GES-03 R302 DR19 (A27): what a paper's badge says, the create and change bodies, and the refusals.

const TODAY = "2026-12-24";
const ID = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01";
const DRIVER = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";

/** The date `days` after the fixed today, and the paper as the API states it from that day (renewals: 30 days or less). */
const insured = (days: number): Vehicle => {
  const until = new Date(Date.parse(TODAY) + days * 86_400_000).toISOString().slice(0, 10);
  return vehicle({
    insurance_until: until,
    papers: { insurance: days < 0 ? "expired" : "ok", inspection: "ok" },
    renewals: days <= 30 ? [{ paper: "insurance", until, days_left: days }] : [],
  });
};
const vehicle = (over: Partial<Vehicle> = {}): Vehicle => ({
  id: ID,
  name: "Moto Sym",
  kind: "moto",
  plate: "123 TU 4567",
  in_service: true,
  driver: { id: DRIVER, name: "Sami T." },
  insurance_until: "2027-05-14",
  inspection_until: "2027-06-01",
  mileage_km: null,
  mileage_on: null,
  next_maintenance: null,
  papers: { insurance: "ok", inspection: "ok" },
  renewals: [],
  ...over,
});

describe("paperLevel", () => {
  it.each([
    [31, { kind: "valid", until: "2027-01-24" }, false],
    [30, { kind: "soon", days: 30 }, false],
    [8, { kind: "soon", days: 8 }, false],
    [7, { kind: "urgent", days: 7 }, true],
    [0, { kind: "urgent", days: 0 }, true],
    [-1, { kind: "expired" }, true],
  ])("GES-03 R302: %i days left", (days, level, red) => {
    expect(paperLevel(insured(days), "insurance")).toEqual(level);
    expect(isRed(insured(days))).toBe(red);
  });

  it("GES-03 R302: a paper with no date is missing, and red", () => {
    const none = vehicle({
      inspection_until: null,
      papers: { insurance: "ok", inspection: "missing" },
    });
    expect(paperLevel(none, "inspection")).toEqual({ kind: "missing" });
    expect(isRed(none)).toBe(true);
  });

  it("GES-03: each paper and state has words in every language", () => {
    for (const locale of locales) {
      const texts = messages[locale].backoffice.fleet.paper;
      for (const paper of ["insurance", "inspection"] as const)
        expect(Object.keys(texts[paper]).sort()).toEqual(["ends", "expired", "missing"]);
    }
  });
});

describe("createBody", () => {
  it("GES-03: the kind and the plate are required", () => {
    expect(createBody(EMPTY_FORM)).toEqual({
      errors: { kind: "kindMissing", plate: "plateMissing" },
    });
  });
  it("GES-03: trimmed, and an empty field is null", () => {
    expect(createBody({ ...EMPTY_FORM, kind: "moto", plate: " 123 tu 4567 ", name: "  " })).toEqual(
      {
        body: {
          kind: "moto",
          plate: "123 tu 4567",
          name: null,
          driver_id: null,
          insurance_until: null,
          inspection_until: null,
        },
      },
    );
  });
});

describe("changeBody", () => {
  const form = (v: Vehicle = vehicle()) => formFromVehicle(v);
  it("GES-03: nothing changed, also a plate typed with other spaces or case: nothing is sent", () => {
    expect(changeBody(vehicle(), form())).toEqual({ body: null });
    expect(changeBody(vehicle(), { ...form(), plate: " 123  tu 4567 " })).toEqual({ body: null });
  });
  it("GES-03: only what changed is sent", () => {
    expect(changeBody(vehicle(), { ...form(), insurance: "2028-01-31", driverId: "" })).toEqual({
      body: { insurance_until: "2028-01-31", driver_id: null },
    });
    expect(changeBody(vehicle(), { ...form(), name: "", inspection: "" })).toEqual({
      body: { name: null, inspection_until: null },
    });
    expect(changeBody(vehicle(), { ...form(), plate: "124 TU 1", kind: "voiture" })).toEqual({
      body: { plate: "124 TU 1", kind: "voiture" },
    });
  });
  it("GES-03: a plate cannot be emptied; one that was never typed stays out of the body", () => {
    expect(changeBody(vehicle(), { ...form(), plate: "" })).toEqual({
      errors: { plate: "plateMissing" },
    });
    const bare = vehicle({ plate: null, kind: null });
    expect(changeBody(bare, form(bare))).toEqual({ body: null });
  });

  it("sends again the fields of a save that had no answer, the old value too", () => {
    const again = new Set(["name", "driver_id"]);
    const { name, driver } = vehicle();
    expect(changeBody(vehicle(), form(), again)).toEqual({
      body: { name, driver_id: driver?.id ?? null },
    });
    const bare = vehicle({ plate: null, kind: null });
    expect(changeBody(bare, form(bare), new Set(["plate"]))).toEqual({
      errors: { plate: "plateMissing" },
    });
    expect(changeBody(bare, form(bare), new Set(["kind"]))).toEqual({ errors: { kind: "kind" } });
  });
});

describe("writeRefusal", () => {
  const body = (name: string, reason: string) => ({ error: { fields: [{ name, reason }] } });
  it.each([
    [422, "plate", "plateTaken", "plate", "plateTaken"],
    [400, "plate", "invalid", "plate", "plateInvalid"],
    [422, "driver_id", "driverNotFound", "driver_id", "driverNotFound"],
    [409, "driver_id", "driverHasVehicle", "driver_id", "driverHasVehicle"],
    [409, "driver_id", "outOfService", "driver_id", "outOfService"],
    [400, "insurance_until", "invalid", "insurance_until", "date"],
    [400, "name", "invalid", "name", "name"],
  ])("GES-03: %i %s %s is said under the field", (status, name, reason, field, error) => {
    expect(writeRefusal(status, body(name, reason))).toEqual({
      status: "refused",
      errors: { [field]: error },
      form: false,
    });
  });
  it("GES-03: a field the form does not know is said for the form; busy, 404 and a cut at the gateway", () => {
    expect(writeRefusal(400, body("in_service", "invalid"))).toEqual({
      status: "refused",
      errors: {},
      form: true,
    });
    expect(writeRefusal(409, body("request", "busy"))).toEqual({ status: "busy" });
    expect(writeRefusal(404, {})).toEqual({ status: "notFound" });
    expect(writeRefusal(504, {})).toEqual({ status: "unsure" });
    expect(writeRefusal(500, {})).toEqual({ status: "unavailable" });
  });
});

describe("reads and writes", () => {
  const client = (status: number, answer: unknown, seen: string[] = []) =>
    createApiClient({
      baseUrl: "http://localhost",
      fetch: async (request) => {
        const url = new URL(request.url);
        seen.push(`${request.method} ${url.pathname}${url.search}`);
        return new Response(JSON.stringify(answer), {
          status,
          headers: { "content-type": "application/json" },
        });
      },
    });
  it("GES-03: the list asks for one side of the fleet, a page at a time", async () => {
    const seen: string[] = [];
    const page = { items: [vehicle()], next_cursor: null, maintenance_total: 0, renewals_total: 2 };
    expect(await fetchVehicles(client(200, page, seen), false, "c2")).toEqual({
      status: "ok",
      items: [vehicle()],
      nextCursor: null,
      maintenanceTotal: 0,
      renewalsTotal: 2,
    });
    expect(seen).toEqual(["GET /v1/vehicles?in_service=false&limit=20&cursor=c2"]);
  });
  it("GES-03: a cut on a write is unsure", async () => {
    const cut = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("network");
      },
    });
    expect(await createVehicle(cut, { kind: "moto", plate: "123 TU 4567" })).toEqual({
      status: "unsure",
    });
  });
});
