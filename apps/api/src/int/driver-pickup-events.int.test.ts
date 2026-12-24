import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { MISSION_FAILURE_NOTE_MAX_CODE_POINTS } from "@fastgo/domain";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { driverOptions } from "../driver/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-230 slice 2 (LIV-04, R502, EX14, 0037): the `pickedUp` and `pickupFailed` events of a pickup mission, over HTTP and in the database.
// Every test says what it protects. NOT RUN in the author's session (no Docker there): CI runs it.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
// RV-08: the API reads this clock (ahead of the database's now(), so an acceptance one hour ago is before every event here).
const clock = { now: Date.now() + 3_600_000 };
const passwords = new Passwords();

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 8);
  migrator = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
  await migrator.connect();
  await stagingEnrol(testDb.superClient);
  const deps = {
    db,
    redis,
    authSecret: SECRET,
    totpKey: Buffer.alloc(32, 7),
    now: () => new Date(clock.now),
    passwords,
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, driverOptions(deps));
  app = await createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers },
  );
  await testDb.superClient.query(
    `insert into core.zones (name, name_ar, name_en, governorate) values ('Alpha', 'ألفا', 'Alpha', 'Tunis'), ('Bravo', 'برافو', 'Bravo', 'Ariana')`,
  );
}, 240_000);

afterAll(async () => {
  await app?.close();
  await migrator?.end().catch(() => undefined);
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];
type Res = { statusCode: number; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any

let seq = 0;
/** A driver with a phone and a bearer session. Fake name, Tunisian-format fake phone. */
async function driver() {
  seq += 1;
  const done = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    { name: "Karim Ben Salah", phone: `+2165${String(7000000 + seq)}`, label: "Samsung A14" },
    PIN,
  );
  const device = (
    await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
      done.driverId,
    ])
  ).rows[0].id as string;
  const from = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [done.driverId],
    )
  ).rows[0].v as string;
  const bearer = await new SessionStore(redis).create(done.driverId, true, from, {
    deviceId: device,
    bearer: true,
  });
  return { id: done.driverId, bearer };
}
type Driver = Awaited<ReturnType<typeof driver>>;

/** An `assigned` order with `n` parcels (barcodes FGP-<seq>-<i>, all `to_collect`). Fake names, fake phones. */
async function place(n = 3) {
  seq += 1;
  const zones = (await q("select id from core.zones order by name")).rows as { id: string }[];
  const owner = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id`,
    )
  ).rows[0].id as string;
  const pickup = (
    await q(
      `insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Rue du Départ 1', $2) returning id`,
      [owner, zones[0]!.id],
    )
  ).rows[0].id as string;
  const dest = (
    await q(
      `insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Avenue de l''Arrivée 9', $2) returning id`,
      [owner, zones[1]!.id],
    )
  ).rows[0].id as string;
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Leila Destinataire', $2, $3) returning id`,
      [owner, `+2162099${String(1000 + seq)}`, dest],
    )
  ).rows[0].id as string;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id, sender_name, sender_phone, pickup_slot_start, pickup_slot_end)
       values ($1, $2, $2, 'standard', 'cashPickup', 'sender', 10000, $3, $4, 'Sami Expéditeur', '+21620555000', '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
      [`FG-E${String(seq).padStart(3, "0")}-0000`, owner, pickup, recipient],
    )
  ).rows[0].id as string;
  const barcodes: string[] = [];
  for (let i = 1; i <= n; i++) {
    const barcode = `FGP-${String(seq).padStart(4, "0")}-${i}`;
    barcodes.push(barcode);
    await q(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes, status, barcode)
       values ($1, 'small', 800, 'codeOrPhotoWithPosition', $2, 0, 'to_collect', $3)`,
      [order, i, barcode],
    );
  }
  await q("update core.orders set status = 'assigned' where id = $1", [order]);
  return { order, barcodes };
}

/** An `arrived` pickup mission of the driver (or another status), on a fresh order of `n` parcels. */
async function mission(driverId: string, o: { status?: string; kind?: string; n?: number } = {}) {
  const placed = await place(o.n ?? 3);
  const status = o.status ?? "arrived";
  const row = await one(
    `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, arrived_at)
     values ($1, $2, $3, $4, now(),
             case when $4::text in ('accepted', 'arrived') then date_trunc('milliseconds', now() - interval '1 hour') end,
             case when $4::text = 'arrived' then date_trunc('milliseconds', now() - interval '30 minutes') end) returning id`,
    [placed.order, driverId, o.kind ?? "pickup", status],
  );
  return { id: row.id as string, ...placed };
}

/** A scanned, stored photo of the mission (what slice 1's route writes), unused. */
async function photo(driverId: string, missionId: string) {
  const file = (
    await q(
      `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
       values ($1, 'image/jpeg', 2000, $2, now()) returning id`,
      [`photo/${randomUUID()}`, "a".repeat(64)],
    )
  ).rows[0].id as string;
  return (
    await q(
      `insert into core.mission_photos (mission_id, file_id, driver_id) values ($1, $2, $3) returning id`,
      [missionId, file, driverId],
    )
  ).rows[0].id as string;
}

const iso = () => new Date(clock.now).toISOString();
const post = (d: Driver, id: string, body: Record<string, unknown>): Promise<Res> =>
  app.inject({
    method: "POST",
    url: `/v1/missions/${id}/events`,
    remoteAddress: "127.0.0.1",
    payload: { event_id: randomUUID(), occurred_at: iso(), ...body },
    headers: { authorization: `Bearer ${d.bearer}` },
  }) as unknown as Promise<Res>;
const pickedUp = (d: Driver, id: string, parcels: string[], extra: Record<string, unknown> = {}) =>
  post(d, id, { type: "pickedUp", parcels, ...extra });
const pickupFailed = (
  d: Driver,
  id: string,
  photoId: string,
  extra: Record<string, unknown> = {},
) =>
  post(d, id, {
    type: "pickupFailed",
    reason_code: "recipientAbsent",
    photo_id: photoId,
    ...extra,
  });

const orderStatus = async (id: string) =>
  (await one("select status from core.orders where id = $1", [id])).status as string;
const parcelStatuses = async (order: string) =>
  Object.fromEntries(
    (await q("select barcode, status from core.parcels where order_id = $1", [order])).rows.map(
      (r) => [r.barcode as string, r.status as string],
    ),
  );
/** The parcel ROWS, counted by status (what the history must match, B1: an UPDATE that changed 0 rows leaves `to_collect`). */
const parcelCounts = async (order: string) =>
  Object.fromEntries(
    (
      await q(
        "select status, count(*)::int as n from core.parcels where order_id = $1 group by status",
        [order],
      )
    ).rows.map((r) => [r.status as string, r.n as number]),
  );
/** The parcel events of the pickup, by target status: they must equal the rows. */
const parcelEvents = async (order: string) =>
  Object.fromEntries(
    (
      await q(
        "select to_status, count(*)::int as n from core.status_events where order_id = $1 and subject_type = 'parcel' group by to_status",
        [order],
      )
    ).rows.map((r) => [r.to_status as string, r.n as number]),
  );
const eventCount = async (order: string) =>
  Number(
    (await one("select count(*)::int as n from core.status_events where order_id = $1", [order])).n,
  );
const deliveryMissions = async (order: string) =>
  (
    await q(
      "select driver_id, status, expires_at from core.missions where order_id = $1 and kind = 'delivery'",
      [order],
    )
  ).rows;

describe("LIV-04 R502 GH-230 slice 2: pickedUp", () => {
  it("T20 LIV-04 pickedUp: two of three scanned: those are taken, the third is canceled, the order is picked_up, the pickup is finished, one delivery mission is proposed to the same driver", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const r = await pickedUp(d, m.id, [m.barcodes[0]!, m.barcodes[2]!], {
      position: { lat: 36.8065, lng: 10.1815, accuracy_m: 12.5 },
    });
    expect([r.statusCode, r.json().status, r.json().kind, r.json().id]).toEqual([
      200,
      "finished",
      "pickup",
      m.id,
    ]);
    expect(await parcelStatuses(m.order)).toEqual({
      [m.barcodes[0]!]: "taken",
      [m.barcodes[1]!]: "canceled",
      [m.barcodes[2]!]: "taken",
    });
    // The rows, not only the events: 1 `canceled` and 2 `taken`, none left `to_collect`, and the events say the same.
    expect(await parcelCounts(m.order)).toEqual({ taken: 2, canceled: 1 });
    expect(await parcelEvents(m.order)).toEqual({ taken: 2, canceled: 1 });
    expect(await orderStatus(m.order)).toBe("picked_up");
    const row = await one(
      "select status, end_reason, finished_at from core.missions where id = $1",
      [m.id],
    );
    expect([row.status, row.end_reason, row.finished_at !== null]).toEqual([
      "finished",
      null,
      true,
    ]);
    const delivery = await deliveryMissions(m.order);
    expect(delivery).toEqual([{ driver_id: d.id, status: "proposed", expires_at: null }]);
    // the history: the mission, three parcels... one event each, the position kept, the event id on the mission row only
    const ev = (
      await q(
        "select subject_type, to_status, client_event_id is not null as has_id, location is not null as has_pos, clock_untrusted from core.status_events where order_id = $1 and actor_id = $2 order by seq",
        [m.order, d.id],
      )
    ).rows;
    expect(ev.filter((e) => e.has_id)).toHaveLength(1);
    expect(ev.map((e) => e.subject_type).sort()).toEqual([
      "mission",
      "mission",
      "order",
      "parcel",
      "parcel",
      "parcel",
    ]);
    expect(
      ev.every((e) => e.has_pos || (e.subject_type === "mission" && e.to_status === "proposed")),
    ).toBe(true);
    expect(ev.some((e) => e.clock_untrusted)).toBe(false);
  });

  it("T20 LIV-04 pickedUp: one of three scanned: the rows are 1 taken and 2 canceled, and the events match", async () => {
    const d = await driver();
    const m = await mission(d.id);
    expect((await pickedUp(d, m.id, [m.barcodes[1]!])).statusCode).toBe(200);
    expect(await parcelStatuses(m.order)).toEqual({
      [m.barcodes[0]!]: "canceled",
      [m.barcodes[1]!]: "taken",
      [m.barcodes[2]!]: "canceled",
    });
    expect(await parcelCounts(m.order)).toEqual({ taken: 1, canceled: 2 });
    expect(await parcelEvents(m.order)).toEqual({ taken: 1, canceled: 2 });
  });

  it("T20 LIV-04 pickedUp: all three scanned: nothing is canceled", async () => {
    const d = await driver();
    const m = await mission(d.id);
    expect((await pickedUp(d, m.id, m.barcodes)).statusCode).toBe(200);
    expect(Object.values(await parcelStatuses(m.order))).toEqual(["taken", "taken", "taken"]);
    expect(await parcelCounts(m.order)).toEqual({ taken: 3 });
    expect(await parcelEvents(m.order)).toEqual({ taken: 3 });
  });

  it("T20 LIV-04 pickedUp: no barcode is a 400 on parcels and nothing is written", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const before = await eventCount(m.order);
    const r = await pickedUp(d, m.id, []);
    expect(r.statusCode).toBe(400);
    expect(await eventCount(m.order)).toBe(before);
    expect(await orderStatus(m.order)).toBe("assigned");
    expect(await deliveryMissions(m.order)).toEqual([]);
  });

  it("RV-22 LIV-04 pickedUp: a barcode PostgreSQL cannot hold (NUL, a lone surrogate) is a 400 on parcels and nothing is written (#567)", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const before = await eventCount(m.order);
    for (const bad of ["a\u0000", "\ud800", "a\udc00b"]) {
      const r = await pickedUp(d, m.id, [m.barcodes[0]!, bad]);
      expect([r.statusCode, r.json().error.fields]).toEqual([
        400,
        [{ name: "parcels", reason: "invalid" }],
      ]);
    }
    expect(await eventCount(m.order)).toBe(before);
    expect(await orderStatus(m.order)).toBe("assigned");
  });

  it("T20 LIV-04 pickedUp: a barcode of nobody, or of another order, is a 400 on parcels and nothing is written, even for the good ones", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const other = await mission(d.id);
    const before = await eventCount(m.order);
    for (const bad of ["FGP-NOPE", other.barcodes[0]!]) {
      const r = await pickedUp(d, m.id, [m.barcodes[0]!, bad]);
      expect([bad, r.statusCode]).toEqual([bad, 400]);
    }
    expect(await parcelStatuses(m.order)).toEqual(
      Object.fromEntries(m.barcodes.map((b) => [b, "to_collect"])),
    );
    expect(await eventCount(m.order)).toBe(before);
    expect(await orderStatus(m.order)).toBe("assigned");
  });

  it("T20 LIV-04 pickedUp: a scanned parcel that is not to_collect is a 409 on parcels[i].status and nothing is written", async () => {
    const d = await driver();
    const m = await mission(d.id);
    await q("update core.parcels set status = 'taken' where barcode = $1", [m.barcodes[1]]);
    const before = await eventCount(m.order);
    const r = await pickedUp(d, m.id, [m.barcodes[0]!, m.barcodes[1]!]);
    expect(r.statusCode).toBe(409);
    expect(JSON.stringify(r.json())).toContain("parcels[1].status");
    expect(await eventCount(m.order)).toBe(before);
    expect((await parcelStatuses(m.order))[m.barcodes[0]!]).toBe("to_collect");
  });

  it("T20 LIV-04 pickedUp: the same event again after the mission finished is 200, with the same mission, and writes nothing (one delivery mission)", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const body = { event_id: randomUUID(), occurred_at: iso() };
    const first = await pickedUp(d, m.id, [m.barcodes[0]!], body);
    expect(first.statusCode).toBe(200);
    const events = await eventCount(m.order);
    const again = await pickedUp(d, m.id, [m.barcodes[0]!], body);
    expect([again.statusCode, again.json().status]).toEqual([200, "finished"]);
    expect(await eventCount(m.order)).toBe(events);
    expect(await deliveryMissions(m.order)).toHaveLength(1);
  });

  it("T20 LIV-04 pickedUp: the event id of another mission, another type or another time is 409 eventReused and writes nothing", async () => {
    const d = await driver();
    const a = await mission(d.id);
    const b = await mission(d.id);
    const id = randomUUID();
    const at = iso();
    expect(
      (await pickedUp(d, a.id, [a.barcodes[0]!], { event_id: id, occurred_at: at })).statusCode,
    ).toBe(200);
    const eventsB = await eventCount(b.order);
    const ph = await photo(d.id, b.id);
    const cases: [string, Promise<Res>][] = [
      ["another mission", pickedUp(d, b.id, [b.barcodes[0]!], { event_id: id, occurred_at: at })],
      ["another type", pickupFailed(d, b.id, ph, { event_id: id, occurred_at: at })],
    ];
    for (const [name, p] of cases) {
      const r = await p;
      expect([name, r.statusCode, JSON.stringify(r.json())]).toEqual([
        name,
        409,
        expect.stringContaining("eventReused"),
      ]);
    }
    const early = new Date(Date.parse(at) - 1000).toISOString();
    const t = await pickedUp(d, a.id, [a.barcodes[0]!], { event_id: id, occurred_at: early });
    expect([t.statusCode, JSON.stringify(t.json())]).toEqual([
      409,
      expect.stringContaining("eventReused"),
    ]);
    expect(await eventCount(b.order)).toBe(eventsB);
    expect(await orderStatus(b.order)).toBe("assigned");
    expect(
      (await one("select used_at from core.mission_photos where id = $1", [ph])).used_at,
    ).toBeNull();
  });

  it("T20 LIV-04 pickedUp: an event id is scoped per driver: two drivers send the same id, both succeed", async () => {
    const d1 = await driver();
    const d2 = await driver();
    const a = await mission(d1.id);
    const b = await mission(d2.id);
    const id = randomUUID();
    expect((await pickedUp(d1, a.id, [a.barcodes[0]!], { event_id: id })).statusCode).toBe(200);
    expect((await pickedUp(d2, b.id, [b.barcodes[0]!], { event_id: id })).statusCode).toBe(200);
  });

  it("T20 LIV-04 pickedUp: an accepted mission, a delivery mission and another driver's mission are refused (409, 409, 404) and nothing is written", async () => {
    const d = await driver();
    const e = await driver();
    const accepted = await mission(d.id, { status: "accepted" });
    const delivery = await mission(d.id, { kind: "delivery" });
    const theirs = await mission(e.id);
    for (const [m, code] of [
      [accepted, 409],
      [delivery, 409],
      [theirs, 404],
    ] as const) {
      const r = await pickedUp(d, m.id, [m.barcodes[0]!]);
      expect([m.id, r.statusCode]).toEqual([m.id, code]);
      expect(await orderStatus(m.order)).toBe("assigned");
    }
  });

  it("T20 LIV-04 pickedUp: a client_sent_at beyond the skew marks the rows clock_untrusted and still records; a position far away never refuses (R403)", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const sent = new Date(clock.now + 3_600_000).toISOString();
    const r = await pickedUp(d, m.id, [m.barcodes[0]!], {
      client_sent_at: sent,
      position: { lat: -33.9, lng: 151.2, accuracy_m: 9000 },
    });
    expect(r.statusCode).toBe(200);
    const ev = (
      await q(
        "select clock_untrusted, location is not null as has_pos, accuracy_m from core.status_events where order_id = $1 and client_event_id is not null",
        [m.order],
      )
    ).rows;
    expect(ev).toEqual([{ clock_untrusted: true, has_pos: true, accuracy_m: 9000 }]);
  });

  it("T20 LIV-04 pickedUp: a delivery mission that is already active is not doubled, for the same driver or for another", async () => {
    const d = await driver();
    const e = await driver();
    const same = await mission(d.id);
    await q(
      "insert into core.missions (order_id, driver_id, kind, status) values ($1, $2, 'delivery', 'proposed')",
      [same.order, d.id],
    );
    expect((await pickedUp(d, same.id, [same.barcodes[0]!])).statusCode).toBe(200);
    expect(await deliveryMissions(same.order)).toEqual([
      { driver_id: d.id, status: "proposed", expires_at: null },
    ]);
    // A delivery mission that staff already gave to ANOTHER driver stays theirs: no second one for the pickup driver (S2).
    const other = await mission(d.id);
    await q(
      "insert into core.missions (order_id, driver_id, kind, status) values ($1, $2, 'delivery', 'proposed')",
      [other.order, e.id],
    );
    expect((await pickedUp(d, other.id, [other.barcodes[0]!])).statusCode).toBe(200);
    expect(await deliveryMissions(other.order)).toEqual([
      { driver_id: e.id, status: "proposed", expires_at: null },
    ]);
    expect(await orderStatus(other.order)).toBe("picked_up");
  });

  it("T20 LIV-04 pickedUp: after a staff reassign, a second pickedUp creates no delivery mission and moves nothing", async () => {
    const d = await driver();
    const e = await driver();
    // (a) the delivery goes to another driver after the pickup: the old driver's second pickedUp (new event id) is 409, and the
    // same event id again is the replay (200); either way the delivery stays with the new driver.
    const m = await mission(d.id);
    const first = await pickedUp(d, m.id, [m.barcodes[0]!]);
    expect(first.statusCode).toBe(200);
    await q("update core.missions set driver_id = $2 where order_id = $1 and kind = 'delivery'", [
      m.order,
      e.id,
    ]);
    const before = await eventCount(m.order);
    expect((await pickedUp(d, m.id, [m.barcodes[0]!])).statusCode).toBe(409);
    expect(await deliveryMissions(m.order)).toEqual([
      { driver_id: e.id, status: "proposed", expires_at: null },
    ]);
    expect(await eventCount(m.order)).toBe(before);
    // (b) the pickup itself is reassigned before the event: the old driver gets 404 and nothing changes; the new one picks up and
    // the delivery goes to the new one.
    const r = await mission(d.id);
    await q("update core.missions set driver_id = $2 where id = $1", [r.id, e.id]);
    expect((await pickedUp(d, r.id, [r.barcodes[0]!])).statusCode).toBe(404);
    expect(await orderStatus(r.order)).toBe("assigned");
    expect(await parcelCounts(r.order)).toEqual({ to_collect: 3 });
    expect(await deliveryMissions(r.order)).toEqual([]);
    expect((await pickedUp(e, r.id, [r.barcodes[0]!])).statusCode).toBe(200);
    expect(await deliveryMissions(r.order)).toEqual([
      { driver_id: e.id, status: "proposed", expires_at: null },
    ]);
    // the old driver again, after the new one finished it: still 404, still one delivery mission, for the new driver.
    expect((await pickedUp(d, r.id, [r.barcodes[0]!])).statusCode).toBe(404);
    expect((await deliveryMissions(r.order)).map((x) => x.driver_id)).toEqual([e.id]);
  });
});

describe("LIV-04 R502 GH-230 slice 2: pickupFailed", () => {
  it("T18 R502 pickupFailed: the order is pickup_failed, the mission is finished with end_reason pickupFailed, the parcels stay to_collect, the photo is used, the failure is kept", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const ph = await photo(d.id, m.id);
    const eventId = randomUUID();
    const r = await pickupFailed(d, m.id, ph, {
      event_id: eventId,
      reason_code: "other",
      reason_note: "  Le portail est fermé.  ",
    });
    expect([r.statusCode, r.json().status]).toEqual([200, "finished"]);
    expect(await orderStatus(m.order)).toBe("pickup_failed");
    const row = await one("select status, end_reason from core.missions where id = $1", [m.id]);
    expect([row.status, row.end_reason]).toEqual(["finished", "pickupFailed"]);
    expect(Object.values(await parcelStatuses(m.order))).toEqual([
      "to_collect",
      "to_collect",
      "to_collect",
    ]);
    expect(
      (await one("select used_at from core.mission_photos where id = $1", [ph])).used_at,
    ).not.toBeNull();
    const f = await one("select * from core.mission_failures where mission_id = $1", [m.id]);
    expect(f).toMatchObject({
      order_id: m.order,
      parcel_id: null,
      driver_id: d.id,
      client_event_id: eventId,
      reason_code: "other",
      reason_note: "Le portail est fermé.",
      photo_id: ph,
    });
    expect(await deliveryMissions(m.order)).toEqual([]);
  });

  it("T18 R502 pickupFailed: each reason of the R502 list is recorded; a reason that is not in it is a 400; other needs a note", async () => {
    const d = await driver();
    for (const code of [
      "recipientAbsent",
      "phoneUnreachable",
      "recipientRefused",
      "addressIncorrect",
    ]) {
      const m = await mission(d.id);
      const r = await pickupFailed(d, m.id, await photo(d.id, m.id), { reason_code: code });
      expect([code, r.statusCode]).toEqual([code, 200]);
    }
    const m = await mission(d.id);
    const ph = await photo(d.id, m.id);
    expect((await pickupFailed(d, m.id, ph, { reason_code: "tired" })).statusCode).toBe(400);
    expect((await pickupFailed(d, m.id, ph, { reason_code: "other" })).statusCode).toBe(400);
    expect(
      (await pickupFailed(d, m.id, ph, { reason_code: "other", reason_note: "   " })).statusCode,
    ).toBe(400);
    expect(await orderStatus(m.order)).toBe("assigned");
    const edge = "😀".repeat(MISSION_FAILURE_NOTE_MAX_CODE_POINTS);
    expect(
      (await pickupFailed(d, m.id, ph, { reason_code: "other", reason_note: `${edge}😀` }))
        .statusCode,
    ).toBe(400);
    expect(
      (await pickupFailed(d, m.id, ph, { reason_code: "other", reason_note: edge })).statusCode,
    ).toBe(200);
  });

  it("T18 R502 pickupFailed: an unknown photo, another mission's photo and another driver's photo are 400 on photo_id (nothing written); a used photo is 400 photoUsed", async () => {
    const d = await driver();
    const e = await driver();
    const m = await mission(d.id);
    const mine = await mission(d.id);
    const theirs = await mission(e.id);
    const before = await eventCount(m.order);
    for (const [name, id] of [
      ["unknown", randomUUID()],
      ["another mission", await photo(d.id, mine.id)],
      ["another driver", await photo(e.id, theirs.id)],
    ] as const) {
      const r = await pickupFailed(d, m.id, id);
      expect([name, r.statusCode, JSON.stringify(r.json())]).toEqual([
        name,
        400,
        expect.stringContaining("unknownPhoto"),
      ]);
    }
    expect(await eventCount(m.order)).toBe(before);
    expect(await orderStatus(m.order)).toBe("assigned");
    // used once: the second mission cannot reuse a photo that a failure took
    const ph = await photo(d.id, mine.id);
    expect((await pickupFailed(d, mine.id, ph)).statusCode).toBe(200);
    await q("update core.missions set status = 'arrived' where id = $1", [mine.id]);
    // the first failure also moved the order out of assigned: put it back so
    // the order-state check passes and only the photo-used rule is isolated
    await q(
      "update core.orders set status = 'assigned' where id = (select order_id from core.missions where id = $1)",
      [mine.id],
    );
    const again = await pickupFailed(d, mine.id, ph);
    expect([again.statusCode, JSON.stringify(again.json())]).toEqual([
      400,
      expect.stringContaining("photoUsed"),
    ]);
  });

  it("T18 R502 pickupFailed: the same event after the photo was used is 200 and writes nothing", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const ph = await photo(d.id, m.id);
    const body = { event_id: randomUUID(), occurred_at: iso() };
    expect((await pickupFailed(d, m.id, ph, body)).statusCode).toBe(200);
    const events = await eventCount(m.order);
    const again = await pickupFailed(d, m.id, ph, body);
    expect([again.statusCode, again.json().status]).toEqual([200, "finished"]);
    expect(await eventCount(m.order)).toBe(events);
    expect(
      Number(
        (
          await one("select count(*)::int as n from core.mission_failures where mission_id = $1", [
            m.id,
          ])
        ).n,
      ),
    ).toBe(1);
  });

  it("T18 R502 pickupFailed: an accepted mission and a delivery mission are 409 illegalMove, the photo stays unused", async () => {
    const d = await driver();
    for (const o of [{ status: "accepted" }, { kind: "delivery" }]) {
      const m = await mission(d.id, o);
      const ph = await photo(d.id, m.id);
      const r = await pickupFailed(d, m.id, ph);
      expect([JSON.stringify(o), r.statusCode]).toEqual([JSON.stringify(o), 409]);
      expect(
        (await one("select used_at from core.mission_photos where id = $1", [ph])).used_at,
      ).toBeNull();
      expect(await orderStatus(m.order)).toBe("assigned");
    }
  });
});

describe("LIV-04 R502 GH-230 slice 2: the database as the last line (0037)", () => {
  it("the definers are owned by the writer, security definer, with a fixed search_path, and only the app may run them", async () => {
    const rows = (
      await q(
        `select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.proconfig::text as cfg,
                has_function_privilege('fastgo_app', p.oid, 'EXECUTE') as app, has_function_privilege('public', p.oid, 'EXECUTE') as pub
           from pg_proc p where p.proname in ('mission_picked_up', 'mission_pickup_failed') and p.pronamespace = 'core'::regnamespace order by 1`,
      )
    ).rows;
    expect(rows.map((r) => [r.proname, r.owner, r.prosecdef, r.app, r.pub])).toEqual([
      ["mission_picked_up", "fastgo_driver_writer", true, true, false],
      ["mission_pickup_failed", "fastgo_driver_writer", true, true, false],
    ]);
    for (const r of rows) expect(r.cfg).toContain("search_path=pg_catalog, core, pg_temp");
  });

  it("the failures table keeps the R502 rules itself: a reason of the list, other with a note, one photo once, a note of 1 to 2000", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const ph = await photo(d.id, m.id);
    const ins = (code: string, note: string | null, photoId = ph) =>
      q(
        `insert into core.mission_failures (order_id, mission_id, driver_id, client_event_id, reason_code, reason_note, photo_id, occurred_at, received_at)
         values ($1, $2, $3, $4, $5, $6, $7, now(), now())`,
        [m.order, m.id, d.id, randomUUID(), code, note, photoId],
      );
    await expect(ins("tired", null)).rejects.toThrow();
    await expect(ins("other", null)).rejects.toThrow();
    await expect(ins("recipientAbsent", " padded ")).rejects.toThrow();
    await expect(
      ins("recipientAbsent", "a".repeat(MISSION_FAILURE_NOTE_MAX_CODE_POINTS + 1)),
    ).rejects.toThrow();
    await ins("recipientAbsent", "a".repeat(MISSION_FAILURE_NOTE_MAX_CODE_POINTS));
    await expect(ins("recipientAbsent", null)).rejects.toThrow(); // the photo is unique
  });

  it("the writer has no table-level UPDATE on photos (RV-21): only used_at, and only for the driver's own row", async () => {
    const r = await one(
      `select has_table_privilege('fastgo_driver_writer', 'core.mission_photos', 'UPDATE') as t,
              has_column_privilege('fastgo_driver_writer', 'core.mission_photos', 'used_at', 'UPDATE') as used,
              has_column_privilege('fastgo_driver_writer', 'core.mission_photos', 'file_id', 'UPDATE') as file`,
    );
    expect(r).toEqual({ t: false, used: true, file: false });
  });

  it("two active delivery missions on one order are refused by the index", async () => {
    const d = await driver();
    const m = await mission(d.id);
    await q(
      "insert into core.missions (order_id, driver_id, kind, status) values ($1, $2, 'delivery', 'proposed')",
      [m.order, d.id],
    );
    await expect(
      q(
        "insert into core.missions (order_id, driver_id, kind, status) values ($1, $2, 'delivery', 'accepted')",
        [m.order, d.id],
      ),
    ).rejects.toThrow();
  });
});
