import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Passwords } from "../auth/password.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { zonesOptions } from "../zones/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// ADM6 (BO-13, R201, DR18): the zones admin over HTTP against a real database. The drawn zones are squares far south of Grand Tunis, so the
// seeded délégations do not overlap them. Fake names.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let seeded: Json[];
// RV-08: the API reads this clock.
const clock = { now: Date.now() + 3_600_000 };

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  seeded = (await q("select id, name, name_ar, name_en from core.zones")).rows as Json[];
  db = new Db(testDb.url("fastgo_app"), 4);
  const now = () => new Date(clock.now);
  const deps = {
    db,
    redis,
    authSecret: SECRET,
    totpKey: Buffer.alloc(32, 7),
    now,
    passwords: new Passwords(),
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    zonesOptions({ db, now }),
    pricingOptions({ ...deps, limitPerMinute: 10_000 }),
    dispatchOptions({ authSecret: "s".repeat(40), db, now }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(db),
    },
  );
}, 240_000);

afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Res = { statusCode: number; json: () => Json };
const call = (method: "GET" | "POST" | "PATCH", url: string, cookie?: string, body?: object) =>
  app.inject({
    method,
    url,
    remoteAddress: "127.0.0.1",
    payload: body,
    headers: { origin: ORIGIN, ...(cookie ? { cookie: `session=${cookie}` } : {}) },
  }) as unknown as Promise<Res>;

async function account(role: string) {
  const kind = role === "individual" ? "customer" : "staff";
  const { id, v } = await one(
    `insert into core.accounts (kind, role, full_name) values ($1, $2, 'Compte Test')
     returning id, extract(epoch from sessions_valid_from)::text as v`,
    [kind, role],
  );
  return {
    id: id as string,
    cookie: await new SessionStore(redis).create(id, kind === "staff", v),
  };
}
let opsSession: Promise<{ id: string; cookie: string }> | undefined;
const ops = () => (opsSession ??= account("operations"));

// The body against the contract's schema (RV-12): it can fail.
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
const expectContract = (path: string, method: string, res: Res) => {
  const { schema } = spec.paths[path][method].responses[res.statusCode].content["application/json"];
  const validate = ajv.compile({ ...schema, components: spec.components });
  expect(validate(res.json()) ? true : JSON.stringify(validate.errors)).toBe(true);
};

type Point = { lat: number; lng: number };
/** A square of `size` degrees with its south-west corner at (lng, lat). */
const square = (lng: number, lat: number, size = 0.02): Point[] => [
  { lat, lng },
  { lat, lng: lng + size },
  { lat: lat + size, lng: lng + size },
  { lat: lat + size, lng },
];
const body = (name: string, points: Point[], extra: object = {}) => ({
  name,
  name_ar: `${name} (ar)`,
  name_en: `${name} (en)`,
  governorate: "Tunis",
  points,
  ...extra,
});
async function create(name: string, points: Point[], extra: object = {}) {
  const res = await call("POST", "/v1/zones", (await ops()).cookie, body(name, points, extra));
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  expectContract("/v1/zones", "post", res);
  return res.json() as { zone: Json; overlaps: Json[] };
}
async function patch(id: string, change: object) {
  const res = await call("PATCH", `/v1/zones/${id}`, (await ops()).cookie, change);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  expectContract("/v1/zones/{id}", "patch", res);
  return res.json() as { zone: Json; overlaps: Json[] };
}
const zoneOf = async (lng: number, lat: number) => {
  const res = await call("POST", "/v1/zone-checks", undefined, { pin: { x: lng, y: lat } });
  expect(res.statusCode).toBe(200);
  return res.json() as { status: string; zone_id: string | null };
};
async function mapZone(id: string): Promise<Json> {
  const res = await call("GET", "/v1/zones/map", (await ops()).cookie);
  expect(res.statusCode).toBe(200);
  expectContract("/v1/zones/map", "get", res);
  return res.json().items.find((z: Json) => z.id === id);
}
const audit = async (id: string) =>
  (
    await q(
      "select action, actor_id, actor_role, details from gestion.audit_events where entity = 'zone' and entity_id = $1 order by at, action",
      [id],
    )
  ).rows as Json[];
const zoneCount = async () => (await one("select count(*)::int as n from core.zones")).n as number;

describe("ADM6 BO-13 who reads and who writes the zones", () => {
  it("DR18: management, operations, logistics and admin read; operations, logistics and admin write; every other role is 403, no session 401", async () => {
    const { zone } = await create("Droits", square(8.0, 34.0));
    let n = 0;
    for (const role of [
      "management",
      "operations",
      "logistics",
      "admin",
      "agent",
      "customer_service",
      "accountant",
      "cashier",
      "individual",
    ]) {
      const { cookie } = await account(role);
      const reads = ["management", "operations", "logistics", "admin"].includes(role);
      const writes = reads && role !== "management";
      for (const url of ["/v1/zones", "/v1/zones/map"])
        expect((await call("GET", url, cookie)).statusCode, `${role} ${url}`).toBe(
          reads ? 200 : 403,
        );
      n += 1;
      const before = await zoneCount();
      const post = await call(
        "POST",
        "/v1/zones",
        cookie,
        body(`Droit ${role}`, square(8 + n * 0.1, 34.1)),
      );
      expect(post.statusCode, `${role} create`).toBe(writes ? 201 : 403);
      expect(await zoneCount()).toBe(before + (writes ? 1 : 0));
      const res = await call("PATCH", `/v1/zones/${zone.id}`, cookie, { name_en: `By ${role}` });
      expect(res.statusCode, `${role} update`).toBe(writes ? 200 : 403);
    }
    expect((await call("GET", "/v1/zones")).statusCode).toBe(401);
    expect((await call("GET", "/v1/zones/map")).statusCode).toBe(401);
    expect(
      (await call("POST", "/v1/zones", undefined, body("X", square(8, 34.5)))).statusCode,
    ).toBe(401);
  });

  it("DR18: the database definers refuse a role of their own accord", async () => {
    const agent = await account("agent");
    const management = await account("management");
    const run = (id: string, text: string) =>
      db.withActor({ accountId: id, role: "admin" } as never, (tx) => tx.execute(text));
    await expect(run(agent.id, "select core.zones_map(now(), null)")).rejects.toMatchObject({
      cause: { code: "42501" },
    });
    await expect(
      run(
        management.id,
        "select core.create_zone('Z', 'Z', 'Z', 'Tunis', '[]'::jsonb, true, now())",
      ),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(
      run(management.id, `select core.update_zone('${randomUUID()}', '{}'::jsonb, now())`),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
  });

  it("DR18: listZones pages by French name, switched-off zones included", async () => {
    const off = (await create("Zz liste", square(8.0, 34.6), { active: false })).zone;
    const all: Json[] = [];
    let cursor: string | null = null;
    const { cookie } = await ops();
    do {
      const res: Res = await call(
        "GET",
        `/v1/zones?limit=7${cursor ? `&cursor=${cursor}` : ""}`,
        cookie,
      );
      expect(res.statusCode).toBe(200);
      expectContract("/v1/zones", "get", res);
      all.push(...res.json().items);
      cursor = res.json().next_cursor;
    } while (cursor);
    const expected = (await q("select id from core.zones order by name, id")).rows.map((r) => r.id);
    expect(all.map((z) => z.id)).toEqual(expected);
    expect(all.find((z) => z.id === off.id)).toMatchObject({
      active: false,
      governorate: "Tunis",
      governorate_ar: expect.stringMatching(/\S/),
    });
    const bad = await call("GET", "/v1/zones?cursor=zzz", cookie);
    expect(bad.statusCode).toBe(400);
  });
});

describe("ADM6 BO-13 R201 a drawn zone counts in the zone checks", () => {
  it("DR18 R201: create puts the point inside, switching off takes it out, a redraw moves it", async () => {
    expect((await zoneOf(8.21, 34.71)).status).toBe("out_of_zone");
    const made = await create("  Carré neuf  ", square(8.2, 34.7));
    expect(made.zone).toMatchObject({
      name: "Carré neuf",
      active: true,
      drivers: 0,
      orders_today: 0,
      governorate_en: "Tunis",
    });
    expect(made.overlaps).toEqual([]);
    expect(await zoneOf(8.21, 34.71)).toMatchObject({ status: "in_zone", zone_id: made.zone.id });
    await patch(made.zone.id, { active: false });
    expect((await zoneOf(8.21, 34.71)).status).toBe("out_of_zone");
    await patch(made.zone.id, { active: true, points: square(8.3, 34.7) });
    expect((await zoneOf(8.21, 34.71)).status).toBe("out_of_zone");
    expect((await zoneOf(8.31, 34.71)).zone_id).toBe(made.zone.id);
  });

  it("DR18 R201: in two active zones the smaller one wins, and the overlaps over one hectare are named", async () => {
    const big = (await create("Ab grande", square(8.4, 34.7, 0.05))).zone;
    const small = await create("Zb petite", square(8.41, 34.71, 0.01));
    expect(small.overlaps).toEqual([
      { id: big.id, name: "Ab grande", name_ar: "Ab grande (ar)", name_en: "Ab grande (en)" },
    ]);
    expect((await zoneOf(8.415, 34.715)).zone_id).toBe(small.zone.id);
    expect((await zoneOf(8.44, 34.74)).zone_id).toBe(big.id);
    // Less than one hectare shared (about 9 m by 11 m), and a shared border: no overlap.
    expect((await create("Cb bord", square(8.45, 34.7))).overlaps).toEqual([]);
    expect((await create("Db coin", square(8.3999, 34.7499, 0.0002))).overlaps).toEqual([]);
    // Switched off: no overlaps to tell, and it is not named by the others.
    expect((await patch(small.zone.id, { active: false })).overlaps).toEqual([]);
    expect((await patch(big.id, { name_en: "Big" })).overlaps.map((z) => z.name)).not.toContain(
      "Zb petite",
    );
  });
});

describe("ADM6 BO-13 refusals", () => {
  it("DR18: crossing sides, a line and two distinct corners answer 400 badOutline on points", async () => {
    const before = await zoneCount();
    const [a, b, c, d] = square(8.6, 34.7) as [Point, Point, Point, Point];
    const bad = [
      [a, c, b, d],
      [a, b, { lat: a.lat, lng: a.lng + 0.04 }],
      [a, b, a],
    ];
    const { zone } = await create("Forme", square(8.7, 34.7));
    for (const points of bad) {
      for (const res of [
        await call("POST", "/v1/zones", (await ops()).cookie, body("Mauvaise", points)),
        await call("PATCH", `/v1/zones/${zone.id}`, (await ops()).cookie, { points }),
      ]) {
        expect(res.statusCode, JSON.stringify(points)).toBe(400);
        expect(res.json().error.fields).toEqual([{ name: "points", reason: "badOutline" }]);
      }
    }
    expect(await zoneCount()).toBe(before + 1);
    expect(await audit(zone.id)).toHaveLength(1);
  });

  it("DR18: a taken name is 422, letter case aside, on create and on rename, and of two concurrent creates one wins", async () => {
    await create("Étoile Test", square(8.8, 34.7));
    const other = (await create("Lune Test", square(8.9, 34.7))).zone;
    const { cookie } = await ops();
    const taken = [{ name: "name", reason: "zoneNameTaken" }];
    for (const res of [
      await call("POST", "/v1/zones", cookie, body("étoile TEST ", square(9.0, 34.7))),
      await call("PATCH", `/v1/zones/${other.id}`, cookie, { name: "ÉTOILE test" }),
    ]) {
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toMatchObject({ code: "RULE_REFUSED", fields: taken });
    }
    // Its own name in another case is not a conflict.
    expect((await patch(other.id, { name: "LUNE Test" })).zone.name).toBe("LUNE Test");
    for (const n of [0, 1, 2]) {
      const two = await Promise.all(
        [`Jumelle ${n}`, `JUMELLE ${n}`].map((name, i) =>
          call("POST", "/v1/zones", cookie, body(name, square(9.1 + i * 0.1, 34.7 + n * 0.1))),
        ),
      );
      expect(two.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    }
  });

  it("DR18: an outline more than 2 degrees wide or high is 400, and the other zones stay editable", async () => {
    const points = [
      { lat: -55.21646445147829, lng: -44.092896962171494 },
      { lat: -86.23234809131938, lng: 0 },
      { lat: 0, lng: 114.12791252560112 },
      { lat: 87.32790027998323, lng: -59.752960835579714 },
      { lat: 0, lng: 100.9750446479809 },
    ];
    for (const bad of [points, square(9, 34, 2.5)]) {
      const res = await call("POST", "/v1/zones", (await ops()).cookie, body("Monde", bad));
      expect(res.statusCode, JSON.stringify(res.json())).toBe(400);
      expect(res.json().error.fields).toEqual([{ name: "points", reason: "badOutline" }]);
    }
    const { id } = await one("select id from core.zones where name = 'Le Bardo'");
    await patch(id, { name_en: "Bardo" });
  });

  it("DR18: a name with a NUL character, which the database cannot hold, is 400", async () => {
    const res = await call(
      "POST",
      "/v1/zones",
      (await ops()).cookie,
      body("Nul\u0000", square(9.0, 34.9), { name_ar: "n", name_en: "n" }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error.fields).toEqual([{ name: "name", reason: "invalid" }]);
  });

  it("DR18: a name another zone has in any of its three names, accents and case aside, is 422 on each colliding field", async () => {
    await create("Source", square(9.0, 35.0), {
      name_ar: "Sourcé arabe",
      name_en: "Source english",
      active: false,
    });
    const other = (await create("Autre", square(9.1, 35.0))).zone;
    const { cookie } = await ops();
    const taken = (...names: string[]) => names.map((name) => ({ name, reason: "zoneNameTaken" }));
    const before = await zoneCount();
    const post = await call(
      "POST",
      "/v1/zones",
      cookie,
      body("Neuve", square(9.2, 35.0), { name_ar: "SOURCE ENGLISH", name_en: "source arabe " }),
    );
    expect(post.statusCode).toBe(422);
    expect(post.json().error.fields).toEqual(taken("name_ar", "name_en"));
    const all = await call("POST", "/v1/zones", cookie, {
      ...body("x", square(9.2, 35.0)),
      name: "SOURCE",
      name_ar: "source",
      name_en: "Sourcé",
    });
    expect(all.json().error.fields).toEqual(taken("name", "name_ar", "name_en"));
    const renamed = await call("PATCH", `/v1/zones/${other.id}`, cookie, {
      name_en: "Sourcè Arabe",
    });
    expect(renamed.statusCode).toBe(422);
    expect(renamed.json().error.fields).toEqual(taken("name_en"));
    expect(await zoneCount()).toBe(before);
    expect(await audit(other.id)).toHaveLength(1);
    // A role that may not write learns nothing about the names.
    const management = await account("management");
    const refused = await call("PATCH", `/v1/zones/${other.id}`, management.cookie, {
      name: "Source",
    });
    expect(refused.statusCode).toBe(403);
    // One zone's three names may be equal.
    await create("Pareille", square(9.3, 35.0), { name_ar: "Pareille", name_en: "pareille" });
    // An old collision does not block another edit, nor a new case of the same name.
    await q("update core.zones set name_en = 'Source english' where id = $1", [other.id]);
    await patch(other.id, { name_en: "Source english", active: false });
    await patch(other.id, { name_en: "SOURCE English" });
    for (const n of [0, 1, 2]) {
      const two = await Promise.all(
        [0, 1].map((i) =>
          call("POST", "/v1/zones", cookie, {
            ...body(`Course ${n} ${i}`, square(9.4 + i * 0.1, 35.0 + n * 0.1)),
            [i ? "name_ar" : "name_en"]: `Commun ${n}`,
          }),
        ),
      );
      expect(two.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    }
  });

  it("DR18: every seeded zone stays editable", async () => {
    expect(seeded.length).toBeGreaterThanOrEqual(48);
    for (const { id, ...names } of seeded) await patch(id, names);
  });

  it("DR18: a lone surrogate, or a name that is empty once trimmed, is 400 on that field", async () => {
    const { zone } = await create("Texte", square(9.0, 35.5));
    const { cookie } = await ops();
    const before = await zoneCount();
    for (const [field, value, reason] of [
      ["name", "a\ud800", "invalid"],
      ["name_ar", "\udc00", "invalid"],
      ["name_en", "\u0085", "required"],
      ["name", " \u0085 ", "required"],
    ] as const) {
      for (const res of [
        await call("POST", "/v1/zones", cookie, {
          ...body("Texte deux", square(9.1, 35.5)),
          [field]: value,
        }),
        await call("PATCH", `/v1/zones/${zone.id}`, cookie, { [field]: value }),
      ]) {
        expect(res.statusCode, JSON.stringify([field, value])).toBe(400);
        expect(res.json().error.fields).toEqual([{ name: field, reason }]);
      }
    }
    expect(await zoneCount()).toBe(before);
    expect((await patch(zone.id, { name: "\u0085Texte net\u0085" })).zone.name).toBe("Texte net");
  });

  it("DR18: a corner sent twice in a row is stored once", async () => {
    const [a, b, c] = square(9.0, 35.7) as [Point, Point, Point];
    const { zone } = await create("Doublons", [a, a, b, c, c, a]);
    expect(zone.points).toEqual([a, b, c]);
    const res = await call(
      "POST",
      "/v1/zones",
      (await ops()).cookie,
      body("Deux coins", [a, a, b, b]),
    );
    expect(res.statusCode).toBe(400);
  });

  it("DR18: an unknown zone is 404", async () => {
    const res = await call("PATCH", `/v1/zones/${randomUUID()}`, (await ops()).cookie, {
      active: false,
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("ADM6 BO-13 the audit log and the outline", () => {
  it("DR18: the audit keeps before and after of the changed fields only; an unchanged PATCH writes nothing", async () => {
    const points = square(9.4, 34.7);
    const { zone } = await create("Journal", points);
    const { id: actor } = await ops();
    expect(await audit(zone.id)).toEqual([
      {
        action: "zone.create",
        actor_id: actor,
        actor_role: "operations",
        details: {
          before: {},
          after: {
            name: "Journal",
            name_ar: "Journal (ar)",
            name_en: "Journal (en)",
            governorate: "Tunis",
            active: true,
            points,
          },
        },
      },
    ]);
    const version = async () =>
      (await one("select xmin::text as v from core.zones where id = $1", [zone.id])).v;
    const v = await version();
    await patch(zone.id, { name: " Journal ", governorate: "Tunis", active: true, points });
    expect(await version()).toBe(v);
    expect(await audit(zone.id)).toHaveLength(1);
    const moved = square(9.5, 34.7);
    await patch(zone.id, { name: "Journal", name_en: "Log", points: moved });
    expect((await audit(zone.id))[1]).toMatchObject({
      action: "zone.update",
      details: {
        before: { name_en: "Journal (en)", points },
        after: { name_en: "Log", points: moved },
      },
    });
    expect(Object.keys((await audit(zone.id))[1]!.details.after).sort()).toEqual([
      "name_en",
      "points",
    ]);
    // A délégation has no editable outline: only its number of corners is kept.
    const { id, n } = await one(
      "select id, (public.ST_NPoints(area::public.geometry))::int as n from core.zones where name = 'La Marsa'",
    );
    expect((await mapZone(id)).points).toBeNull();
    await patch(id, { points: square(9.6, 34.7) });
    const before = (await audit(id))[0]!.details.before.points;
    expect(before.corners).toBeGreaterThan(200);
    expect(before.corners).toBeLessThan(n);
  });

  it("DR18: the corners come back exactly, and can be sent back", async () => {
    const points = [
      { lat: 34.700123456789, lng: 9.700987654321 },
      { lat: 34.700000001, lng: 9.72345678901234 },
      { lat: 34.72, lng: 9.71 },
    ];
    const { zone } = await create("Exacte", points);
    expect(zone.points).toEqual(points);
    expect((await mapZone(zone.id)).points).toEqual(points);
    expect(zone.outline).toHaveLength(1);
    expect(zone.center.lat).toBeGreaterThan(34.7);
    // A closing point sent by the client is not kept twice.
    const closed = square(9.8, 34.7);
    expect((await create("Fermée", [...closed, closed[0]!])).zone.points).toEqual(closed);
    // A zone with no outline, and one in two shapes: listed, nothing to edit.
    const { id: none } = await one(
      "insert into core.zones (name, name_ar, name_en, governorate, active) values ('Sans contour', 'س', 'Sans contour', 'Ariana', false) returning id",
    );
    expect(await mapZone(none)).toMatchObject({ center: null, outline: null, points: null });
    const { id: two } = await one(
      `insert into core.zones (name, name_ar, name_en, governorate, area) values ('Deux formes', 'د', 'Deux formes', 'Ariana',
         'SRID=4326;MULTIPOLYGON(((11 34,11.1 34,11.1 34.1,11 34)),((11.3 34,11.4 34,11.4 34.1,11.3 34)))'::public.geography) returning id`,
    );
    expect((await mapZone(two)).points).toBeNull();
  });
});

describe("ADM6 BO-13 the counts of the day", () => {
  it("DR18: drivers with an active account, orders picked up there since Tunis midnight, canceled ones left out", async () => {
    const { zone } = await create("Comptée", square(10.6, 34.0));
    for (const status of ["active", "active", "closed"]) {
      const { id } = await one(
        "insert into core.accounts (kind, role, full_name, status, closed_at) values ('staff', 'driver', $1, $2, case when $2 = 'closed' then now() end) returning id",
        [status === "closed" ? null : "Livreur Test", status], // a closed account holds no identity (0016)
      );
      await q("insert into core.driver_zones (driver_id, zone_id) values ($1, $2)", [id, zone.id]);
    }
    const hour = 3_600_000;
    const midnight = Math.floor((clock.now + hour) / (24 * hour)) * 24 * hour - hour; // Tunis is UTC+1
    let seq = 0;
    const order = async (
      createdAt: number,
      status: string,
      departure: string | null,
      addressZone: string | null,
    ) => {
      seq += 1;
      const owner = (await account("individual")).id;
      const { id: address } = await one(
        "insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Rue du Test', $2) returning id",
        [owner, addressZone],
      );
      const { id: recipient } = await one(
        "insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', $2, $3) returning id",
        [owner, `+2162088${1000 + seq}`, address],
      );
      await q(
        `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                  pickup_address_id, recipient_id, status, departure_zone_id, created_at)
         values ($1, $2, $2, 'express', 'cashPickup', 'sender', 5000, $3, $4, $5, $6, $7)`,
        [
          `FG-Z${String(seq).padStart(3, "0")}-0000`,
          owner,
          address,
          recipient,
          status,
          departure,
          new Date(createdAt),
        ],
      );
    };
    await order(midnight, "confirmed", zone.id, null);
    await order(midnight + 1000, "received", null, zone.id);
    await order(midnight - 1000, "confirmed", zone.id, null);
    await order(midnight + 2000, "canceled", zone.id, null);
    await order(midnight + 24 * hour, "confirmed", zone.id, null);
    expect(await mapZone(zone.id)).toMatchObject({ drivers: 2, orders_today: 2 });
  });

  it("DR18: the orders of the day are read through an index on their creation time", async () => {
    const { id } = await ops();
    const c = testDb.superClient;
    const notices: string[] = [];
    const listen = (m: { message?: string }) => notices.push(m.message ?? "");
    c.on("notice", listen);
    try {
      await c.query(
        "load 'auto_explain'; set auto_explain.log_min_duration = 0; set auto_explain.log_nested_statements = on; set auto_explain.log_level = notice; set enable_seqscan = off",
      );
      await c.query("select set_config('app.user_id', $1, false)", [id]);
      await c.query("select core.zones_map($1, null)", [new Date(clock.now)]);
    } finally {
      c.off("notice", listen);
      await c.query("set auto_explain.log_min_duration = -1; reset enable_seqscan");
    }
    expect(notices.join("\n")).toContain("orders_created_at");
  });
});

describe("ADM6 BO-13 a switched-off zone and the drivers who hold it", () => {
  it("DR18 DR19: the driver keeps it through a change of his profile, another driver cannot be given it", async () => {
    const { zone } = await create("Éteinte", square(10.8, 34.0));
    const logistics = await account("logistics");
    const driver = async () =>
      (
        await one(
          "insert into core.accounts (kind, role, full_name) values ('staff', 'driver', 'Livreur Test') returning id",
        )
      ).id as string;
    const [holder, other] = [await driver(), await driver()];
    const profile = (id: string, change: object) =>
      call("PATCH", `/v1/drivers/${id}/profile`, logistics.cookie, change);
    expect((await profile(holder, { zones: [zone.id] })).statusCode).toBe(200);
    await patch(zone.id, { active: false });
    const kept = await profile(holder, { zones: [zone.id], licence_until: "2031-01-01" });
    expect(kept.statusCode).toBe(200);
    expect(kept.json().zones).toEqual([zone.id]);
    expect((await profile(other, { zones: [zone.id] })).statusCode).toBe(400);
    expect((await profile(holder, { zones: [] })).statusCode).toBe(200);
    expect((await profile(holder, { zones: [zone.id] })).statusCode).toBe(400);
  });
});

describe("GES-09 DR18: the stops planned in a zone against its capacity", () => {
  // a fixed time of day, at least a week ahead: 12:00 in Tunis (UTC+1)
  const DAY = 24 * 3_600_000;
  const noon = (Math.floor(Date.now() / DAY) + 9) * DAY + 11 * 3_600_000;
  const day = new Date(noon).toISOString().slice(0, 10);
  let seq = 0;

  /** An order picked up in `from` and delivered in `to`, its slots at noon of the day plus `pickup` and `delivery` days. */
  async function order(
    from: string,
    to: string,
    o: { status?: string; pickup?: number | null; delivery?: number | null; created?: number } = {},
  ) {
    seq += 1;
    const owner = (await account("individual")).id;
    const address = async (zone: string) =>
      (
        await one(
          "insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Rue du Test', $2) returning id",
          [owner, zone],
        )
      ).id as string;
    const pickupAddress = await address(from);
    const { id: recipient } = await one(
      "insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', $2, $3) returning id",
      [owner, `+2162087${1000 + seq}`, await address(to)],
    );
    const slot = (days: number | null | undefined) =>
      days === null || days === undefined ? null : new Date(noon + days * DAY);
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id, status, pickup_slot_start, pickup_slot_end, delivery_slot_start,
                                delivery_slot_end, created_at)
       values ($1, $2, $2, 'express', 'cashPickup', 'sender', 5000, $3, $4, $5, $6, $6, $7, $7, $8)`,
      [
        `FG-L${String(seq).padStart(3, "0")}-0000`,
        owner,
        pickupAddress,
        recipient,
        o.status ?? "confirmed",
        slot(o.pickup === undefined ? 0 : o.pickup),
        slot(o.delivery),
        new Date(noon + (o.created ?? -3) * DAY),
      ],
    );
  }
  async function loadOf(id: string, cookie?: string): Promise<Json> {
    const res = await call("GET", `/v1/zones/load?day=${day}`, cookie ?? (await ops()).cookie);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expectContract("/v1/zones/load", "get", res);
    expect(res.json().day).toBe(day);
    return res.json().items.find((z: Json) => z.zone_id === id);
  }

  it("GES-09: pickups and deliveries count in their zones on their day, canceled ones left out; ok, low, full", async () => {
    const a = (await create("Charge A", square(11.0, 34.0))).zone;
    const b = (await create("Charge B", square(11.1, 34.0), { daily_capacity: 100 })).zone;
    expect(a).toMatchObject({ daily_capacity: null, stops_today: 0, load: "none" });
    expect(b).toMatchObject({ daily_capacity: 100, stops_today: 0, load: "ok" });
    // one pickup in A and one delivery in B each
    await order(a.id, b.id); // delivery without slot: the pickup's day
    await order(a.id, b.id, { pickup: -1, delivery: 0 }); // the delivery only
    await order(a.id, b.id, { delivery: 1 }); // the pickup only
    await order(a.id, b.id, { pickup: null, created: 0 }); // no slot at all: the day it was made
    await order(a.id, b.id, { status: "canceled" });
    await order(a.id, b.id, { pickup: 1 });
    await order(a.id, b.id, { pickup: null, created: -1 });
    expect(await loadOf(a.id)).toMatchObject({ stops: 3, daily_capacity: null, load: "none" });
    expect(await loadOf(b.id)).toMatchObject({ stops: 3, daily_capacity: 100, load: "ok" });
    for (let i = 3; i < 79; i++) await order(a.id, b.id, { pickup: -1, delivery: 0 });
    expect(await loadOf(b.id)).toMatchObject({ stops: 79, load: "ok" });
    await order(a.id, b.id, { pickup: -1, delivery: 0 });
    expect(await loadOf(b.id)).toMatchObject({ stops: 80, load: "low" });
    expect((await patch(b.id, { daily_capacity: 80 })).zone.daily_capacity).toBe(80);
    expect(await loadOf(b.id)).toMatchObject({ stops: 80, load: "full" });
    const before = clock.now;
    clock.now = noon;
    try {
      expect(await mapZone(b.id)).toMatchObject({ stops_today: 80, load: "full" });
      const today = await call("GET", "/v1/zones/load", (await ops()).cookie);
      expect(today.json().day).toBe(day);
    } finally {
      clock.now = before;
    }
  });

  it("GES-09: the capacity is set, kept when absent, cleared by null, and audited", async () => {
    const { zone } = await create("Capacité", square(11.2, 34.0));
    expect((await patch(zone.id, { daily_capacity: 20 })).zone.daily_capacity).toBe(20);
    expect((await patch(zone.id, { name_en: "Capacity" })).zone.daily_capacity).toBe(20);
    expect((await patch(zone.id, { daily_capacity: 20 })).zone.daily_capacity).toBe(20);
    expect((await patch(zone.id, { daily_capacity: null })).zone).toMatchObject({
      daily_capacity: null,
      load: "none",
    });
    const changes = (await audit(zone.id))
      .slice(1)
      .map((e) => e.details)
      .filter((d) => "daily_capacity" in d.after);
    expect(changes).toEqual([
      { before: { daily_capacity: null }, after: { daily_capacity: 20 } },
      { before: { daily_capacity: 20 }, after: { daily_capacity: null } },
    ]);
    expect(await audit(zone.id)).toHaveLength(4);
    for (const bad of [0, 10001, 1.5])
      expect(
        (await call("PATCH", `/v1/zones/${zone.id}`, (await ops()).cookie, { daily_capacity: bad }))
          .statusCode,
      ).toBe(400);
  });

  it("GES-09 DR18: management reads the load, an agent is 403, no session 401", async () => {
    const { zone } = await create("Lecture", square(11.3, 34.0));
    await loadOf(zone.id, (await account("management")).cookie);
    const url = "/v1/zones/load";
    expect((await call("GET", url, (await account("agent")).cookie)).statusCode).toBe(403);
    expect((await call("GET", url)).statusCode).toBe(401);
  });
});
