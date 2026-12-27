import { describe, expect, it } from "vitest";
import { messages, locales } from "@fastgo/i18n";
import { createApiClient } from "./api";
import { dateOnlyToInstant } from "./dates";
import {
  PAPER_KINDS,
  PAPER_STATES,
  PLATFORMS,
  VEHICLE_KINDS,
  createDriver,
  fetchDriverCash,
  fetchDriverPerformance,
  fetchDriverRatings,
  formatStarsAverage,
  floorPercent,
  meterPercent,
  paperStatus,
  fetchDevices,
  fetchDriver,
  fetchDrivers,
  fetchZones,
  formFromProfile,
  isBlocked,
  newDriverOf,
  openPhoneRegistration,
  patchBody,
  revokeDevice,
  updateProfile,
  setWeeklyHours,
  renameDriver,
  cancelPhoneRegistration,
  closeAccess,
  closeUnreachableAccess,
  reopenAccess,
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
  licence_until: "2029-03-20",
  vehicle: { id: "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01", name: "Moto Sym", plate: "123 TU 4567" },
};
const item = (over: Partial<DriverItem> = {}): DriverItem => ({
  driver_id: ID,
  name: "Sami T.",
  phone: "+21620123000",
  on_duty: true,
  last_seen_at: null,
  device_platform: null,
  vehicle_kind: "moto",
  vehicle: null,
  zones: [Z1],
  licence_until: "2029-03-20",
  insurance_until: "2027-05-14",
  inspection_until: null,
  papers: { licence: "ok", insurance: "ok", inspection: "missing" },
  renewals: [],
  phone_registration_until: null,
  access_closed_at: null,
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
  it("an emptied date is null; a typed date goes as typed (no time)", () => {
    expect(patchBody(profile, { ...form(), licence: "" })).toEqual({ licence_until: null });
    expect(patchBody(profile, { ...form(), licence: "2031-01-02" })).toEqual({
      licence_until: "2031-01-02",
    });
  });
  it("sends again the fields of a save that had no answer, the old value too", () => {
    expect(patchBody(profile, form(), new Set(["licence_until"]))).toEqual({
      licence_until: profile.licence_until,
    });
    expect(patchBody(profile, form(), new Set(["zones"]))).toEqual({ zones: profile.zones });
  });
  it("GES-03: a driver never set up: the form starts empty, with no vehicle paper in it", () => {
    const blank: DriverProfile = { driver_id: ID, zones: [], licence_until: null, vehicle: null };
    expect(formFromProfile(blank)).toEqual({ zones: [], licence: "" });
    expect(patchBody(blank, formFromProfile(blank))).toBeNull();
  });
});

describe("papers", () => {
  const papers = (over: Partial<DriverItem["papers"]> = {}): DriverItem["papers"] => ({
    licence: "ok",
    insurance: "ok",
    inspection: "ok",
    ...over,
  });
  it("R302: only ok on insurance and inspection lets a driver be assigned (the state is the API's)", () => {
    expect(isBlocked(item({ papers: papers() }))).toBe(false);
    expect(isBlocked(item({ papers: papers({ insurance: "expired" }) }))).toBe(true);
    expect(isBlocked(item({ papers: papers({ inspection: "missing" }) }))).toBe(true);
  });
  it("BO-11 the licence never blocks an assignment", () => {
    expect(isBlocked(item({ papers: papers({ licence: "expired" }) }))).toBe(false);
    expect(isBlocked(item({ papers: papers({ licence: "missing" }) }))).toBe(false);
  });
  it("BO-11 one badge per paper, from `papers` and `renewals` only: missing, expired, ends in N days, valid", () => {
    const d = item({
      papers: papers({ licence: "missing", insurance: "expired" }),
      renewals: [
        { paper: "insurance", until: "2026-12-01", days_left: -14 },
        { paper: "inspection", until: "2027-01-12", days_left: 28 },
      ],
    });
    expect(paperStatus(d, "licence")).toEqual({ kind: "missing" });
    expect(paperStatus(d, "insurance")).toEqual({ kind: "expired" });
    expect(paperStatus(d, "inspection")).toEqual({ kind: "ends", days: 28 });
    expect(paperStatus(item({ papers: papers() }), "inspection")).toEqual({ kind: "ok" });
    const today = item({
      papers: papers(),
      renewals: [{ paper: "licence", until: "2026-12-15", days_left: 0 }],
    });
    expect(paperStatus(today, "licence")).toEqual({ kind: "ends", days: 0 });
  });
  it("a date is the same calendar day in Africa/Tunis", () => {
    expect(new Date(dateOnlyToInstant("2027-05-14")).toISOString()).toBe(
      "2027-05-14T12:00:00.000Z",
    );
  });
});

describe("BO-11 the figures of a driver", () => {
  it("a percentage rounds down, so 99,6 % never reads as 100 %; no total is no figure", () => {
    expect(floorPercent(208, 214)).toBe(97);
    expect(floorPercent(249, 250)).toBe(99);
    expect(floorPercent(7, 7)).toBe(100);
    expect(floorPercent(0, 3)).toBe(0);
    expect(floorPercent(0, 0)).toBeNull();
  });
  it("ESP-07 the average note has one decimal, rounded down, in the locale's sign", () => {
    expect(formatStarsAverage(58, 12, "fr")).toBe("4,8");
    expect(formatStarsAverage(499, 100, "fr")).toBe("4,9");
    expect(formatStarsAverage(5, 1, "fr")).toBe("5,0");
    expect(formatStarsAverage(58, 12, "en")).toBe("4.8");
    expect(formatStarsAverage(58, 12, "ar")).toMatch(/^4[.,٫]8$/);
    expect(formatStarsAverage(0, 0, "fr")).toBeNull();
  });
  it("the meter is the held amount over the ceiling, never past the end", () => {
    expect(meterPercent(0, 500_000)).toBe(0);
    expect(meterPercent(180_000, 500_000)).toBe(36);
    expect(meterPercent(510_000, 500_000)).toBe(100);
    expect(meterPercent(0, 0)).toBe(0);
    expect(meterPercent(1_000, 0)).toBe(100);
  });
  it.each([
    ["fetchDriverPerformance", fetchDriverPerformance, `GET /v1/drivers/${ID}/performance`],
    ["fetchDriverCash", fetchDriverCash, `GET /v1/drivers/${ID}/cash`],
    ["ESP-07 fetchDriverRatings", fetchDriverRatings, `GET /v1/drivers/${ID}/ratings`],
  ] as const)("%s reads its own route and maps the failures", async (_n, read, line) => {
    const { client, seen } = answering(200, { driver_id: ID });
    expect(await read(client, ID)).toEqual({ status: "ok", data: { driver_id: ID } });
    expect(seen[0]?.line).toBe(line);
    for (const [code, status] of [
      [401, "unauthorized"],
      [403, "forbidden"],
      [503, "unavailable"],
    ] as const)
      expect(await read(answering(code).client, ID)).toEqual({ status });
    expect(await read(throwing(), ID)).toEqual({ status: "unavailable" });
  });
});

describe("labels of every enum, in the three languages", () => {
  it.each(locales)("%s has a label for each paper state, vehicle and platform", (locale) => {
    const d = messages[locale].backoffice.drivers;
    for (const paper of PAPER_KINDS)
      for (const s of [...PAPER_STATES, "ends" as const])
        expect(d.papers[paper][s], `${paper}.${s}`).toBeTruthy();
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
    const { client, seen } = answering(200, {
      items: [item()],
      next_cursor: "n1",
      renewals_total: 2,
    });
    expect(await fetchDrivers(client, "c0")).toEqual({
      status: "ok",
      items: [item()],
      nextCursor: "n1",
      renewalsTotal: 2,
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

const errorOf = (...fields: [string, string][]) => ({
  error: { code: "X", fields: fields.map(([name, reason]) => ({ name, reason })) },
});

describe("BO-11 DR19 the new driver and the phone registration", () => {
  const body = { name: "Sami T.", phone: "+21620123000" };

  it("the form: name trimmed, a Tunisian number in any usual writing; nothing else is sent", () => {
    expect(newDriverOf("  Sami T. ", "20 123 000")).toEqual({ body });
    expect(newDriverOf("Sami T.", "0021620123000")).toEqual({ body });
    expect(newDriverOf(" ", "2012300")).toEqual({ problems: { name: true, phone: true } });
    expect(newDriverOf("Sami T.", "+33612345678")).toEqual({
      problems: { name: false, phone: true },
    });
  });

  it("create: POSTs the body with no key and reads the driver of a 201", async () => {
    const { client, seen } = answering(201, item());
    expect(await createDriver(client, body)).toEqual({ status: "ok", driver: item() });
    expect(seen.map((c) => [c.line, c.body])).toEqual([["POST /v1/drivers", body]]);
    expect(seen[0]!.headers["idempotency-key"]).toBeUndefined();
  });

  it("registration: POSTs the number to the driver's route", async () => {
    const { client, seen } = answering(200, item());
    expect(await openPhoneRegistration(client, ID, body.phone)).toEqual({
      status: "ok",
      driver: item(),
    });
    expect(seen.map((c) => [c.line, c.body])).toEqual([
      [`POST /v1/drivers/${ID}/phone-registration`, { phone: body.phone }],
    ]);
  });

  const shared: [number, unknown, object][] = [
    [422, errorOf(["phone", "phoneTaken"]), { status: "phoneTaken" }],
    [400, errorOf(["phone", "invalid"]), { status: "invalid", fields: ["phone"] }],
    [400, errorOf(["zzz", "invalid"]), { status: "invalid", fields: ["form"] }],
    [401, errorOf(), { status: "unauthorized" }],
    [403, errorOf(), { status: "forbidden" }],
    [409, busy, { status: "busy" }],
    [429, errorOf(), { status: "tooMany", seconds: 60 }],
    [500, errorOf(), { status: "unavailable" }],
    [502, errorOf(), { status: "unsure" }],
    [504, errorOf(), { status: "unsure" }],
  ];
  it.each(shared)("both calls map %i %j", async (status, reply, expected) => {
    expect(await createDriver(answering(status, reply).client, body)).toEqual(expected);
    expect(await openPhoneRegistration(answering(status, reply).client, ID, body.phone)).toEqual(
      expected,
    );
  });

  it("registration: 404 is notFound, and a 409 is told apart by field and reason", async () => {
    const open = (status: number, reply: unknown) =>
      openPhoneRegistration(answering(status, reply).client, ID, body.phone);
    expect(await open(404, errorOf())).toEqual({ status: "notFound" });
    expect(await open(409, errorOf(["phone", "activePhone"]))).toEqual({ status: "activePhone" });
    expect(await open(409, busy)).toEqual({ status: "busy" });
  });

  it("a cut is unsure", async () => {
    expect(await createDriver(throwing(), body)).toEqual({ status: "unsure" });
    expect(await openPhoneRegistration(throwing(), ID, body.phone)).toEqual({ status: "unsure" });
  });
});

// ZB3 BO-11 DR19: the end of a driver.
const conflict = (...fields: { name: string; reason: string }[]) => ({
  error: { code: "STATE_CONFLICT", fields },
});
const reason = (value: string) => ({ name: "driver", reason: value });

describe("ZB3 BO-11 DR19 the closed list", () => {
  const empty = { items: [], next_cursor: null, renewals_total: 0 };
  it("asks closed=true only for the closed accesses", async () => {
    const open = answering(200, empty);
    await fetchDrivers(open.client, null);
    await fetchDrivers(open.client, "abc", true);
    expect(open.seen.map((s) => s.line)).toEqual([
      "GET /v1/drivers?limit=20",
      "GET /v1/drivers?limit=20&cursor=abc&closed=true",
    ]);
  });
});

const WRITES = [
  {
    name: "renameDriver",
    line: `PATCH /v1/drivers/${ID}`,
    body: { name: "Sami Trabelsi" },
    run: (c: ReturnType<typeof createApiClient>) => renameDriver(c, ID, "Sami Trabelsi"),
  },
  {
    name: "cancelPhoneRegistration",
    line: `DELETE /v1/drivers/${ID}/phone-registration`,
    body: undefined,
    run: (c: ReturnType<typeof createApiClient>) => cancelPhoneRegistration(c, ID),
  },
  {
    name: "closeAccess",
    line: `POST /v1/drivers/${ID}/close`,
    body: undefined,
    run: (c: ReturnType<typeof createApiClient>) => closeAccess(c, ID),
  },
  {
    name: "reopenAccess",
    line: `POST /v1/drivers/${ID}/reopen`,
    body: undefined,
    run: (c: ReturnType<typeof createApiClient>) => reopenAccess(c, ID),
  },
];

describe.each(WRITES)("ZB3 BO-11 DR19 $name", ({ line, body, run }) => {
  it("sends the call with no idempotency key and gives the driver back", async () => {
    const { client, seen } = answering(200, item());
    expect(await run(client)).toEqual({ status: "ok", driver: item() });
    expect(seen.map((s) => [s.line, s.body])).toEqual([[line, body]]);
    expect(seen[0]!.headers["idempotency-key"]).toBeUndefined();
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [500, "unavailable"],
    [502, "unsure"],
    [504, "unsure"],
  ])("maps %i to %s", async (code, status) => {
    expect(await run(answering(code).client)).toEqual({ status });
  });
  it("a busy 409 wrote nothing; a cut is unsure", async () => {
    expect(await run(answering(409, busy).client)).toEqual({ status: "busy" });
    expect(await run(throwing())).toEqual({ status: "unsure" });
  });
});

describe("WA5 BO-11 DR19 closeUnreachableAccess", () => {
  it("sends the reason, trimmed, with no idempotency key", async () => {
    const { client, seen } = answering(200, item());
    expect(await closeUnreachableAccess(client, ID, "  Injoignable  ")).toEqual({
      status: "ok",
      driver: item(),
    });
    expect(seen.map((s) => [s.line, s.body])).toEqual([
      [`POST /v1/drivers/${ID}/close-unreachable`, { reason: "Injoignable" }],
    ]);
    expect(seen[0]!.headers["idempotency-key"]).toBeUndefined();
  });
  it("says that work was given meanwhile", async () => {
    const { client } = answering(409, conflict(reason("workChanged")));
    expect(await closeUnreachableAccess(client, ID, "x")).toEqual({ status: "workChanged" });
  });
  it.each([
    [400, "invalid"],
    [403, "forbidden"],
    [404, "notFound"],
    [409, "unavailable"],
    [500, "unavailable"],
    [504, "unsure"],
  ])("maps %i to %s", async (code, status) => {
    expect(await closeUnreachableAccess(answering(code).client, ID, "x")).toEqual({ status });
  });
  it("a busy 409 wrote nothing; a cut is unsure", async () => {
    expect(await closeUnreachableAccess(answering(409, busy).client, ID, "x")).toEqual({
      status: "busy",
    });
    expect(await closeUnreachableAccess(throwing(), ID, "x")).toEqual({ status: "unsure" });
  });
});

describe("ZB3 BO-11 DR19 the refusals", () => {
  it("rename: a 400 is invalid, a closed access is said", async () => {
    expect(await renameDriver(answering(400).client, ID, "x")).toEqual({ status: "invalid" });
    const closed = answering(409, conflict(reason("accessClosed")));
    expect(await renameDriver(closed.client, ID, "x")).toEqual({ status: "accessClosed" });
  });
  it("close: every reason the API gives, in a fixed order", async () => {
    const { client } = answering(
      409,
      conflict(reason("openCashSession"), reason("openMission"), reason("parcelsHeld")),
    );
    expect(await closeAccess(client, ID)).toEqual({
      status: "refused",
      reasons: ["openMission", "parcelsHeld", "openCashSession"],
    });
  });
  it("close: a 409 with no known reason is not called a refusal", async () => {
    expect(await closeAccess(answering(409).client, ID)).toEqual({ status: "unavailable" });
  });
  it("the profile, the hours and the registration say that the access was closed", async () => {
    const closed = () => answering(409, conflict(reason("accessClosed"))).client;
    expect(await updateProfile(closed(), ID, { zones: [] })).toEqual({ status: "accessClosed" });
    expect(await setWeeklyHours(closed(), ID, [])).toEqual({ status: "accessClosed" });
    expect(await openPhoneRegistration(closed(), ID, "+21620123000")).toEqual({
      status: "accessClosed",
    });
  });
});
