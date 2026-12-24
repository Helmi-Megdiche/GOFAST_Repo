import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addressSearchOptions } from "../address-search/wiring.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { Db } from "../db/index.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// CMD-02: the route against the real database and a fake Photon over HTTP.

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let photon: Server;
let url: string;
const asked: URL[] = [];
const ZONE = randomUUID();

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 4);
  // A synthetic square far from the real délégations. Its outline is a triangle half, so a point of its box can be outside it.
  await testDb.superClient.query(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Testville', 'تستفيل', 'Testville', 'Tunis',
        ST_Multi(ST_GeomFromText('POLYGON((8 33, 8.1 33, 8 33.1, 8 33))', 4326))::geography, true)`,
    [ZONE],
  );
  const feature = (name: string, x: number, y: number) => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: [x, y] },
    properties: { name, city: "Ville" },
  });
  photon = createServer((req, res) => {
    asked.push(new URL(req.url!, "http://photon"));
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        type: "FeatureCollection",
        features: [
          feature("Rue des Essais", 8.0200004, 33.02),
          feature("Impasse des Essais", 8.09, 33.09),
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => photon.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(photon.address() as AddressInfo).port}`;
  app = await appWith(url);
});
afterAll(async () => {
  await app?.close();
  photon?.close();
  await db?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

function appWith(searchUrl: string) {
  const deps = { db, redis, authSecret: "s".repeat(40) };
  return createApp(
    { trustProxy: false },
    mergeOptions(pricingOptions(deps), addressSearchOptions({ ...deps, url: searchUrl })),
  );
}
const post = (on: NestFastifyApplication, path: string, payload: object, ip: string) =>
  on.inject({ method: "POST", url: path, payload, remoteAddress: ip });
const search = (text: string, ip = "198.51.100.1", on = app) =>
  post(on, "/v1/address-searches", { text }, ip);

describe("POST /v1/address-searches", () => {
  it("CMD-02 R201: the database says the zone of each pin, inside and outside", async () => {
    const res = await search("rue des essais testville");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      available: true,
      suggestions: [
        expect.objectContaining({
          name: "Rue des Essais",
          area: "Ville",
          pin: { x: 8.02, y: 33.02 },
          zone_id: ZONE,
        }),
        expect.objectContaining({ name: "Impasse des Essais", zone_id: null }),
      ],
    });
    // the named délégation gives a boxed ask, from core.zones
    expect(asked.map((u) => u.searchParams.get("bbox"))).toContain("8,33,8.1,33.1");
  });

  it("CMD-02: a search server that is down gives 200, available false", async () => {
    const down = await appWith("http://127.0.0.1:1");
    const res = await search("rue des essais", "198.51.100.2", down);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ available: false, suggestions: [] });
    await down.close();
  });

  it("CMD-02: 400 for 2 characters", async () => {
    expect((await search("ru")).statusCode).toBe(400);
  });

  it("CMD-02: 429 after 60 in a minute, and a zone check from the same address still works", async () => {
    const ip = "198.51.100.3";
    for (let i = 0; i < 60; i++) expect((await search("rue", ip)).statusCode).toBe(200);
    const over = await search("rue", ip);
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("TOO_MANY_ATTEMPTS");
    const check = await post(app, "/v1/zone-checks", { pin: { x: 8.02, y: 33.02 } }, ip);
    expect(check.statusCode).toBe(200);
    expect(check.json().zone_id).toBe(ZONE);
  });
});
