import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { fileOf, multipartForm } from "../contact/multipart-form.ts";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { driverOptions } from "../driver/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { EICAR, FakeScanner } from "../files/scan.ts";
import { multipartIpGate } from "../contact/wiring.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import { MULTIPART_IP_GATE } from "../http/tokens.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { loseAnswer } from "./flaky-store.ts";
import { stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-230 (LIV-10, R502, EX14, 0036): the photo of a failed pickup or delivery, over HTTP and in the database. Every test says what it
// protects. The scan and the object store are fakes here (the real clamd and S3 are tested apart: scan.test.ts, contact.int.test.ts).

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
const files = new MemoryFileStore();
const scanner = new FakeScanner();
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
  const merged = mergeOptions(auth, driverOptions({ ...deps, photos: { files, scanner } }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      idempotency: new DbIdempotencyStore(db, () => clock.now),
      // The same per-IP gate as the contact form's (GH-230 B2: the driver photo route must not be counted by it).
      providers: [
        ...(merged.providers ?? []),
        {
          provide: MULTIPART_IP_GATE,
          useValue: multipartIpGate(new RateLimiter(redis), new Keys(SECRET)),
        },
      ],
    },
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
type Res = {
  statusCode: number;
  headers: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: () => any;
  rawPayload: Buffer;
};

let seq = 0;
/** A driver with a phone and a bearer session. Fake name, Tunisian-format fake phone. */
async function driver() {
  seq += 1;
  const done = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    { name: "Karim Ben Salah", phone: `+2165${String(6000000 + seq)}`, label: "Samsung A14" },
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
  const store = new SessionStore(redis);
  const bearer = await store.create(done.driverId, true, from, { deviceId: device, bearer: true });
  const cookie = await store.create(done.driverId, true, from, { deviceId: device, bearer: false });
  return { id: done.driverId, bearer, cookie };
}
type Driver = Awaited<ReturnType<typeof driver>>;

/** A signed-in account of another role (staff or customer), with a cookie session. */
async function other(role: string) {
  const kind = role === "individual" ? "customer" : "staff";
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ($1, $2, 'Compte Test') returning id`,
      [kind, role],
    )
  ).rows[0].id as string;
  const from = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, role !== "individual", from);
}

/** An order (confirmed) with its addresses, recipient and one parcel. Fake names, fake phones. */
async function place(status = "assigned") {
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
      [owner, `+2162088${String(1000 + seq)}`, dest],
    )
  ).rows[0].id as string;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id, sender_name, sender_phone, pickup_slot_start, pickup_slot_end)
       values ($1, $2, $2, 'standard', 'cashPickup', 'sender', 10000, $3, $4, 'Sami Expéditeur', '+21620555000', '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
      [`FG-P${String(seq).padStart(3, "0")}-0000`, owner, pickup, recipient],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes, status) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, 0, 'to_collect')`,
    [order],
  );
  await q("update core.orders set status = $2 where id = $1", [order, status]);
  return order;
}

type MissionOpts = {
  kind?: string;
  status?: string;
  endReason?: string | null;
  orderStatus?: string;
};
async function mission(driverId: string, o: MissionOpts = {}) {
  const order = await place(o.orderStatus ?? "assigned");
  const status = o.status ?? "accepted";
  const row = await one(
    `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, arrived_at, end_reason, finished_at, refusal_reason)
     values ($1, $2, $3, $4, now(),
             case when $4::text in ('accepted', 'arrived') then now() - interval '1 hour' end,
             case when $4::text = 'arrived' then now() - interval '30 minutes' end,
             $5, case when $4::text = 'finished' then now() end, case when $4::text = 'refused' then 'indisponible' end) returning id`,
    [order, driverId, o.kind ?? "pickup", status, o.endReason ?? null],
  );
  return { id: row.id as string, order };
}

const jpeg = (size = 2_000) => fileOf(SAMPLES["image/jpeg"], size);
const png = (size = 2_000) => fileOf(SAMPLES["image/png"], size);

type UploadOpts = {
  key?: string | null;
  bytes?: Buffer;
  type?: string;
  filename?: string;
  bearer?: string;
};
function upload(d: Driver | null, missionId: string, o: UploadOpts = {}): Promise<Res> {
  const form = multipartForm({}, [
    { filename: o.filename ?? "photo.jpg", type: o.type ?? "image/jpeg", bytes: o.bytes ?? jpeg() },
  ]);
  return app.inject({
    method: "POST",
    url: `/v1/missions/${missionId}/photos`,
    remoteAddress: "127.0.0.1",
    payload: form.payload,
    headers: {
      ...form.headers,
      ...(o.key === null ? {} : { "idempotency-key": o.key ?? randomUUID() }),
      ...(d || o.bearer ? { authorization: `Bearer ${o.bearer ?? d!.bearer}` } : {}),
    },
  }) as unknown as Promise<Res>;
}
const read = (cookie: string | null, id: string): Promise<Res> =>
  app.inject({
    method: "GET",
    url: `/v1/photos/${id}`,
    remoteAddress: "127.0.0.1",
    headers: {
      ...(cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {}),
    },
  }) as unknown as Promise<Res>;

const photoCount = async () =>
  Number((await one("select count(*)::int as n from core.mission_photos")).n);
const fileCount = async () =>
  Number(
    (await one("select count(*)::int as n from core.files where storage_key like 'photo/%'")).n,
  );
/** Nothing was stored anywhere: no row, no file row, no object, and (optionally) nothing was scanned. */
async function untouched(before: { photos: number; files: number; objects: number }) {
  expect(await photoCount()).toBe(before.photos);
  expect(await fileCount()).toBe(before.files);
  expect(files.objects.size).toBe(before.objects);
}
const snapshot = async () => ({
  photos: await photoCount(),
  files: await fileCount(),
  objects: files.objects.size,
});

describe("GH-230 LIV-10 R502: the photo is stored once, after a clean scan", () => {
  it("R202 GH-438: a photo whose answer was lost is taken again after the lock, so the proof waiting for it on the phone can leave", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const o = { key: randomUUID(), bytes: jpeg() };
    expect((await upload(d, m.id, o)).statusCode).toBe(201);
    await loseAnswer(testDb.superClient, o.key);
    const again = await upload(d, m.id, o);
    expect(again.statusCode, JSON.stringify(again.json())).toBe(201);
    expect(again.json().photo_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("LIV-10: a clean jpeg on an accepted mission is 201 with a photo_id; the file row is scanned, the object is stored, the photo is the driver's", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const scans = scanner.scanned.length;
    const r = await upload(d, m.id);
    expect(r.statusCode).toBe(201);
    const id = r.json().photo_id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(scanner.scanned.length).toBe(scans + 1);
    const row = await one(
      `select p.mission_id, p.driver_id, p.used_at, f.storage_key, f.mime_type, f.size_bytes, f.scanned_at
         from core.mission_photos p join core.files f on f.id = p.file_id where p.id = $1`,
      [id],
    );
    expect(row.mission_id).toBe(m.id);
    expect(row.driver_id).toBe(d.id);
    expect(row.used_at).toBeNull();
    expect(row.mime_type).toBe("image/jpeg");
    expect(row.size_bytes).toBe(2_000);
    expect(row.scanned_at).not.toBeNull();
    expect(row.storage_key).toMatch(/^photo\/[0-9a-f-]{36}$/);
    expect(files.objects.get(row.storage_key)?.bytes.length).toBe(2_000);
  });

  it("LIV-10: a png on an arrived mission is 201 too (accepted and arrived both take a photo)", async () => {
    const d = await driver();
    const m = await mission(d.id, { status: "arrived", kind: "delivery" });
    const r = await upload(d, m.id, { bytes: png(), type: "image/png", filename: "p.png" });
    expect(r.statusCode).toBe(201);
    const row = await one(
      "select f.mime_type from core.mission_photos p join core.files f on f.id = p.file_id where p.id = $1",
      [r.json().photo_id],
    );
    expect(row.mime_type).toBe("image/png");
  });

  it("R202 LIV-10: the same Idempotency-Key with the same file answers the first 201 again and stores no second photo, scans nothing again", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const key = randomUUID();
    const first = await upload(d, m.id, { key });
    expect(first.statusCode).toBe(201);
    const after = await snapshot();
    const scans = scanner.scanned.length;
    const again = await upload(d, m.id, { key });
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(scanner.scanned.length).toBe(scans);
    await untouched(after);
  });

  it("R202: the same key with another file is 409 KEY_REUSED; another key with the same file is a second photo", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const key = randomUUID();
    expect((await upload(d, m.id, { key })).statusCode).toBe(201);
    const reused = await upload(d, m.id, { key, bytes: jpeg(3_000) });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe("KEY_REUSED");
    expect((await upload(d, m.id)).statusCode).toBe(201);
    expect(
      Number(
        (
          await one("select count(*)::int as n from core.mission_photos where mission_id = $1", [
            m.id,
          ])
        ).n,
      ),
    ).toBe(2);
  });

  it("LIV-10: a request with no Idempotency-Key is 400 (the key is required)", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const before = await snapshot();
    expect((await upload(d, m.id, { key: null })).statusCode).toBe(400);
    await untouched(before);
  });
});

describe("GH-230 LIV-10: the file is refused with a 400 before any database call, scan or store", () => {
  it("LIV-10: a pdf, a webp and a text file are 400 file invalidType, even when the mission is another driver's (400 comes before 404)", async () => {
    const d = await driver();
    const stranger = await driver();
    const m = await mission(stranger.id);
    const before = await snapshot();
    const scans = scanner.scanned.length;
    for (const bytes of [SAMPLES["application/pdf"], SAMPLES["image/webp"], Buffer.from("hello")]) {
      const r = await upload(d, m.id, { bytes });
      expect(r.statusCode).toBe(400);
      expect(r.json().error.fields).toEqual([{ name: "file", reason: "invalidType" }]);
    }
    expect(scanner.scanned.length).toBe(scans);
    await untouched(before);
  });

  it("LIV-10: the type is read from the bytes: a pdf sent as image/jpeg named .jpg is refused, a jpeg sent as text/plain is taken", async () => {
    const d = await driver();
    const m = await mission(d.id);
    expect(
      (await upload(d, m.id, { bytes: SAMPLES["application/pdf"], type: "image/jpeg" })).statusCode,
    ).toBe(400);
    expect((await upload(d, m.id, { type: "text/plain", filename: "x.txt" })).statusCode).toBe(201);
  });

  it("LIV-10: 5 MB is taken, one byte more is 400 file tooLarge", async () => {
    const d = await driver();
    const m = await mission(d.id);
    expect((await upload(d, m.id, { bytes: jpeg(MAX_ATTACHMENT_BYTES) })).statusCode).toBe(201);
    const before = await snapshot();
    const r = await upload(d, m.id, { bytes: jpeg(MAX_ATTACHMENT_BYTES + 1) });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.fields).toEqual([{ name: "file", reason: "tooLarge" }]);
    await untouched(before);
  });

  it("LIV-10: an empty file is 400, and so is a form with no file", async () => {
    const d = await driver();
    const m = await mission(d.id);
    expect((await upload(d, m.id, { bytes: Buffer.alloc(0) })).statusCode).toBe(400);
    const form = multipartForm({}, []);
    const none = (await app.inject({
      method: "POST",
      url: `/v1/missions/${m.id}/photos`,
      remoteAddress: "127.0.0.1",
      payload: form.payload,
      headers: {
        ...form.headers,
        "idempotency-key": randomUUID(),
        authorization: `Bearer ${d.bearer}`,
      },
    })) as unknown as Res;
    expect(none.statusCode).toBe(400);
  });
});

describe("GH-230 LIV-10 EX14: whose mission, and in which state", () => {
  it("EX14: another driver's mission is 404, the same answer as an unknown id, in every state; nothing is scanned or stored", async () => {
    const owner = await driver();
    const stranger = await driver();
    const before = await snapshot();
    const scans = scanner.scanned.length;
    for (const status of ["proposed", "accepted", "arrived", "finished"]) {
      const m = await mission(owner.id, { status });
      const r = await upload(stranger, m.id);
      expect(r.statusCode, status).toBe(404);
      expect(r.json().error.code).toBe("NOT_FOUND");
    }
    expect((await upload(stranger, randomUUID())).statusCode).toBe(404);
    expect(scanner.scanned.length).toBe(scans);
    await untouched(before);
  });

  it("LIV-10: a mission never accepted (proposed, refused, expired, or a proposal taken back) is 409 status illegalMove; nothing is scanned or stored", async () => {
    const d = await driver();
    const before = await snapshot();
    const scans = scanner.scanned.length;
    const cases: MissionOpts[] = [
      { status: "proposed" },
      { status: "refused" },
      { status: "expired" },
      { status: "finished", endReason: "withdrawn" },
    ];
    for (const c of cases) {
      const m = await mission(d.id, c);
      const r = await upload(d, m.id);
      expect(r.statusCode, JSON.stringify(c)).toBe(409);
      expect(r.json().error.code).toBe("STATE_CONFLICT");
      expect(r.json().error.fields).toEqual([{ name: "status", reason: "illegalMove" }]);
    }
    expect(scanner.scanned.length).toBe(scans);
    await untouched(before);
  });

  it("LIV-10: a mission that ended (finished, a pickup taken from the driver, an order canceled or delivered) is 200 stored false missionEnded; nothing is scanned or stored", async () => {
    const d = await driver();
    const before = await snapshot();
    const scans = scanner.scanned.length;
    const cases: MissionOpts[] = [
      { status: "finished" },
      { status: "finished", endReason: "driverRemoved" },
      { status: "finished", endReason: "orderCanceled", orderStatus: "canceled" },
      { status: "finished", endReason: "pickupFailed" },
      { status: "accepted", orderStatus: "canceled" },
      { status: "arrived", kind: "delivery", orderStatus: "delivered" },
    ];
    for (const c of cases) {
      const m = await mission(d.id, c);
      const r = await upload(d, m.id);
      expect(r.statusCode, JSON.stringify(c)).toBe(200);
      expect(r.json()).toEqual({ stored: false, reason: "missionEnded" });
    }
    expect(scanner.scanned.length).toBe(scans);
    await untouched(before);
  });

  it("LIV-10 R202: the 200 stored false is replayed with the same key too", async () => {
    const d = await driver();
    const m = await mission(d.id, { status: "finished" });
    const key = randomUUID();
    const first = await upload(d, m.id, { key });
    const again = await upload(d, m.id, { key });
    expect([first.statusCode, again.statusCode]).toEqual([200, 200]);
    expect(again.json()).toEqual(first.json());
  });

  it("LIV-10: no session is 401, a customer and staff (who do not take photos) are 403", async () => {
    const d = await driver();
    const m = await mission(d.id);
    expect((await upload(null, m.id)).statusCode).toBe(401);
    for (const role of ["individual", "logistics"]) {
      const cookie = await other(role);
      const form = multipartForm({}, [{ filename: "p.jpg", type: "image/jpeg", bytes: jpeg() }]);
      const r = (await app.inject({
        method: "POST",
        url: `/v1/missions/${m.id}/photos`,
        remoteAddress: "127.0.0.1",
        payload: form.payload,
        headers: {
          ...form.headers,
          "idempotency-key": randomUUID(),
          cookie: `session=${cookie}`,
          origin: ORIGIN,
        },
      })) as unknown as Res;
      expect(r.statusCode, role).toBe(403);
    }
  });
});

describe("R502 LIV-10: the scan and the store decide before anything is kept", () => {
  it("R502: an infected file is 422 RULE_REFUSED file infected; no photo, no file row, no object", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const before = await snapshot();
    const r = await upload(d, m.id, { bytes: Buffer.concat([jpeg(500), Buffer.from(EICAR)]) });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe("RULE_REFUSED");
    expect(r.json().error.fields).toEqual([{ name: "file", reason: "infected" }]);
    await untouched(before);
  });

  it("R502: an infected file is not kept by the key either: sending it again with the same key scans it again (a refusal is not replayed)", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const key = randomUUID();
    const bytes = Buffer.concat([jpeg(500), Buffer.from(EICAR)]);
    expect((await upload(d, m.id, { key, bytes })).statusCode).toBe(422);
    const scans = scanner.scanned.length;
    expect((await upload(d, m.id, { key, bytes })).statusCode).toBe(422);
    expect(scanner.scanned.length).toBe(scans + 1);
  });

  it("R502: a scan that is down is 503 PROVIDER_UNAVAILABLE; nothing is stored, and the same key works once the scan is back", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const before = await snapshot();
    const key = randomUUID();
    scanner.down = true;
    try {
      const r = await upload(d, m.id, { key });
      expect(r.statusCode).toBe(503);
      expect(r.json().error.code).toBe("PROVIDER_UNAVAILABLE");
      await untouched(before);
    } finally {
      scanner.down = false;
    }
    expect((await upload(d, m.id, { key })).statusCode).toBe(201);
  });

  it("LIV-10: a store that is down is 503; no photo row is written", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const before = await snapshot();
    files.down = true;
    try {
      expect((await upload(d, m.id)).statusCode).toBe(503);
    } finally {
      files.down = false;
    }
    await untouched(before);
  });

  it("B2 LIV-10: more than 60 photos from one IP in a row are never 429 (the driver route has no per-IP gate; drivers share CGNAT addresses)", async () => {
    const d = await driver();
    const m = await mission(d.id);
    for (let i = 0; i < 65; i += 1) {
      const r = await upload(d, m.id, { bytes: jpeg(100 + i) });
      expect(r.statusCode, `photo ${i + 1}`).toBe(201);
    }
  }, 120_000);
});

describe("GH-230 LIV-10: reading a photo (GET /v1/photos/{id})", () => {
  async function stored() {
    const d = await driver();
    const m = await mission(d.id);
    const bytes = jpeg(1_234);
    const r = await upload(d, m.id, { bytes });
    expect(r.statusCode).toBe(201);
    return { d, bytes, id: r.json().photo_id as string };
  }

  it("LIV-10: each staff role of GET /v1/parcels reads the bytes with the file's type, never cached by a shared cache", async () => {
    const { bytes, id } = await stored();
    for (const role of ["operations", "agent", "logistics", "customer_service", "admin"]) {
      const r = await read(await other(role), id);
      expect(r.statusCode, role).toBe(200);
      expect(r.headers["content-type"]).toMatch(/^image\/jpeg/);
      expect(String(r.headers["cache-control"])).toMatch(/private/);
      expect(r.rawPayload.equals(bytes)).toBe(true);
    }
  });

  it("S1 LIV-10: a store that is down on the read is 500 INTERNAL_ERROR (the contract of GET /v1/photos/{id} documents no 503)", async () => {
    const { id } = await stored();
    const staff = await other("operations");
    files.down = true;
    try {
      const r = await read(staff, id);
      expect(r.statusCode).toBe(500);
      expect(r.json().error.code).toBe("INTERNAL_ERROR");
    } finally {
      files.down = false;
    }
  });

  it("LIV-10: the roles that do not read parcels (accountant, management) and a customer are 403", async () => {
    const { id } = await stored();
    for (const role of ["accountant", "management", "individual"])
      expect((await read(await other(role), id)).statusCode, role).toBe(403);
  });

  it("LIV-10 EX14: a driver cannot read a photo, not even his own (403); no session is 401", async () => {
    const { d, id } = await stored();
    expect((await read(d.cookie, id)).statusCode).toBe(403);
    expect((await read(null, id)).statusCode).toBe(401);
  });

  it("LIV-10: an unknown photo is 404, and so is a photo id that is a mission or a file id", async () => {
    const { id } = await stored();
    const staff = await other("operations");
    expect((await read(staff, randomUUID())).statusCode).toBe(404);
    const file = await one("select file_id from core.mission_photos where id = $1", [id]);
    expect((await read(staff, file.file_id)).statusCode).toBe(404);
    expect((await read(staff, "not-a-uuid")).statusCode).toBe(400);
  });

  it("LIV-10: a photo whose file is not marked scanned is not served (the definer says 404)", async () => {
    const { id } = await stored();
    const staff = await other("operations");
    await q(
      "update core.files set scanned_at = null where id = (select file_id from core.mission_photos where id = $1)",
      [id],
    );
    try {
      expect((await read(staff, id)).statusCode).toBe(404);
    } finally {
      await q(
        "update core.files set scanned_at = now() where id = (select file_id from core.mission_photos where id = $1)",
        [id],
      );
    }
  });
});

describe("GH-230 0036: what the database itself allows", () => {
  const f = "core.create_mission_photo(uuid, text, text, integer, text, timestamptz)";
  const g = "core.photo_file(uuid)";

  it("RV-21: the app login has no right on the photos or the files, and PUBLIC and the read-only login cannot run the definers", async () => {
    for (const login of ["fastgo_app", "fastgo_readonly", "fastgo_worker"] as const) {
      const c = new pg.Client({ connectionString: testDb.url(login) });
      await c.connect();
      try {
        await expect(c.query("select * from core.mission_photos"), login).rejects.toThrow(
          /permission denied/,
        );
        await expect(
          c.query("insert into core.mission_photos (mission_id) values (gen_random_uuid())"),
          login,
        ).rejects.toThrow(/permission denied/);
      } finally {
        await c.end();
      }
    }
    const r = await one(
      `select has_function_privilege('fastgo_app', '${f}', 'execute') as app_a, has_function_privilege('fastgo_app', '${g}', 'execute') as app_b,
              has_function_privilege('fastgo_readonly', '${f}', 'execute') as ro_a, has_function_privilege('fastgo_readonly', '${g}', 'execute') as ro_b,
              has_function_privilege('fastgo_worker', '${f}', 'execute') as w_a, has_function_privilege('fastgo_worker', '${g}', 'execute') as w_b`,
    );
    expect(r).toEqual({
      app_a: true,
      app_b: true,
      ro_a: false,
      ro_b: false,
      w_a: false,
      w_b: false,
    });
  });

  it("RV-21: the definers pin their search_path and are owned by the NOLOGIN writer, which has no UPDATE on the photos", async () => {
    const rows = (
      await q(
        `select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.proconfig::text as cfg
           from pg_proc p where p.proname in ('create_mission_photo', 'photo_file') and p.pronamespace = 'core'::regnamespace order by 1`,
      )
    ).rows;
    expect(rows.map((r) => [r.proname, r.owner, r.prosecdef])).toEqual([
      ["create_mission_photo", "fastgo_driver_writer", true],
      ["photo_file", "fastgo_driver_writer", true],
    ]);
    for (const r of rows) expect(r.cfg).toContain("search_path=pg_catalog, core, pg_temp");
    // RV-21: no table-level UPDATE; since 0037 (GH-230 slice 2) the one column the failure-event definer sets, `used_at`, and no other.
    const upd = await one(
      `select has_table_privilege('fastgo_driver_writer', 'core.mission_photos', 'UPDATE') as t,
              has_column_privilege('fastgo_driver_writer', 'core.mission_photos', 'used_at', 'UPDATE') as used,
              has_column_privilege('fastgo_driver_writer', 'core.mission_photos', 'file_id', 'UPDATE') as file,
              has_column_privilege('fastgo_driver_writer', 'core.mission_photos', 'mission_id', 'UPDATE') as mission`,
    );
    expect(upd).toEqual({ t: false, used: true, file: false, mission: false });
  });

  it("LIV-10: the writer reads only the driver's own photos (the policy), and a photo of another driver is invisible to him", async () => {
    const a = await driver();
    const b = await driver();
    const ma = await mission(a.id);
    const pa = (await upload(a, ma.id)).json().photo_id as string;
    // Seen as the writer with each driver's identity: his own row, never the other's.
    const as = async (who: string) => {
      const c = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
      await c.connect();
      try {
        await c.query("begin");
        await c.query("set local role fastgo_driver_writer");
        await c.query(
          "select set_config('app.user_id', $1, true), set_config('app.role', 'driver', true)",
          [who],
        );
        return (await c.query("select id from core.mission_photos where id = $1", [pa])).rowCount;
      } finally {
        await c.query("rollback");
        await c.end();
      }
    };
    expect(await as(a.id)).toBe(1);
    expect(await as(b.id)).toBe(0);
  });

  it("R502: the definer refuses file values that are not those of a photo (the last line, RV-22), and a non-driver caller", async () => {
    const d = await driver();
    const m = await mission(d.id);
    const call = async (who: string, role: string, args: string) => {
      const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
      await c.connect();
      try {
        await c.query("begin");
        await c.query(
          "select set_config('app.user_id', $1, true), set_config('app.role', $2, true)",
          [who, role],
        );
        return await c.query(`select * from core.create_mission_photo($1::uuid, ${args})`, [m.id]);
      } finally {
        await c.query("rollback");
        await c.end();
      }
    };
    const key = `photo/${randomUUID()}`;
    const sha = "a".repeat(64);
    const now = "now()";
    await expect(
      call(d.id, "driver", `'${key}', 'application/pdf', 10, '${sha}', ${now}`),
    ).rejects.toThrow(/not those of a photo/);
    await expect(
      call(d.id, "driver", `'${key}', 'image/jpeg', 5242881, '${sha}', ${now}`),
    ).rejects.toThrow(/not those of a photo/);
    await expect(
      call(d.id, "driver", `'contact/${randomUUID()}', 'image/jpeg', 10, '${sha}', ${now}`),
    ).rejects.toThrow(/not those of a photo/);
    await expect(call(d.id, "driver", `'${key}', null, 10, '${sha}', ${now}`)).rejects.toThrow(
      /come together/,
    );
    const staff = (
      await q(
        `insert into core.accounts (kind, role, full_name) values ('staff', 'operations', 'Agent Test') returning id`,
      )
    ).rows[0].id as string;
    await expect(call(staff, "operations", `null, null, null, null, ${now}`)).rejects.toThrow(
      /forbidden/,
    );
    const dry = await call(d.id, "driver", `null, null, null, null, ${now}`);
    expect(dry.rows).toEqual([{ o_verdict: "open", o_photo: null }]);
  });
});
