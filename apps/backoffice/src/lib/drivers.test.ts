import { describe, expect, it } from "vitest";
import { messages, locales } from "@fastgo/i18n";
import { createApiClient } from "./api";
import { dateOnlyToInstant } from "./dates";
import {
  PAPER_STATES,
  PLATFORMS,
  VEHICLE_KINDS,
  fetchDevices,
  fetchDriver,
  fetchDrivers,
  fetchZones,
  formFromProfile,
  isBlocked,
  patchBody,
  revokeDevice,
  updateProfile,
  type DriverItem,
  type DriverProfile,
} from "./drivers";

// 26c-6 BO-11 DR19 DR20 R302: the mapping of the drivers reads and writes, the PATCH body and the labels of every enum.

const ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
const Z1 = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
const Z2 = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b02";
const profile: DriverProfile = {
  driver_id: ID,
  zones: [Z1],
  vehicle_kind: "moto",
  insurance_until: "2027-05-14",
  inspection_until: null,
};
const item = (over: Partial<DriverItem> = {}): DriverItem => ({
  driver_id: ID,
  name: "Sami T.",
  phone: "+21620123000",
  on_duty: true,
  last_seen_at: null,
  device_platform: null,
  vehicle_kind: "moto",
  zones: [Z1],
  insurance_until: "2027-05-14",
  inspection_until: null,
  papers: { insurance: "ok", inspection: "missing" },
  ...over,
});

const answering = (status: number, body: unknown = { error: { code: "X" } }) => {
  const seen: { line: string; body: unknown; headers: Record<string, string> }[] = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const url = new URL(request.url);
      const text = await request.text();
      seen.push({
        line: `${request.method} ${url.pathname}${url.search}`,
        body: text ? JSON.parse(text) : undefined,
        headers: Object.fromEntries(request.headers),
      });
      return new Response(status === 204 ? null : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};
const throwing = () =>
  createApiClient({
    baseUrl: "http://localhost",
    fetch: async () => {
      throw new TypeError("network");
    },
  });
const busy = { error: { code: "STATE_CONFLICT", fields: [{ name: "request", reason: "busy" }] } };

describe("patchBody", () => {
  const form = () => formFromProfile(profile);
  it("nothing changed: no body, so nothing is sent", () => {
    expect(patchBody(profile, form())).toBeNull();
  });
  it("zones go as the whole list, only when they differ (order does not matter)", () => {
    expect(patchBody(profile, { ...form(), zones: [Z1, Z2] })).toEqual({ zones: [Z1, Z2] });
    expect(patchBody(profile, { ...form(), zones: [] })).toEqual({ zones: [] });
    const two = { ...profile, zones: [Z1, Z2] };
    expect(patchBody(two, { ...formFromProfile(two), zones: [Z2, Z1] })).toBeNull();
  });
  it("an emptied vehicle or date is null; a typed date goes as typed (no time)", () => {
    expect(patchBody(profile, { ...form(), vehicle: "" })).toEqual({ vehicle_kind: null });
    expect(patchBody(profile, { ...form(), insurance: "" })).toEqual({ insurance_until: null });
    expect(patchBody(profile, { ...form(), inspection: "2028-01-31" })).toEqual({
      inspection_until: "2028-01-31",
    });
    expect(patchBody(profile, { ...form(), vehicle: "utilitaire_leger" })).toEqual({
      vehicle_kind: "utilitaire_leger",
    });
  });
  it("a driver never set up: the form starts empty", () => {
    const blank: DriverProfile = {
      driver_id: ID,
      zones: [],
      vehicle_kind: null,
      insurance_until: null,
      inspection_until: null,
    };
    expect(formFromProfile(blank)).toEqual({
      zones: [],
      vehicle: "",
      insurance: "",
      inspection: "",
    });
    expect(patchBody(blank, formFromProfile(blank))).toBeNull();
  });
});

describe("papers", () => {
  it("R302: only ok on both papers lets a driver be assigned (the state is the API's)", () => {
    expect(isBlocked(item({ papers: { insurance: "ok", inspection: "ok" } }))).toBe(false);
    expect(isBlocked(item({ papers: { insurance: "expired", inspection: "ok" } }))).toBe(true);
    expect(isBlocked(item({ papers: { insurance: "ok", inspection: "missing" } }))).toBe(true);
  });
  it("a date is the same calendar day in Africa/Tunis", () => {
    expect(new Date(dateOnlyToInstant("2027-05-14")).toISOString()).toBe(
      "2027-05-14T12:00:00.000Z",
    );
  });
});

describe("labels of every enum, in the three languages", () => {
  it.each(locales)("%s has a label for each paper state, vehicle and platform", (locale) => {
    const d = messages[locale].backoffice.drivers;
    for (const s of PAPER_STATES) expect(d.papers[s], s).toBeTruthy();
    for (const v of VEHICLE_KINDS) expect(d.vehicles[v], v).toBeTruthy();
    for (const p of PLATFORMS) expect(d.platform[p], p).toBeTruthy();
  });
  it("the enums are the contract's", () => {
    expect(PAPER_STATES).toEqual(["ok", "expired", "missing"]);
    expect(VEHICLE_KINDS).toEqual(["scooter", "moto", "voiture", "utilitaire_leger"]);
  });
});

describe("fetchDrivers", () => {
  it("200 gives the items and the cursor; the cursor is sent back", async () => {
    const { client, seen } = answering(200, { items: [item()], next_cursor: "n1" });
    expect(await fetchDrivers(client, "c0")).toEqual({
      status: "ok",
      items: [item()],
      nextCursor: "n1",
    });
    expect(seen[0]?.line).toBe("GET /v1/drivers?limit=20&cursor=c0");
  });
  it.each([
    [400, "rejected"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [500, "unavailable"],
  ])("%i is %s", async (code, expected) => {
    expect(await fetchDrivers(answering(code).client, null)).toEqual({ status: expected });
  });
  it("a cut is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("down");
      },
    });
    expect(await fetchDrivers(client, null)).toEqual({ status: "unavailable" });
  });
});

describe("fetchDriver", () => {
  it("a bad id is not found, with no call", async () => {
    const { client, seen } = answering(200);
    expect(await fetchDriver(client, "nope")).toEqual({ status: "notFound" });
    expect(seen).toEqual([]);
  });
  const route = (row: () => Response, prof: () => Response) => {
    const seen: string[] = [];
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async (request) => {
        const url = new URL(request.url);
        seen.push(`${request.method} ${url.pathname}${url.search}`);
        return url.pathname.endsWith("/profile") ? prof() : row();
      },
    });
    return { client, seen };
  };
  const json = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const err = (status: number) => json({ error: { code: "X" } }, status);

  it("DR19 reads GET /v1/drivers/{id} and the profile, with no list walk", async () => {
    const { client, seen } = route(
      () => json(item()),
      () => json(profile),
    );
    expect(await fetchDriver(client, ID)).toEqual({ status: "ok", item: item(), profile });
    expect([...seen].sort()).toEqual([`GET /v1/drivers/${ID}`, `GET /v1/drivers/${ID}/profile`]);
  });
  it.each([
    ["the row", 404, 200],
    ["the profile", 200, 404],
  ])("DR19 a 404 on %s is not found", async (_name, rowCode, profCode) => {
    const { client } = route(
      () => (rowCode === 404 ? err(404) : json(item())),
      () => (profCode === 404 ? err(404) : json(profile)),
    );
    expect(await fetchDriver(client, ID)).toEqual({ status: "notFound" });
  });
  it.each([
    ["the row", 404, 401],
    ["the profile", 401, 404],
  ])("DR19 a 401 wins over a 404 (%s answers 404)", async (_name, rowCode, profCode) => {
    const { client } = route(
      () => err(rowCode),
      () => err(profCode),
    );
    expect(await fetchDriver(client, ID)).toEqual({ status: "unauthorized" });
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [500, "unavailable"],
    [502, "unavailable"],
  ])("DR19 %i on the row is %s", async (code, expected) => {
    const { client } = route(
      () => err(code),
      () => json(profile),
    );
    expect(await fetchDriver(client, ID)).toEqual({ status: expected });
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [500, "unavailable"],
  ])("DR19 %i on the profile is %s", async (code, expected) => {
    const { client } = route(
      () => json(item()),
      () => err(code),
    );
    expect(await fetchDriver(client, ID)).toEqual({ status: expected });
  });
  it("DR19 a cut is unavailable", async () => {
    expect(await fetchDriver(throwing(), ID)).toEqual({ status: "unavailable" });
  });
});

describe("paging", () => {
  it("devices: a cursor that never ends stops at 50 pages and is unavailable", async () => {
    let calls = 0;
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        const n = calls++;
        return new Response(
          JSON.stringify({ items: [{ id: "d", driver_id: ID }], next_cursor: `c${n + 1}` }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(await fetchDevices(client, ID)).toEqual({ status: "unavailable" });
    expect(calls).toBe(50);
  });
});

describe("fetchZones and fetchDevices", () => {
  it("zones: every page", async () => {
    let n = 0;
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () =>
        new Response(
          JSON.stringify({ items: [{ id: `z${n}` }], next_cursor: n++ === 0 ? "c" : null }),
          { headers: { "content-type": "application/json" } },
        ),
    });
    expect(await fetchZones(client)).toEqual({ status: "ok", zones: [{ id: "z0" }, { id: "z1" }] });
  });
  it("DR20 devices: asks the API for this driver's phones (driver_id) and keeps what it answers", async () => {
    const mine = { id: "d1", driver_id: ID };
    const { client, seen } = answering(200, { items: [mine], next_cursor: null });
    expect(await fetchDevices(client, ID)).toEqual({ status: "ok", devices: [mine] });
    expect(seen[0]?.line).toBe(`GET /v1/devices?driver_id=${ID}&limit=100`);
  });
  it("DR20 devices: reads several pages, driver_id on each", async () => {
    const pages = [
      { items: [{ id: "d1", driver_id: ID }], next_cursor: "c1" },
      { items: [{ id: "d4", driver_id: ID }], next_cursor: null },
    ];
    const urls: string[] = [];
    let n = 0;
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async (request) => {
        urls.push(new URL(request.url).search);
        return new Response(JSON.stringify(pages[n++]), {
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(await fetchDevices(client, ID)).toEqual({
      status: "ok",
      devices: [
        { id: "d1", driver_id: ID },
        { id: "d4", driver_id: ID },
      ],
    });
    expect(urls).toEqual([`?driver_id=${ID}&limit=100`, `?driver_id=${ID}&limit=100&cursor=c1`]);
  });
  it("devices: a 403 is forbidden", async () => {
    expect(await fetchDevices(answering(403).client, ID)).toEqual({ status: "forbidden" });
  });
});

describe("updateProfile", () => {
  it("sends the body as it is, with no Idempotency-Key, and returns the profile", async () => {
    const { client, seen } = answering(200, profile);
    expect(await updateProfile(client, ID, { zones: [Z1, Z2] })).toEqual({
      status: "ok",
      profile,
    });
    expect(seen[0]).toMatchObject({
      line: `PATCH /v1/drivers/${ID}/profile`,
      body: { zones: [Z1, Z2] },
    });
    // Replay is by state (x-replay: state): no Idempotency-Key.
    expect(seen[0]?.headers["idempotency-key"]).toBeUndefined();
  });
  it("a thrown fetch may have been applied: unsure, not unavailable", async () => {
    expect(await updateProfile(throwing(), ID, { zones: [] })).toEqual({ status: "unsure" });
  });
  it("400 on zones names the field; an unknown field name is the form", async () => {
    const zones = {
      error: { code: "VALIDATION_FAILED", fields: [{ name: "zones", reason: "x" }] },
    };
    expect(await updateProfile(answering(400, zones).client, ID, { zones: [] })).toEqual({
      status: "invalid",
      fields: ["zones"],
    });
    const other = {
      error: { code: "VALIDATION_FAILED", fields: [{ name: "zones.0", reason: "x" }] },
    };
    expect(await updateProfile(answering(400, other).client, ID, { zones: [] })).toEqual({
      status: "invalid",
      fields: ["form"],
    });
    expect(await updateProfile(answering(400, { error: { fields: [] } }).client, ID, {})).toEqual({
      status: "invalid",
      fields: ["form"],
    });
  });
  it.each([
    [401, undefined, "unauthorized"],
    [403, undefined, "forbidden"],
    [404, undefined, "notFound"],
    [409, busy, "busy"],
    [409, { error: { code: "STATE_CONFLICT", fields: [] } }, "unavailable"],
    [500, undefined, "unavailable"],
    [502, undefined, "unsure"],
    [504, undefined, "unsure"],
  ])("%i is %s", async (code, body, expected) => {
    expect(await updateProfile(answering(code, body).client, ID, { zones: [] })).toEqual({
      status: expected,
    });
  });
});

describe("revokeDevice", () => {
  it("a thrown fetch may have been applied: unsure, not unavailable", async () => {
    expect(await revokeDevice(throwing(), "d1")).toEqual({ status: "unsure" });
  });
  it("204 is ok and calls DELETE /v1/devices/{id}", async () => {
    const { client, seen } = answering(204);
    expect(await revokeDevice(client, "d1")).toEqual({ status: "ok" });
    expect(seen[0]?.line).toBe("DELETE /v1/devices/d1");
  });
  it.each([
    [401, undefined, "unauthorized"],
    [403, undefined, "forbidden"],
    [404, undefined, "notFound"],
    [409, busy, "busy"],
    [500, undefined, "unavailable"],
    [502, undefined, "unsure"],
    [504, undefined, "unsure"],
  ])("%i is %s", async (code, body, expected) => {
    expect(await revokeDevice(answering(code, body).client, "d1")).toEqual({ status: expected });
  });
});
