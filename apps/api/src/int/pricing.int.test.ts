import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { Db } from "../db/index.ts";
import { pricingOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";
import { addPriceList, removePriceLists } from "./price-grid.ts";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let clock = Date.parse("2026-11-20T10:00:00.000Z");

// Same squares as pricing-db.int.test.ts (not real délégations).
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID(), paused: randomUUID() };
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 4);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo', 'Ariana', ${square(10.1, 36)}, true),
       ($3, 'Charlie', 'شارلي', 'Charlie', 'Manouba', ${square(10.3, 36)}, false)`,
    [ZONES.alpha, ZONES.bravo, ZONES.paused],
  );
  app = await createApp(
    { trustProxy: false },
    pricingOptions({ db, redis, authSecret: "s".repeat(40), now: () => new Date(clock) }),
  );
});
afterAll(async () => {
  await app?.close();
  await db?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

const post = (url: string, payload: unknown, ip = "198.51.100.1") =>
  app.inject({ method: "POST", url, payload: payload as object, remoteAddress: ip });
const quoteBody = (over: Record<string, unknown> = {}) => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: 1000 }],
  departure: { text: "12 Rue Secrète du Test", pin: { x: 10.05, y: 36.05 } },
  arrival: { text: "34 Avenue Confidentielle", pin: { x: 10.15, y: 36.05 } },
  ...over,
});
const count = async () => Number((await q("select count(*) as n from core.quotes")).rows[0].n);

describe("GET /v1/services", () => {
  it("lists the offers in force, the zones of the picker and the extras, with nulls where GOFAST gave nothing", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/services" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.offers).toEqual([
      {
        code: "express",
        from_price_millimes: 15000,
        packaging_price_millimes: 2000,
        cutoff_time: null,
      },
      {
        code: "standard",
        from_price_millimes: 10000,
        packaging_price_millimes: 2000,
        cutoff_time: null,
      },
    ]);
    // The 48 real délégations (migration 0009) and the two active synthetic squares; the paused one is absent.
    const names = body.zones.map((z: { name: string }) => z.name);
    expect(names).toHaveLength(50);
    expect(names).toEqual(expect.arrayContaining(["Alpha", "Bravo"]));
    expect(names).not.toContain("Charlie");
    expect(
      body.zones.filter((z: { governorate: string }) => z.governorate === "Manouba"),
    ).toHaveLength(8);
    // GH-161: each zone names its governorate in Arabic and English too (the names of packages/i18n)
    const governorates = new Map<string, string[]>(
      body.zones.map((z: Record<string, string>) => [
        z.governorate!,
        [z.governorate_ar!, z.governorate_en!],
      ]),
    );
    expect(Object.fromEntries(governorates)).toEqual({
      Tunis: ["تونس", "Tunis"],
      Ariana: ["أريانة", "Ariana"],
      "Ben Arous": ["بن عروس", "Ben Arous"],
      Manouba: ["منوبة", "Manouba"],
    });
    expect(body.extras).toContainEqual({ code: "fragile", fee_millimes: null });
    expect(body.extras).toContainEqual({ code: "declaredValue", fee_millimes: null });
    // every zone names itself in the three languages (French, Arabic, English)
    const alpha = body.zones.find((z: { name: string }) => z.name === "Alpha");
    expect(alpha).toMatchObject({ name_ar: "ألفا", name_en: "Alpha" });
    const sidi = body.zones.find((z: { name: string }) => z.name === "Sidi Thabet");
    expect(sidi.name_ar).toMatch(/[\u0600-\u06FF]/);
  });
});

describe("GET /v1/zone-outlines", () => {
  type Item = {
    id: string;
    name: string;
    governorate: string;
    outline: number[][][][] | null;
  };

  it("FE-10 R201: the zones of the catalog with their outlines, no session, no inactive zone, the contract's keys only", async () => {
    const catalog = (await app.inject({ method: "GET", url: "/v1/services" })).json();
    const res = await app.inject({ method: "GET", url: "/v1/zone-outlines" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(["items"]);
    const items = body.items as Item[];
    expect(items.map((z) => z.id)).toEqual(catalog.zones.map((z: { id: string }) => z.id));
    expect(items.map((z) => z.id)).not.toContain(ZONES.paused);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual([
        "governorate",
        "governorate_ar",
        "governorate_en",
        "id",
        "name",
        "name_ar",
        "name_en",
        "outline",
      ]);
      const zone = catalog.zones.find((z: { id: string }) => z.id === item.id);
      expect(item).toEqual({ ...zone, outline: item.outline });
      // A closed MultiPolygon, longitude then latitude, in Grand Tunis (the synthetic squares are at 10..10.4, 36..36.1).
      expect(item.outline!.length).toBeGreaterThan(0);
      for (const ring of item.outline!.flat()) {
        expect(ring.length).toBeGreaterThanOrEqual(4);
        expect(ring[0]).toEqual(ring[ring.length - 1]);
        for (const [x, y] of ring) {
          expect(x).toBeGreaterThan(9.5);
          expect(x).toBeLessThan(10.6);
          expect(y).toBeGreaterThanOrEqual(36);
          expect(y).toBeLessThanOrEqual(37.3);
        }
      }
    }
  });

  it("FE-10: a zone with no outline is served with null", async () => {
    const id = randomUUID();
    await q(
      `insert into core.zones (id, name, name_ar, name_en, governorate, active) values ($1, 'Delta', 'دلتا', 'Delta', 'Tunis', true)`,
      [id],
    );
    try {
      const res = await app.inject({ method: "GET", url: "/v1/zone-outlines" });
      expect(res.json().items.find((z: Item) => z.id === id).outline).toBeNull();
    } finally {
      await q("delete from core.zones where id = $1", [id]);
    }
  });
});

describe("GET /v1/services?customer_id=", () => {
  it("R206 BO-04: a visitor gets 400 staffOnly, and a malformed id 400", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/v1/services?customer_id=${randomUUID()}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.fields).toEqual([{ name: "customer_id", reason: "staffOnly" }]);
    const bad = await app.inject({ method: "GET", url: "/v1/services?customer_id=abc" });
    expect([bad.statusCode, bad.json().error.code]).toEqual([400, "VALIDATION_FAILED"]);
  });
});

describe("R201_T04 POST /v1/zone-checks", () => {
  it("in zone from a pin, out of zone from a pin, from a picked zone, and a paused délégation", async () => {
    let res = await post("/v1/zone-checks", { pin: { x: 10.05, y: 36.05 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: "in_zone",
      zone_id: ZONES.alpha,
      zone_name: "Alpha",
      services: ["express", "standard"],
      reason: null,
    });
    res = await post("/v1/zone-checks", { pin: { x: 11, y: 37 } });
    expect(res.json()).toEqual({
      status: "out_of_zone",
      zone_id: null,
      zone_name: null,
      services: [],
      reason: "outOfZone",
    });
    expect((await post("/v1/zone-checks", { zone_id: ZONES.bravo })).json().zone_name).toBe(
      "Bravo",
    );
    expect((await post("/v1/zone-checks", { pin: { x: 10.35, y: 36.05 } })).json().status).toBe(
      "out_of_zone",
    );
    expect((await post("/v1/zone-checks", { zone_id: ZONES.paused })).json().status).toBe(
      "out_of_zone",
    );
  });
  it("takes exactly one of pin or zone_id, and never returns a polygon", async () => {
    expect((await post("/v1/zone-checks", {})).statusCode).toBe(400);
    expect(
      (await post("/v1/zone-checks", { pin: { x: 10, y: 36 }, zone_id: ZONES.alpha })).statusCode,
    ).toBe(400);
    const body = (await post("/v1/zone-checks", { zone_id: ZONES.alpha })).body;
    expect(body).not.toMatch(/coordinates|POLYGON|area/i);
  });
  it("answers 429 with Retry-After after 120 requests from one address, and counts another address apart", async () => {
    const ip = "198.51.100.77";
    for (let i = 0; i < 120; i++)
      expect((await post("/v1/zone-checks", { zone_id: ZONES.alpha }, ip)).statusCode).toBe(200);
    const limited = await post("/v1/zone-checks", { zone_id: ZONES.alpha }, ip);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("TOO_MANY_ATTEMPTS");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(
      (await post("/v1/zone-checks", { zone_id: ZONES.alpha }, "198.51.100.78")).statusCode,
    ).toBe(200);
  });
});

describe("POST /v1/quotes and GET /v1/quotes/{id}", () => {
  it("R204_T01: prices a pinned quote, keeps it, and reads it back", async () => {
    clock = Date.parse("2026-11-20T10:00:00.000Z");
    const res = await post("/v1/quotes", quoteBody({ packaging: true }));
    expect(res.statusCode).toBe(201);
    const quote = res.json();
    expect(quote.total_millimes).toBe(12000);
    expect(quote.lines.map((l: { kind: string }) => l.kind)).toEqual([
      "base",
      "distance",
      "weight",
      "options",
      "packaging",
      "surcharge",
      "discount",
      "vat",
      "stamp",
    ]);
    expect(quote).toMatchObject({
      tax_basis: null,
      amount_ht_millimes: null,
      amount_ttc_millimes: null,
      departure_pinned: true,
      arrival_pinned: true,
      surcharge: null,
      surcharges: [],
    });
    expect(quote).toMatchObject({
      departure: { zone_id: ZONES.alpha, zone_name: "Alpha" },
      arrival: { zone_id: ZONES.bravo, zone_name: "Bravo" },
    });
    expect(quote).not.toHaveProperty("zone_id");
    const read = await app.inject({ method: "GET", url: `/v1/quotes/${quote.id}` });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(quote);
  });
  it("R201_T04: out of zone is 422 with one entry per address, before any price, and no row is written", async () => {
    const before = await count();
    const res = await post(
      "/v1/quotes",
      quoteBody({ departure: { text: "Ailleurs", pin: { x: 11, y: 37 } }, service: "scheduled" }),
    );
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "departure", reason: "outOfZone" }],
    });
    expect(await count()).toBe(before);
  });
  it("R204: 20 parcels is 422 tooManyParcels, never 500, and nothing is stored", async () => {
    const before = await count();
    const res = await post(
      "/v1/quotes",
      quoteBody({ parcels: Array.from({ length: 20 }, () => ({ weight_g: 1000 })) }),
    );
    expect(res.statusCode).toBe(422);
    expect(res.json().error.fields).toEqual([{ name: "parcels", reason: "tooManyParcels" }]);
    expect(await count()).toBe(before);
  });
  it("R201_T04: a picked délégation works without a pin, and an unpinned address is flagged", async () => {
    const res = await post(
      "/v1/quotes",
      quoteBody({ departure: { text: "Rue sans pin", zone_id: ZONES.alpha } }),
    );
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ departure_pinned: false, arrival_pinned: true });
  });
  it("R201_T04: the pin wins over a zone_id that disagrees; no pin and no zone is addressUnconfirmed", async () => {
    const res = await post(
      "/v1/quotes",
      quoteBody({ departure: { text: "Rue", pin: { x: 10.05, y: 36.05 }, zone_id: ZONES.bravo } }),
    );
    expect(res.statusCode).toBe(201);
    const row = (
      await q("select departure_zone_id from core.quotes where id = $1", [res.json().id])
    ).rows[0];
    expect(row.departure_zone_id).toBe(ZONES.alpha);
    // the RESPONSE too (created and read back): the pin's zone, not the picked one
    expect(res.json().departure).toEqual({ zone_id: ZONES.alpha, zone_name: "Alpha" });
    const back = await app.inject({ method: "GET", url: `/v1/quotes/${res.json().id}` });
    expect(back.json().departure).toEqual({ zone_id: ZONES.alpha, zone_name: "Alpha" });
    const bad = await post("/v1/quotes", quoteBody({ arrival: { text: "Quelque part" } }));
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.fields).toEqual([{ name: "arrival", reason: "addressUnconfirmed" }]);
  });
  it("RV-18: no address text is stored anywhere in the quote row", async () => {
    await post("/v1/quotes", quoteBody());
    const rows = (await q("select row_to_json(c)::text as t from core.quotes c")).rows.map(
      (r) => r.t as string,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const t of rows) {
      expect(t).not.toContain("Secrète");
      expect(t).not.toContain("Confidentielle");
    }
  });
  it("R205_T05: 200 until the last millisecond, 410 QUOTE_EXPIRED from expires_at on", async () => {
    clock = Date.parse("2026-11-20T10:00:00.000Z");
    const quote = (await post("/v1/quotes", quoteBody())).json();
    clock = Date.parse(quote.expires_at) - 1;
    expect((await app.inject({ method: "GET", url: `/v1/quotes/${quote.id}` })).statusCode).toBe(
      200,
    );
    clock = Date.parse(quote.expires_at);
    const gone = await app.inject({ method: "GET", url: `/v1/quotes/${quote.id}` });
    expect(gone.statusCode).toBe(410);
    expect(gone.json().error.code).toBe("QUOTE_EXPIRED");
  });
  it("404 for an unknown id and 400 for a malformed one", async () => {
    expect(
      (await app.inject({ method: "GET", url: `/v1/quotes/${randomUUID()}` })).statusCode,
    ).toBe(404);
    expect((await app.inject({ method: "GET", url: "/v1/quotes/not-a-uuid" })).statusCode).toBe(
      400,
    );
  });
  it("R206_T52: a price that starts later does not apply early (read from the grids)", async () => {
    clock = Date.parse("2026-11-20T10:00:00.000Z");
    const now = await addPriceList(
      q,
      [{ service: "standard", millimes: 9000, zone: ZONES.bravo }],
      {
        validFrom: "2026-11-06T00:00:00Z",
      },
    );
    const later = await addPriceList(q, [{ service: "standard", millimes: 11000 }], {
      validFrom: "2026-12-01T00:00:00Z",
    });
    // arrival in Bravo: the zone row beats the default
    expect((await post("/v1/quotes", quoteBody())).json().total_millimes).toBe(9000);
    // arrival in Alpha: the default, and the later 11000 is not in force yet
    const toAlpha = quoteBody({ arrival: { text: "Rue", pin: { x: 10.05, y: 36.05 } } });
    expect((await post("/v1/quotes", toAlpha)).json().total_millimes).toBe(10000);
    clock = Date.parse("2026-12-01T00:00:00.000Z");
    expect((await post("/v1/quotes", toAlpha)).json().total_millimes).toBe(11000);
    clock = Date.parse("2026-11-20T10:00:00.000Z");
    await removePriceLists(q, [now, later]);
  });
});

describe('FE-02 R204 R206: the "from" price of GET /v1/services', () => {
  const offers = async () =>
    (await app.inject({ method: "GET", url: "/v1/services" })).json().offers as {
      code: string;
      from_price_millimes: number;
      packaging_price_millimes: number | null;
    }[];
  /** One light parcel, no option, to the cheapest zone (Bravo). */
  const total = async (service: string) =>
    (await post("/v1/quotes", quoteBody({ service }), "198.51.100.44")).json().total_millimes;

  it("R204 FE-02 the lowest over the zones: a cheaper zone, a dearer one, a service sold in one zone only, plus the grid's distance amount", async () => {
    clock = Date.parse("2026-11-20T10:00:00.000Z");
    const grid = await addPriceList(
      q,
      [
        { service: "standard", millimes: 8000, zone: ZONES.bravo },
        { service: "standard", millimes: 12000, zone: ZONES.alpha },
        { service: "standard", millimes: 1500, zone: ZONES.bravo, packaging: true },
        { service: "scheduled", millimes: 9000, zone: ZONES.bravo },
      ],
      { validFrom: "2026-11-10T00:00:00Z", distanceMillimes: 700 },
    );
    try {
      const got = await offers();
      expect(got.map((o) => [o.code, o.from_price_millimes, o.packaging_price_millimes])).toEqual([
        ["express", 15700, 2000],
        ["scheduled", 9700, null],
        ["standard", 8700, 1500],
      ]);
      for (const o of got)
        expect([o.code, await total(o.code)]).toEqual([o.code, o.from_price_millimes]);
    } finally {
      await removePriceLists(q, [grid]);
    }
  });

  it("R204 FE-02 a grid with no distance amount: the platform's is added, as in the quote", async () => {
    clock = Date.parse("2026-11-20T10:00:00.000Z");
    const before = (await q("select distance_millimes from core.pricing_settings")).rows[0]
      .distance_millimes as string;
    await q("update core.pricing_settings set distance_millimes = 500");
    try {
      const standard = (await offers()).find((o) => o.code === "standard")!;
      expect(standard.from_price_millimes).toBe(10500);
      expect(await total("standard")).toBe(10500);
    } finally {
      await q("update core.pricing_settings set distance_millimes = $1", [before]);
    }
  });
});
