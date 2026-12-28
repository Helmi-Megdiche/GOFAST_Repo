import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { MISSION_EVENT_MAX_SKEW_MS, MISSION_REFUSAL_REASON_MAX_CODE_POINTS } from "@fastgo/domain";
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

// GH-205 DA3 (LIV-03, LIV-04, EX14, 0033): the driver's missions, over HTTP (both transports, the rights, the answers) and in the
// database (the caller comes from the request, the locks, the checks). Every test says what it protects; the mutations that must turn
// them red are in the PR report (RV-12).

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
// RV-08: the API reads this clock (ahead of the database's now()).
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
  // two zones to tell the pickup's from the delivery's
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
type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any; body: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Opts = { body?: unknown; cookie?: string; bearer?: string };
const call = (method: "GET" | "POST", url: string, opts: Opts = {}): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: "127.0.0.1",
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.cookie ? { cookie: `session=${opts.cookie}`, origin: ORIGIN } : {}),
      ...(opts.bearer !== undefined ? { authorization: `Bearer ${opts.bearer}` } : {}),
    },
  }) as unknown as Promise<Res>;

let seq = 0;
/** A driver with a phone and both kinds of session. Fake name, Tunisian-format fake phone. */
async function driver(on = true) {
  seq += 1;
  const done = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    { name: "Karim Ben Salah", phone: `+2165${String(5000000 + seq)}`, label: "Samsung A14" },
    PIN,
  );
  const device = (
    await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
      done.driverId,
    ])
  ).rows[0].id as string;
  const from = await validFrom(done.driverId);
  const store = new SessionStore(redis);
  const cookie = await store.create(done.driverId, true, from, { deviceId: device, bearer: false });
  const bearer = await store.create(done.driverId, true, from, { deviceId: device, bearer: true });
  if (on)
    await q(`insert into core.driver_duty (driver_id, on_duty, since) values ($1, true, now())`, [
      done.driverId,
    ]);
  return { id: done.driverId, device, cookie, bearer };
}
type Driver = Awaited<ReturnType<typeof driver>>;
async function validFrom(id: string) {
  return (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
}
async function other(role: string) {
  seq += 1;
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ($1, $2, 'Compte Test') returning id`,
      [kind, role],
    )
  ).rows[0].id as string;
  if (role === "merchant") {
    const company = (
      await q(`insert into core.companies (legal_name) values ('Boutique Test') returning id`)
    ).rows[0].id as string;
    await q(
      `insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')`,
      [company, id],
    );
  }
  const from = await validFrom(id);
  const fixed = role !== "individual" && role !== "merchant";
  const store = new SessionStore(redis);
  return {
    id,
    cookie: await store.create(id, fixed, from),
    bearer: await store.create(id, fixed, from, { bearer: true } as never),
  };
}

type ParcelSpec = { cod?: number; status?: string; size?: string; weight?: number; proof?: string };
type PlaceOpts = {
  status?: string;
  payment?: string;
  total?: number;
  merchant?: boolean;
  parcels?: ParcelSpec[];
  pin?: [number, number] | null;
  landmark?: string;
  destLandmark?: string;
  /** The recipient has no address and the order no arrival zone (an order with no quote): the delivery zone is unknown (N3). */
  noArrival?: boolean;
  service?: string;
};
/** An order with its owner, both addresses, the recipient and its parcels. Fake names, fake phones. */
async function place(o: PlaceOpts = {}) {
  seq += 1;
  const zones = (await q("select id, name from core.zones order by name")).rows as {
    id: string;
    name: string;
  }[];
  const owner = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id`,
    )
  ).rows[0].id as string;
  const company = o.merchant
    ? ((await q(`insert into core.companies (legal_name) values ('Boutique Test') returning id`))
        .rows[0].id as string)
    : null;
  const own = company ? [null, company] : [owner, null];
  const pin = o.pin === undefined ? [10.18, 36.8] : o.pin;
  const pickup = (
    await q(
      `insert into core.addresses (owner_account_id, owner_company_id, line, landmark, zone_id, location)
       values ($1, $2, 'Rue du Départ 1', $3, $4, ${pin ? "ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography" : "null"}) returning id`,
      pin
        ? [...own, o.landmark ?? "Près du café", zones[0]!.id, pin[0], pin[1]]
        : [...own, o.landmark ?? "Près du café", zones[0]!.id],
    )
  ).rows[0].id as string;
  const dest = (
    await q(
      `insert into core.addresses (owner_account_id, owner_company_id, line, landmark, zone_id) values ($1, $2, 'Avenue de l''Arrivée 9', $4, $3) returning id`,
      [...own, zones[1]!.id, o.destLandmark ?? ""],
    )
  ).rows[0].id as string;
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id) values ($1, $2, 'Leila Destinataire', $3, $4) returning id`,
      [...own, `+2162099${String(1000 + seq)}`, o.noArrival ? null : dest],
    )
  ).rows[0].id as string;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id, sender_name, sender_phone, pickup_slot_start, pickup_slot_end)
       values ($1, $2, $3, $4, $5, $6, 'sender', $7, $8, $9, 'Sami Expéditeur', '+21620555000', '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
      [
        `FG-M${String(seq).padStart(3, "0")}-0000`,
        ...own,
        owner,
        o.service ?? "standard",
        o.payment ?? "cashPickup",
        o.total ?? 10000,
        pickup,
        recipient,
      ],
    )
  ).rows[0].id as string;
  let position = 0;
  for (const p of o.parcels ?? [{}]) {
    position += 1;
    const cod = p.cod ?? 0;
    await q(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes, status) values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        order,
        p.size ?? "small",
        p.weight ?? 800,
        cod > 0 ? "codeOrAgentPhoneWithSignatureAndPhoto" : (p.proof ?? "codeOrPhotoWithPosition"),
        position,
        cod,
        p.status ?? "to_collect",
      ],
    );
  }
  // COD is set while the order is `received`, then the order moves on
  await q("update core.orders set status = $2 where id = $1", [order, o.status ?? "confirmed"]);
  return { order, owner, company, pickup, dest, recipient, zones };
}
type MissionOpts = {
  kind?: string;
  status?: string;
  expiresAt?: Date | null;
  offeredAt?: Date;
  order?: string;
};
async function offer(driverId: string | null, o: MissionOpts = {}, placeOpts: PlaceOpts = {}) {
  const order = o.order ?? (await place(placeOpts)).order;
  const status = o.status ?? "proposed";
  const row = await one(
    `insert into core.missions (order_id, driver_id, kind, status, expires_at, offered_at, accepted_at, arrived_at, refusal_reason)
     values ($1, $2, $3, $4, $5, coalesce($6, now()),
             case when $4::text in ('accepted', 'arrived') then date_trunc('milliseconds', now() - interval '1 hour') end,
             case when $4::text = 'arrived' then date_trunc('milliseconds', now() - interval '30 minutes') end,
             case when $4::text = 'refused' then 'indisponible' end) returning id`,
    [order, driverId, o.kind ?? "pickup", status, o.expiresAt ?? null, o.offeredAt ?? null],
  );
  return { id: row.id as string, order };
}
const tick = (ms = 60_000) => {
  clock.now += ms;
};
const iso = () => new Date(clock.now).toISOString();
const accept = (d: Driver, id: string, via: "cookie" | "bearer" = "cookie") =>
  call(
    "POST",
    `/v1/missions/${id}/accept`,
    via === "cookie" ? { cookie: d.cookie } : { bearer: d.bearer },
  );
const refuse = (d: Driver, id: string, reason: unknown, via: "cookie" | "bearer" = "cookie") =>
  call(
    "POST",
    `/v1/missions/${id}/refuse`,
    via === "cookie"
      ? { cookie: d.cookie, body: { reason } }
      : { bearer: d.bearer, body: { reason } },
  );
const arrive = (
  d: Driver,
  id: string,
  body: { event_id?: string; occurred_at?: string; type?: string },
  via: "cookie" | "bearer" = "cookie",
) => {
  const full = { event_id: randomUUID(), occurred_at: iso(), type: "arrived", ...body };
  return call(
    "POST",
    `/v1/missions/${id}/events`,
    via === "cookie" ? { cookie: d.cookie, body: full } : { bearer: d.bearer, body: full },
  );
};
const list = (d: Driver, query = "", via: "cookie" | "bearer" = "cookie") =>
  call(
    "GET",
    `/v1/missions${query}`,
    via === "cookie" ? { cookie: d.cookie } : { bearer: d.bearer },
  );
const events = async (order: string) =>
  (
    await q(
      `select subject_type, from_status, to_status, actor_id, client_event_id from core.status_events where order_id = $1 and subject_type <> 'x' order by seq`,
      [order],
    )
  ).rows as { subject_type: string; from_status: string; to_status: string; actor_id: string }[];
const missionRow = (id: string) =>
  one(
    "select status, accepted_at, arrived_at, refusal_reason, xmin::text as version from core.missions where id = $1",
    [id],
  );
const orderStatus = async (id: string) =>
  (await one("select status from core.orders where id = $1", [id])).status as string;

// ---- who may call, and EX14 ----------------------------------------------------------------------------------------------------------
describe("GH-205 DA3 EX14: the driver sees and acts on his own missions only", () => {
  it("a mission of another driver is 404, the same answer as an unknown id, on all three actions and both transports; nothing changes", async () => {
    const a = await driver();
    const b = await driver();
    const m = await offer(a.id);
    const before = await missionRow(m.id);
    const evBefore = await events(m.order);
    for (const via of ["cookie", "bearer"] as const) {
      for (const id of [m.id, randomUUID()]) {
        const answers = [
          await accept(b, id, via),
          await refuse(b, id, "non", via),
          await arrive(b, id, {}, via),
        ];
        for (const r of answers) {
          expect([via, r.statusCode, r.json().error.code]).toEqual([via, 404, "NOT_FOUND"]);
          expect(r.headers.date).toBeTruthy();
        }
      }
    }
    expect(await missionRow(m.id)).toEqual(before);
    expect(await events(m.order)).toEqual(evBefore);
  });

  it("the list shows his own missions only, on both transports", async () => {
    const a = await driver();
    const b = await driver();
    const mine = await offer(a.id);
    const theirs = await offer(b.id);
    for (const via of ["cookie", "bearer"] as const) {
      const r = await list(a, "", via);
      expect([via, r.statusCode]).toEqual([via, 200]);
      const ids = r.json().items.map((m: { id: string }) => m.id);
      expect(ids).toContain(mine.id);
      expect(ids).not.toContain(theirs.id);
      expect(r.headers.date).toBeTruthy();
    }
  });

  it("every other role: 403 with a cookie, 401 with a bearer (only a driver's phone has one) on the four routes; nothing written", async () => {
    const d = await driver();
    const m = await offer(d.id);
    const before = await missionRow(m.id);
    const roles = [
      "individual",
      "merchant",
      "agent",
      "operations",
      "customer_service",
      "accountant",
      "management",
      "cashier",
      "logistics",
      "admin",
    ];
    for (const role of roles) {
      const s = await other(role);
      const routes: ["GET" | "POST", string, unknown][] = [
        ["GET", "/v1/missions", undefined],
        ["POST", `/v1/missions/${m.id}/accept`, undefined],
        ["POST", `/v1/missions/${m.id}/refuse`, { reason: "non" }],
        [
          "POST",
          `/v1/missions/${m.id}/events`,
          { event_id: randomUUID(), occurred_at: iso(), type: "arrived" },
        ],
      ];
      for (const [method, url, body] of routes) {
        const viaCookie = await call(method, url, { cookie: s.cookie, body });
        const viaBearer = await call(method, url, { bearer: s.bearer, body });
        expect([role, url, viaCookie.statusCode, viaBearer.statusCode]).toEqual([
          role,
          url,
          403,
          401,
        ]);
        expect(viaCookie.headers.date).toBeTruthy();
      }
    }
    expect(await missionRow(m.id)).toEqual(before);
  });

  it("no session and a broken bearer: 401, with the Date header", async () => {
    const m = await offer((await driver()).id);
    for (const [method, url] of [
      ["GET", "/v1/missions"],
      ["POST", `/v1/missions/${m.id}/accept`],
    ] as const) {
      expect((await call(method, url)).statusCode).toBe(401);
      const bad = await call(method, url, { bearer: "nope" });
      expect(bad.statusCode).toBe(401);
      expect(bad.headers.date).toBeTruthy();
    }
  });
});

// ---- the list ------------------------------------------------------------------------------------------------------------------------
describe("GH-205 DA3 LIV-04: the list", () => {
  it("only live missions: proposed (not expired), accepted, arrived; never refused, expired, finished, a delay that has passed or a closed one", async () => {
    const d = await driver();
    const live: string[] = [];
    for (const status of ["proposed", "accepted", "arrived"])
      live.push((await offer(d.id, { status })).id);
    live.push((await offer(d.id, { expiresAt: new Date(clock.now + 60_000) })).id); // a delay not yet over
    for (const status of ["refused", "expired", "finished"]) await offer(d.id, { status });
    await offer(d.id, { expiresAt: new Date(clock.now - 1000) }); // proposed, delay passed
    const r = await list(d);
    const got = r.json().items.map((m: { id: string }) => m.id);
    expect(new Set(got)).toEqual(new Set(live));
    expect(r.json().next_cursor).toBeNull();
  });

  it("status filter: repeatable, keeps the asked live states; a state outside the three is 400; without it all three", async () => {
    const d = await driver();
    const p = await offer(d.id, { status: "proposed" });
    const ac = await offer(d.id, { status: "accepted" });
    const ar = await offer(d.id, { status: "arrived" });
    const ids = async (query: string) =>
      new Set((await list(d, query)).json().items.map((m: { id: string }) => m.id));
    expect(await ids("?status=accepted")).toEqual(new Set([ac.id]));
    expect(await ids("?status=proposed&status=arrived")).toEqual(new Set([p.id, ar.id]));
    expect(await ids("")).toEqual(new Set([p.id, ac.id, ar.id]));
    for (const bad of ["refused", "expired", "finished", "nope"]) {
      const r = await list(d, `?status=${bad}`);
      expect([bad, r.statusCode, r.json().error.code]).toEqual([bad, 400, "VALIDATION_FAILED"]);
    }
  });

  it("oldest offered_at first (ties by id); a cursor walks the pages with no repeat and no gap; server_time is the injected clock", async () => {
    const d = await driver();
    const base = Date.now() - 3_600_000;
    const made: { id: string; at: number }[] = [];
    // five missions, two of them at the same instant (the id breaks the tie), inserted out of order
    for (const k of [3, 1, 4, 1, 2]) {
      const m = await offer(d.id, { offeredAt: new Date(base + k * 1000) });
      made.push({ id: m.id, at: k });
    }
    const want = made.sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1)).map((m) => m.id);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r: Res = await list(d, `?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(r.statusCode).toBe(200);
      expect(r.json().server_time).toBe(iso());
      seen.push(...r.json().items.map((m: { id: string }) => m.id));
      cursor = r.json().next_cursor;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(want);
    const bad = await list(d, "?cursor=not-a-cursor");
    expect([bad.statusCode, bad.json().error.fields]).toEqual([
      400,
      [{ name: "cursor", reason: "invalid" }],
    ]);
  });

  it("an offer: the delivery name is null (AL05) and no phone of anybody is in the answer; the contract fields are exact", async () => {
    const d = await driver();
    const p = await place({
      payment: "cashPickup",
      total: 12000,
      // N4: a landmark is free text and can hold a phone number: it is not sent while the mission is proposed (both legs)
      landmark: "Près du café, sonner chez Sami 20 555 000",
      destLandmark: "Face à la pharmacie, appeler Leila 20 999 111",
      parcels: [
        { size: "medium", weight: 700 },
        { size: "small", weight: 300 },
      ],
    });
    const m = await offer(d.id, { order: p.order });
    const r = await list(d);
    const mission = r.json().items.find((x: { id: string }) => x.id === m.id);
    expect(mission).toEqual({
      id: m.id,
      order_id: p.order,
      tracking_number: expect.stringMatching(/^FG-M\d{3}-0000$/),
      kind: "pickup",
      status: "proposed",
      offered_at: expect.any(String),
      expires_at: null,
      arrived_at: null,
      finished_at: null,
      service: "standard",
      pickup: {
        name: "Sami Expéditeur",
        street: "Rue du Départ 1",
        zone_id: p.zones[0]!.id,
        zone_name: p.zones[0]!.name,
        note: null,
        latitude: 36.8,
        longitude: 10.18,
        window: { start_at: "2026-11-20T08:00:00.000Z", end_at: "2026-11-20T10:00:00.000Z" },
      },
      delivery: {
        name: null,
        street: "Avenue de l'Arrivée 9",
        zone_id: p.zones[1]!.id,
        zone_name: p.zones[1]!.name,
        note: null,
        latitude: null,
        longitude: null,
        window: null,
        recipient_position: null, // SUI-03: none shared
      },
      parcels: { count: 2, size: "medium", weight_grams: 1000 },
      cash_to_collect_millimes: 12000,
      proof_level: "codeOrPhotoWithPosition",
      can_call: false, // SUI-08: an offer is never called from (and calls are off in this file)
    });
    expect(r.body).not.toMatch(/\+216|phone|Leila|555 000|999 111/);
    // once accepted the recipient's name and both landmarks show
    await accept(d, m.id);
    const after = (await list(d)).json().items.find((x: { id: string }) => x.id === m.id);
    expect(after.delivery.name).toBe("Leila Destinataire");
    expect([after.pickup.note, after.delivery.note]).toEqual([
      "Près du café, sonner chez Sami 20 555 000",
      "Face à la pharmacie, appeler Leila 20 999 111",
    ]);
    expect(after.status).toBe("accepted");
  });

  it("the proof level of the mission is the strongest of its parcels; a canceled parcel does not count", async () => {
    const d = await driver();
    const p = await place({
      parcels: [
        { proof: "codeOrSignatureAndPhoto" },
        { proof: "codeOrPhotoWithPosition" },
        {
          proof: "codeOrAgentPhoneWithSignatureAndPhoto",
          status: "canceled",
          size: "large",
          weight: 5000,
        },
      ],
    });
    const m = await offer(d.id, { order: p.order });
    const got = (await list(d)).json().items.find((x: { id: string }) => x.id === m.id);
    expect([got.proof_level, got.parcels]).toEqual([
      "codeOrSignatureAndPhoto",
      { count: 2, size: "small", weight_grams: 1600 },
    ]);
  });
});

// ---- the cash --------------------------------------------------------------------------------------------------------------------------
describe("GH-205 DA3 supervisor change 2: cash_to_collect_millimes", () => {
  const cash = async (kind: string, o: PlaceOpts, status = "proposed") => {
    const d = await driver();
    const m = await offer(d.id, { kind, status }, o);
    return (await list(d)).json().items.find((x: { id: string }) => x.id === m.id)
      .cash_to_collect_millimes as number | null;
  };

  it("a pickup mission: the order total when cashPickup; null for cashDelivery and account", async () => {
    expect(await cash("pickup", { payment: "cashPickup", total: 9000 })).toBe(9000);
    expect(await cash("pickup", { payment: "cashDelivery", total: 9000 })).toBeNull();
    expect(await cash("pickup", { payment: "account", total: 9000 })).toBeNull();
  });

  it("a pickup mission never carries a COD, even on a merchant order paid at pickup", async () => {
    expect(
      await cash("pickup", {
        merchant: true,
        payment: "cashPickup",
        total: 9000,
        parcels: [{ cod: 40000 }],
      }),
    ).toBe(9000);
    expect(
      await cash("pickup", {
        merchant: true,
        payment: "account",
        total: 9000,
        parcels: [{ cod: 40000 }],
      }),
    ).toBeNull();
  });

  it("a delivery mission: the COD of the parcels plus the order total when cashDelivery", async () => {
    // an offered delivery asks for the parcels ready to leave (R501, #437): a picked up order, parcels taken
    const taken = { status: "taken" };
    expect(
      await cash("delivery", {
        status: "picked_up",
        merchant: true,
        payment: "cashDelivery",
        total: 9000,
        parcels: [
          { cod: 40000, ...taken },
          { cod: 2500, ...taken },
        ],
      }),
    ).toBe(51500);
    expect(
      await cash("delivery", {
        status: "picked_up",
        merchant: true,
        payment: "account",
        total: 9000,
        parcels: [{ cod: 40000, ...taken }, taken],
      }),
    ).toBe(40000);
    expect(
      await cash("delivery", {
        status: "picked_up",
        payment: "cashDelivery",
        total: 9000,
        parcels: [taken],
      }),
    ).toBe(9000);
  });

  it("a canceled parcel's COD is left out; a delivered one still counts", async () => {
    expect(
      await cash(
        "delivery",
        {
          merchant: true,
          payment: "account",
          parcels: [
            { cod: 40000, status: "canceled" },
            { cod: 3000 },
            { cod: 700, status: "handed_over" },
          ],
        },
        "accepted",
      ),
    ).toBe(3700);
  });

  it("null when there is nothing to collect (0 is never sent)", async () => {
    expect(await cash("delivery", { payment: "cashPickup", total: 9000 })).toBeNull();
    expect(await cash("delivery", { payment: "account", total: 9000 })).toBeNull();
    expect(await cash("pickup", { payment: "cashPickup", total: 0 })).toBeNull();
  });
});

// ---- accept ----------------------------------------------------------------------------------------------------------------------------
describe("GH-205 DA3 LIV-03: accept", () => {
  it("a pickup mission: accepted, the order moves confirmed -> assigned ONCE, one event each with the driver as actor; both transports", async () => {
    for (const via of ["cookie", "bearer"] as const) {
      const d = await driver();
      const m = await offer(d.id);
      tick();
      const r = await accept(d, m.id, via);
      expect([via, r.statusCode, r.json().status, r.json().id]).toEqual([
        via,
        200,
        "accepted",
        m.id,
      ]);
      expect(r.headers.date).toBeTruthy();
      expect(await orderStatus(m.order)).toBe("assigned");
      const row = await missionRow(m.id);
      expect(row.accepted_at.toISOString()).toBe(iso());
      const ev = (await events(m.order)).filter((e) => e.subject_type !== "x");
      expect(ev.map((e) => [e.subject_type, e.from_status, e.to_status, e.actor_id])).toEqual([
        ["mission", "proposed", "accepted", d.id],
        ["order", "confirmed", "assigned", d.id],
      ]);
      // a replay writes nothing more
      tick();
      const before = await missionRow(m.id);
      const again = await accept(d, m.id, via);
      expect([again.statusCode, again.json().status]).toEqual([200, "accepted"]);
      expect(await missionRow(m.id)).toEqual(before);
      expect((await events(m.order)).length).toBe(2);
      expect(await orderStatus(m.order)).toBe("assigned");
    }
  });

  it("a DELIVERY mission: accepted; a `picked_up` order moves (to in_transit, with its event) and an `in_transit` one stays; an order never picked up has nothing ready and is notOffered (GH-230 0047, #437)", async () => {
    const d = await driver();
    for (const [orderState, after] of [
      ["picked_up", "in_transit"],
      ["in_transit", "in_transit"],
    ] as const) {
      const p = await place({ status: orderState, parcels: [{ status: "taken" }] });
      const m = await offer(d.id, { kind: "delivery", order: p.order });
      const r = await accept(d, m.id);
      expect([orderState, r.statusCode, r.json().status]).toEqual([orderState, 200, "accepted"]);
      expect(await orderStatus(p.order)).toBe(after);
      expect((await events(p.order)).map((e) => [e.subject_type, e.to_status])).toEqual(
        orderState === "picked_up"
          ? [
              ["mission", "accepted"],
              ["parcel", "in_transit"],
              ["order", "in_transit"],
            ]
          : [
              ["mission", "accepted"],
              ["parcel", "in_transit"],
            ],
      );
    }
    const p = await place({ status: "assigned" });
    const m = await offer(d.id, { kind: "delivery", order: p.order });
    const r = await accept(d, m.id);
    expect([r.statusCode, r.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "notOffered" }],
    ]);
    expect(await orderStatus(p.order)).toBe("assigned");
    expect(await events(p.order)).toEqual([]);
  });

  it("replay by state comes first: even after going off duty and after expires_at, the answer is 200 again with nothing written", async () => {
    const d = await driver();
    const m = await offer(d.id, { expiresAt: new Date(clock.now + 120_000) });
    tick(10_000);
    expect((await accept(d, m.id)).statusCode).toBe(200);
    const before = await missionRow(m.id);
    // off duty (the row the endpoint of DA2 writes) and the delay long gone
    await q("update core.driver_duty set on_duty = false where driver_id = $1", [d.id]);
    tick(3_600_000);
    const r = await accept(d, m.id);
    expect([r.statusCode, r.json().status]).toEqual([200, "accepted"]);
    expect(await missionRow(m.id)).toEqual(before);
    expect((await events(m.order)).length).toBe(2);
  });

  it("expired: the state expired, or a delay that has passed (409 status/expired); nothing written", async () => {
    const d = await driver();
    const byState = await offer(d.id, { status: "expired" });
    const byTime = await offer(d.id, { expiresAt: new Date(clock.now - 1) });
    const inTime = await offer(d.id, { expiresAt: new Date(clock.now + 5000) });
    for (const m of [byState, byTime]) {
      const before = await missionRow(m.id);
      const r = await accept(d, m.id);
      expect([r.statusCode, r.json().error.code, r.json().error.fields]).toEqual([
        409,
        "STATE_CONFLICT",
        [{ name: "status", reason: "expired" }],
      ]);
      expect(r.headers.date).toBeTruthy();
      expect(await missionRow(m.id)).toEqual(before);
      expect(await events(m.order)).toEqual([]);
    }
    expect((await accept(d, inTime.id)).statusCode).toBe(200); // the delay is not over yet
  });

  it("notOffered: any other state than proposed (refused, finished, arrived); nothing written", async () => {
    const d = await driver();
    for (const status of ["refused", "finished", "arrived"]) {
      const m = await offer(d.id, { status });
      const before = await missionRow(m.id);
      const r = await accept(d, m.id);
      expect([status, r.statusCode, r.json().error.fields]).toEqual([
        status,
        409,
        [{ name: "status", reason: "notOffered" }],
      ]);
      expect(await missionRow(m.id)).toEqual(before);
    }
  });

  it("a pickup offered while its order is not confirmed: 409 notOffered, nothing written, for every other order state", async () => {
    const d = await driver();
    for (const state of ["received", "assigned", "picked_up", "canceled", "pickup_failed"]) {
      const p = await place({ status: state });
      const m = await offer(d.id, { order: p.order });
      const evBefore = await events(p.order);
      const r = await accept(d, m.id);
      expect([state, r.statusCode, r.json().error.fields]).toEqual([
        state,
        409,
        [{ name: "status", reason: "notOffered" }],
      ]);
      expect((await missionRow(m.id)).status).toBe("proposed");
      expect(await orderStatus(p.order)).toBe(state);
      expect(await events(p.order)).toEqual(evBefore);
    }
  });

  it("off duty: 422 RULE_REFUSED offDuty and nothing written; so does a driver who never set his duty", async () => {
    const off = await driver(false);
    const never = await driver(false);
    await q(`insert into core.driver_duty (driver_id, on_duty, since) values ($1, false, null)`, [
      off.id,
    ]);
    for (const d of [off, never]) {
      const m = await offer(d.id);
      const r = await accept(d, m.id);
      expect([r.statusCode, r.json().error.code, r.json().error.fields]).toEqual([
        422,
        "RULE_REFUSED",
        [{ name: "on_duty", reason: "offDuty" }],
      ]);
      expect((await missionRow(m.id)).status).toBe("proposed");
      expect(await orderStatus(m.order)).toBe("confirmed");
      expect(await events(m.order)).toEqual([]);
    }
  });

  it("the contract's order: expired and notOffered are answered before offDuty", async () => {
    const off = await driver(false);
    const gone = await offer(off.id, { status: "finished" });
    expect((await accept(off, gone.id)).json().error.code).toBe("STATE_CONFLICT");
  });
});

// ---- refuse ----------------------------------------------------------------------------------------------------------------------------
describe("GH-205 DA3 LIV-03: refuse", () => {
  it("the reason is trimmed and stored; the answer is { id, status }; the order does not move; one event; works off duty", async () => {
    const d = await driver(false);
    const m = await offer(d.id);
    const r = await refuse(d, m.id, "  Trop loin de ma zone \n");
    expect([r.statusCode, r.json()]).toEqual([200, { id: m.id, status: "refused" }]);
    expect(r.headers.date).toBeTruthy();
    expect(
      await one("select status, refusal_reason from core.missions where id = $1", [m.id]),
    ).toEqual({
      status: "refused",
      refusal_reason: "Trop loin de ma zone",
    });
    expect(await orderStatus(m.order)).toBe("confirmed");
    expect(
      (await events(m.order)).map((e) => [e.subject_type, e.from_status, e.to_status, e.actor_id]),
    ).toEqual([["mission", "proposed", "refused", d.id]]);
  });

  it("the length: 1 code point after trimming is enough, MAX code points are, MAX+1 is 400; a code point is one (an emoji counts 1)", async () => {
    const d = await driver();
    const ok = await offer(d.id);
    expect((await refuse(d, ok.id, " x ")).statusCode).toBe(200);
    const max = await offer(d.id);
    const emoji = "😀".repeat(MISSION_REFUSAL_REASON_MAX_CODE_POINTS); // 4000 UTF-16 units, 2000 code points
    expect((await refuse(d, max.id, emoji)).statusCode).toBe(200);
    for (const [bad, reason] of [
      ["empty", ""],
      ["blank", " \t\n "],
      ["too long", "😀".repeat(MISSION_REFUSAL_REASON_MAX_CODE_POINTS + 1)],
      [
        "too long by trimming only counts the text",
        "a".repeat(MISSION_REFUSAL_REASON_MAX_CODE_POINTS + 1),
      ],
      ["a NUL character", "a\u0000b"],
      ["a lone surrogate", "a\uD800b"],
    ] as const) {
      const m = await offer(d.id);
      const r = await refuse(d, m.id, reason);
      expect([bad, r.statusCode, r.json().error.code, r.json().error.fields[0].name]).toEqual([
        bad,
        400,
        "VALIDATION_FAILED",
        "reason",
      ]);
      expect((await missionRow(m.id)).status).toBe("proposed");
    }
    // 2000 code points padded with spaces is fine: the cap is on the trimmed text
    const padded = await offer(d.id);
    expect(
      (await refuse(d, padded.id, `  ${"a".repeat(MISSION_REFUSAL_REASON_MAX_CODE_POINTS)}  `))
        .statusCode,
    ).toBe(200);
  });

  it("body: a missing reason, a non-string, an extra field: 400 from the contract", async () => {
    const d = await driver();
    const m = await offer(d.id);
    for (const body of [{}, { reason: 5 }, { reason: "x", more: 1 }]) {
      const r = await call("POST", `/v1/missions/${m.id}/refuse`, { cookie: d.cookie, body });
      expect([JSON.stringify(body), r.statusCode]).toEqual([JSON.stringify(body), 400]);
    }
    expect((await missionRow(m.id)).status).toBe("proposed");
  });

  it("replay by state: refused again by the same driver is 200 with the same body, nothing written, even after expires_at", async () => {
    const d = await driver();
    const m = await offer(d.id, { expiresAt: new Date(clock.now + 60_000) });
    const first = await refuse(d, m.id, "non");
    const before = await missionRow(m.id);
    tick(3_600_000);
    const again = await refuse(d, m.id, "une autre raison");
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    expect(await missionRow(m.id)).toEqual(before);
    expect((await events(m.order)).length).toBe(1);
    expect(
      (await one("select refusal_reason from core.missions where id = $1", [m.id])).refusal_reason,
    ).toBe("non");
  });

  it("expired and notOffered, nothing written; an accepted mission cannot be refused", async () => {
    const d = await driver();
    const expired = await offer(d.id, { expiresAt: new Date(clock.now - 1) });
    const accepted = await offer(d.id, { status: "accepted" });
    const finished = await offer(d.id, { status: "finished" });
    for (const [m, reason] of [
      [expired, "expired"],
      [accepted, "notOffered"],
      [finished, "notOffered"],
    ] as const) {
      const before = await missionRow(m.id);
      const r = await refuse(d, m.id, "non");
      expect([reason, r.statusCode, r.json().error.fields]).toEqual([
        reason,
        409,
        [{ name: "status", reason }],
      ]);
      expect(await missionRow(m.id)).toEqual(before);
    }
  });
});

// ---- arrived ---------------------------------------------------------------------------------------------------------------------------
describe("GH-205 DA3 R402: the arrived event", () => {
  const accepted = async () => {
    const d = await driver();
    const m = await offer(d.id, { status: "accepted" });
    return { d, m };
  };
  const iso2 = (offsetMs: number) => new Date(clock.now + offsetMs).toISOString();

  it("accepted -> arrived: arrived_at is the event's occurred_at, one event with the driver and the event id; both transports", async () => {
    for (const via of ["cookie", "bearer"] as const) {
      const { d, m } = await accepted();
      const eventId = randomUUID();
      const at = iso2(-90_000);
      const r = await arrive(d, m.id, { event_id: eventId, occurred_at: at }, via);
      expect([via, r.statusCode, r.json().status, r.json().arrived_at]).toEqual([
        via,
        200,
        "arrived",
        at,
      ]);
      expect(r.headers.date).toBeTruthy();
      const ev = (await q("select * from core.status_events where order_id = $1", [m.order])).rows;
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({
        subject_type: "mission",
        subject_id: m.id,
        from_status: "accepted",
        to_status: "arrived",
        actor_id: d.id,
        client_event_id: eventId,
      });
      expect(ev[0].occurred_at.toISOString()).toBe(at);
      expect(ev[0].received_at.toISOString()).toBe(iso());
    }
  });

  it("replay by event: the same id, mission, type and time answer 200 with the mission, and write nothing", async () => {
    const { d, m } = await accepted();
    const body = { event_id: randomUUID(), occurred_at: iso2(-60_000) };
    const first = await arrive(d, m.id, body);
    const before = await missionRow(m.id);
    tick(120_000);
    const again = await arrive(d, m.id, body);
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    expect(await missionRow(m.id)).toEqual(before);
    expect((await events(m.order)).length).toBe(1);
  });

  it("the same event id with another time or another mission: 409 eventReused, nothing written; the event id is per driver", async () => {
    const { d, m } = await accepted();
    const second = await offer(d.id, { status: "accepted" });
    const body = { event_id: randomUUID(), occurred_at: iso2(-60_000) };
    await arrive(d, m.id, body);
    const otherTime = await arrive(d, m.id, { ...body, occurred_at: iso2(-59_000) });
    const otherMission = await arrive(d, second.id, body);
    for (const r of [otherTime, otherMission])
      expect([r.statusCode, r.json().error.code, r.json().error.fields]).toEqual([
        409,
        "STATE_CONFLICT",
        [{ name: "event_id", reason: "eventReused" }],
      ]);
    expect((await missionRow(second.id)).status).toBe("accepted");
    // another driver may use the same id on his own mission
    const e = await accepted();
    const ok = await arrive(e.d, e.m.id, body);
    expect(ok.statusCode).toBe(200);
  });

  it("a move the thread refuses: 409 illegalMove, nothing recorded, so the same event id works once the mission is accepted", async () => {
    const d = await driver();
    const m = await offer(d.id); // proposed
    const body = { event_id: randomUUID(), occurred_at: iso2(-1000) };
    const refused = await arrive(d, m.id, body);
    expect([refused.statusCode, refused.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "illegalMove" }],
    ]);
    expect(await events(m.order)).toEqual([]);
    expect((await accept(d, m.id)).statusCode).toBe(200);
    tick(5000);
    const sent = await arrive(d, m.id, { ...body, occurred_at: iso2(0) });
    expect([sent.statusCode, sent.json().status]).toEqual([200, "arrived"]);
    // an arrived mission with a NEW event id is illegal too (and the failed id was never stored)
    const again = await arrive(d, m.id, { occurred_at: iso2(0) });
    expect([again.statusCode, again.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "illegalMove" }],
    ]);
  });

  it("occurred_at: before the acceptance is 400, after reception + 5 min is 400 (nothing written); exactly at the edges it passes", async () => {
    const edge = MISSION_EVENT_MAX_SKEW_MS;
    const { d, m } = await accepted();
    const acceptedAt = (await missionRow(m.id)).accepted_at as Date;
    const before = await missionRow(m.id);
    for (const [name, at] of [
      ["1 ms before the acceptance", new Date(acceptedAt.getTime() - 1).toISOString()],
      ["1 ms after the skew", iso2(edge + 1)],
      ["a day ahead", iso2(86_400_000)],
    ] as const) {
      const r = await arrive(d, m.id, { occurred_at: at });
      expect([name, r.statusCode, r.json().error.code, r.json().error.fields[0].name]).toEqual([
        name,
        400,
        "VALIDATION_FAILED",
        "occurred_at",
      ]);
    }
    expect(await missionRow(m.id)).toEqual(before);
    expect(await events(m.order)).toEqual([]);
    expect((await arrive(d, m.id, { occurred_at: acceptedAt.toISOString() })).statusCode).toBe(200);
    const next = await accepted();
    expect((await arrive(next.d, next.m.id, { occurred_at: iso2(edge) })).statusCode).toBe(200);
  });

  it("a long-ago occurred_at after the acceptance is valid (offline event); an unknown type or a bad body is 400", async () => {
    const { d, m } = await accepted();
    const bad: unknown[] = [
      { type: "finished" },
      { event_id: "nope" },
      { occurred_at: "yesterday" },
      { occurred_at: "2026-02-30T10:00:00Z" },
    ];
    for (const body of bad) {
      const r = await arrive(d, m.id, body as never);
      expect([JSON.stringify(body), r.statusCode]).toEqual([JSON.stringify(body), 400]);
    }
    expect((await missionRow(m.id)).status).toBe("accepted");
    const old = new Date(
      ((await missionRow(m.id)).accepted_at as Date).getTime() + 1000,
    ).toISOString();
    expect((await arrive(d, m.id, { occurred_at: old })).statusCode).toBe(200);
  });
});

// ---- the database: the caller comes from the request, RV-21, RV-23 ---------------------------------------------------------------------
type Caller = { user: string; role: string };
async function as<T = Record<string, unknown>>(who: Caller, text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
  await c.connect();
  try {
    await c.query("begin");
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true), set_config('app.role', $2, true)",
      [who.user, who.role],
    );
    const r = await c.query(text, values);
    await c.query("commit");
    return r.rows as T[];
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}
const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string; hint?: string }) =>
      `${e.code}${e.hint && /^[A-Za-z_]+$/.test(e.hint) ? `/${e.hint}` : ""}`,
  );
const at = () => new Date(clock.now).toISOString();

describe("GH-205 DA3 change 1, RV-19: the caller is the request's actor, never a parameter", () => {
  it("acting for another driver changes nothing and returns nothing: not found, whatever the second driver is", async () => {
    const a = await driver();
    const b = await driver();
    const m = await offer(a.id);
    const second = await offer(a.id, { status: "accepted" });
    const before = [await missionRow(m.id), await missionRow(second.id)];
    const asB: Caller = { user: b.id, role: "driver" };
    expect(await code(as(asB, "select core.accept_mission($1, $2)", [m.id, at()]))).toBe("P0002");
    expect(await code(as(asB, "select core.refuse_mission($1, 'non', $2)", [m.id, at()]))).toBe(
      "P0002",
    );
    expect(
      await code(
        as(asB, "select core.mission_arrived($1, $2, $3, $4)", [
          second.id,
          randomUUID(),
          at(),
          at(),
        ]),
      ),
    ).toBe("P0002");
    expect(
      await as(asB, "select id from core.driver_missions(null, null, null, 50, $1, $2)", [
        at(),
        m.id,
      ]),
    ).toEqual([]);
    // the read, as the owner, finds it only for the owner
    expect(
      (
        await as(
          a.id ? { user: a.id, role: "driver" } : asB,
          "select id from core.driver_missions(null, null, null, 50, $1, $2)",
          [at(), m.id],
        )
      ).length,
    ).toBe(1);
    expect([await missionRow(m.id), await missionRow(second.id)]).toEqual(before);
    expect(await events(m.order)).toEqual([]);
  });

  it("there is no driver parameter: an extra argument finds no function; no actor at all is refused", async () => {
    const a = await driver();
    const m = await offer(a.id);
    const me: Caller = { user: a.id, role: "driver" };
    expect(
      await code(as(me, "select core.accept_mission($1, $2, $3::uuid)", [m.id, at(), a.id])),
    ).toBe("42883");
    expect(
      await code(as(me, "select core.refuse_mission($1, 'x', $2, $3::uuid)", [m.id, at(), a.id])),
    ).toBe("42883");
    const args = (
      await q(
        "select proname, pronargs from pg_proc where pronamespace = 'core'::regnamespace and proname in ('accept_mission', 'refuse_mission', 'mission_arrived') order by 1",
      )
    ).rows;
    expect(args).toEqual([
      { proname: "accept_mission", pronargs: 2 },
      { proname: "mission_arrived", pronargs: 4 },
      { proname: "refuse_mission", pronargs: 3 },
    ]);
    const none = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await none.connect();
    try {
      await expect(
        none.query("select core.accept_mission($1, now())", [m.id]),
      ).rejects.toMatchObject({ code: "42501" });
      expect(
        (await none.query("select * from core.driver_missions(null, null, null, 10, now())")).rows,
      ).toEqual([]);
    } finally {
      await none.end();
    }
    expect((await missionRow(m.id)).status).toBe("proposed");
  });

  it("the stored account decides: a session that says driver for an agent, a customer, a closed driver or an unknown id is refused (42501), nothing written; the read is empty", async () => {
    const agent = await other("agent");
    const customer = await other("individual");
    const closed = await driver();
    const m = await offer(closed.id);
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [closed.id],
    );
    for (const who of [agent.id, customer.id, closed.id, randomUUID()]) {
      const me: Caller = { user: who, role: "driver" };
      expect([who, await code(as(me, "select core.accept_mission($1, $2)", [m.id, at()]))]).toEqual(
        [who, "42501"],
      );
      expect(await code(as(me, "select core.refuse_mission($1, 'x', $2)", [m.id, at()]))).toBe(
        "42501",
      );
      expect(
        await code(
          as(me, "select core.mission_arrived($1, $2, $3, $4)", [m.id, randomUUID(), at(), at()]),
        ),
      ).toBe("42501");
      expect(
        await as(me, "select id from core.driver_missions(null, null, null, 10, $1)", [at()]),
      ).toEqual([]);
    }
    expect((await missionRow(m.id)).status).toBe("proposed");
  });

  it("null arguments are refused (22004), nothing written", async () => {
    const a = await driver();
    const m = await offer(a.id);
    const me: Caller = { user: a.id, role: "driver" };
    expect(await code(as(me, "select core.accept_mission($1, null)", [m.id]))).toBe("22004");
    expect(await code(as(me, "select core.accept_mission(null, $1)", [at()]))).toBe("22004");
    expect(await code(as(me, "select core.refuse_mission($1, null, $2)", [m.id, at()]))).toBe(
      "22004",
    );
    expect(
      await code(as(me, "select core.mission_arrived($1, null, $2, $3)", [m.id, at(), at()])),
    ).toBe("22004");
    expect((await missionRow(m.id)).status).toBe("proposed");
  });
});

describe("GH-205 DA3: the two layers of the arrived move (service, then definer)", () => {
  it("the definer refuses a move the thread does not allow by itself: proposed and arrived missions, 55000 illegalMove, nothing recorded", async () => {
    const a = await driver();
    const me: Caller = { user: a.id, role: "driver" };
    for (const status of ["proposed", "arrived", "refused", "finished"]) {
      const m = await offer(a.id, { status });
      const before = await missionRow(m.id);
      expect([
        status,
        await code(
          as(me, "select core.mission_arrived($1, $2, $3, $4)", [m.id, randomUUID(), at(), at()]),
        ),
      ]).toEqual([status, "55000/illegalMove"]);
      expect(await missionRow(m.id)).toEqual(before);
      expect(await events(m.order)).toEqual([]);
    }
  });

  it("the definer's own last lines: 22023 for an occurred_at out of range, 22023 for a reason out of range", async () => {
    const a = await driver();
    const me: Caller = { user: a.id, role: "driver" };
    const m = await offer(a.id, { status: "accepted" });
    expect(
      await code(
        as(me, "select core.mission_arrived($1, $2, now() - interval '1 day', $3)", [
          m.id,
          randomUUID(),
          at(),
        ]),
      ),
    ).toBe("22023/occurred_at");
    expect(
      await code(
        as(
          me,
          "select core.mission_arrived($1, $2, $3::timestamptz + interval '301 seconds', $3)",
          [m.id, randomUUID(), at()],
        ),
      ),
    ).toBe("22023/occurred_at");
    const p = await offer(a.id);
    expect(await code(as(me, "select core.refuse_mission($1, '   ', $2)", [p.id, at()]))).toBe(
      "22023/reason",
    );
    expect(
      await code(
        as(me, "select core.refuse_mission($1, repeat('a', $3), $2)", [
          p.id,
          at(),
          MISSION_REFUSAL_REASON_MAX_CODE_POINTS + 1,
        ]),
      ),
    ).toBe("22023/reason");
    expect(
      await code(
        as(me, "select core.refuse_mission($1, repeat('a', $3), $2)", [
          p.id,
          at(),
          MISSION_REFUSAL_REASON_MAX_CODE_POINTS,
        ]),
      ),
    ).toBe("ok");
  });
});

describe("GH-205 DA3 RV-21 RV-23: the app cannot write missions; every new CHECK says what NULL means", () => {
  it("INSERT stays staff's; UPDATE of the status, accepted_at, arrived_at or refusal_reason as a driver, an agent or a customer: 42501; nothing changed", async () => {
    const d = await driver();
    const m = await offer(d.id);
    const before = await missionRow(m.id);
    const staff = await other("operations");
    for (const who of [
      { user: d.id, role: "driver" },
      { user: staff.id, role: "operations" },
      { user: staff.id, role: "admin" },
      { user: randomUUID(), role: "individual" },
    ]) {
      for (const text of [
        `update core.missions set status = 'accepted' where id = '${m.id}'`,
        `update core.missions set accepted_at = now() where id = '${m.id}'`,
        `update core.missions set arrived_at = now() where id = '${m.id}'`,
        `update core.missions set refusal_reason = 'x' where id = '${m.id}'`,
      ])
        expect([who.role, text, await code(as(who, text))]).toEqual([who.role, text, "42501"]);
    }
    expect(await missionRow(m.id)).toEqual(before);
  });

  it.each([
    ["accepted without accepted_at", `('accepted', null, null, null)`],
    ["arrived without accepted_at", `('arrived', null, now(), null)`],
    ["arrived_at set with no accepted_at (refused)", `('refused', null, now(), 'x')`],
    ["arrival before the acceptance", `('arrived', now(), now() - interval '1 minute', null)`],
    ["refused without a reason", `('refused', null, null, null)`],
    ["a reason on a mission that is not refused", `('proposed', null, null, 'x')`],
    ["a reason with outer blanks", `('refused', null, null, ' x ')`],
    ["a reason of blanks", `('refused', null, null, '   ')`],
    ["an empty reason", `('refused', null, null, '')`],
  ])("refused by the table (23514): %s", async (_name, values) => {
    const p = await place();
    await expect(
      q(
        `insert into core.missions (order_id, kind, status, accepted_at, arrived_at, refusal_reason) select $1, 'pickup', v.s, v.a::timestamptz, v.r::timestamptz, v.x from (values ${values}) as v(s, a, r, x)`,
        [p.order],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("a reason of MAX code points passes the table, MAX+1 does not; NULL is allowed where nothing is said (proposed, accepted, arrived at the acceptance)", async () => {
    // one order per row: 0028 allows one active pickup mission per order
    const ins = async (
      status: string,
      accepted: string | null,
      arrived: string | null,
      reason: string | null,
    ) =>
      q(
        `insert into core.missions (order_id, kind, status, accepted_at, arrived_at, refusal_reason) values ($1, 'pickup', $2, $3, $4, $5)`,
        [(await place()).order, status, accepted, arrived, reason],
      );
    await ins("refused", null, null, "😀".repeat(MISSION_REFUSAL_REASON_MAX_CODE_POINTS));
    await expect(
      ins("refused", null, null, "😀".repeat(MISSION_REFUSAL_REASON_MAX_CODE_POINTS + 1)),
    ).rejects.toMatchObject({ code: "23514" });
    await ins("proposed", null, null, null);
    await ins("accepted", "2026-01-01T00:00:00Z", null, null);
    await ins("arrived", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", null);
    await ins("finished", null, null, null);
  });

  it("status_events.client_event_id: it needs an actor (23514); the pair (actor, id) is unique (23505); NULL ids repeat freely", async () => {
    const p = await place();
    const d = await driver();
    const ins = (actor: string | null, id: string | null) =>
      q(
        `insert into core.status_events (order_id, subject_type, subject_id, to_status, actor_id, client_event_id) values ($1, 'order', $1, 'x', $2, $3)`,
        [p.order, actor, id],
      );
    const id = randomUUID();
    await expect(ins(null, id)).rejects.toMatchObject({ code: "23514" });
    await ins(d.id, id);
    await expect(ins(d.id, id)).rejects.toMatchObject({ code: "23505" });
    await ins((await driver()).id, id); // another driver, the same id
    await ins(d.id, null);
    await ins(d.id, null);
    await ins(null, null);
  });
});

describe("GH-205 DA3: the values the database says are the domain's", () => {
  it("the skew in core.mission_arrived is MISSION_EVENT_MAX_SKEW_MS and the reason cap is MISSION_REFUSAL_REASON_MAX_CODE_POINTS", async () => {
    const def = (
      await one(
        "select pg_get_functiondef('core.mission_arrived(uuid,uuid,timestamptz,timestamptz)'::regprocedure) as d",
      )
    ).d as string;
    expect(def).toContain(`interval '${MISSION_EVENT_MAX_SKEW_MS / 60_000} minutes'`);
    const check = (
      await one(
        "select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'missions_refusal_reason'",
      )
    ).d as string;
    expect(check).toContain(`${MISSION_REFUSAL_REASON_MAX_CODE_POINTS})`);
    const refuse = (
      await one(
        "select pg_get_functiondef('core.refuse_mission(uuid,text,timestamptz)'::regprocedure) as d",
      )
    ).d as string;
    expect(refuse).toContain(`between 1 and ${MISSION_REFUSAL_REASON_MAX_CODE_POINTS}`);
  });
});

// ---- locks -----------------------------------------------------------------------------------------------------------------------------
async function waitsOnLock(pid: number) {
  for (let i = 0; i < 400; i += 1) {
    const r = await q("select wait_event_type from pg_stat_activity where pid = $1", [pid]);
    if (r.rows[0]?.wait_event_type === "Lock") return;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`backend ${pid} never waited on a lock`);
}
async function appConnection(who: Caller) {
  const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
  await c.connect();
  await c.query("begin");
  await c.query(
    "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true), set_config('app.role', $2, true)",
    [who.user, who.role],
  );
  const pid = (await c.query("select pg_backend_pid() as pid")).rows[0].pid as number;
  return { c, pid };
}
const settle = <T>(p: Promise<T>) =>
  p.then(
    (v) => ({ ok: true as const, v }),
    (e: { code?: string; hint?: string }) => ({
      ok: false as const,
      code: `${e.code}${e.hint && /^[A-Za-z_]+$/.test(e.hint) ? `/${e.hint}` : ""}`,
    }),
  );

describe("GH-205 DA3: the locks (order, then mission, then duty) and the race with a customer cancel", () => {
  it("a customer cancel that committed first: the pickup accept is 409 notOffered, nothing is written, the order is never `assigned`", async () => {
    const d = await driver();
    const p = await place();
    const m = await offer(d.id, { order: p.order });
    const cust = await appConnection({ user: p.owner, role: "individual" });
    await cust.c.query("select core.cancel_order($1, 'confirmed', 'none', null, $2)", [
      p.order,
      at(),
    ]);
    const pending = accept(d, m.id); // waits for the order lock held by the cancel
    await new Promise((res) => setTimeout(res, 300));
    await cust.c.query("commit");
    await cust.c.end();
    const r = await pending;
    expect([r.statusCode, r.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "notOffered" }],
    ]);
    expect(await orderStatus(p.order)).toBe("canceled");
    expect(await one("select status, end_reason from core.missions where id = $1", [m.id])).toEqual(
      {
        status: "finished",
        end_reason: "orderCanceled",
      },
    );
    expect((await events(p.order)).map((e) => e.to_status)).not.toContain("assigned");
  });

  it("an accept that committed first: the cancel that was waiting sees `assigned` and gives way (40001); the mission stays accepted", async () => {
    const d = await driver();
    const p = await place();
    const m = await offer(d.id, { order: p.order });
    const drv = await appConnection({ user: d.id, role: "driver" });
    await drv.c.query("select core.accept_mission($1, $2)", [m.id, at()]);
    const cust = await appConnection({ user: p.owner, role: "individual" });
    const cancel = settle(
      cust.c.query("select core.cancel_order($1, 'confirmed', 'none', null, $2)", [p.order, at()]),
    );
    await waitsOnLock(cust.pid);
    await drv.c.query("commit");
    expect(await cancel).toEqual({ ok: false, code: "40001" });
    await cust.c.query("rollback");
    await drv.c.end();
    await cust.c.end();
    expect(await orderStatus(p.order)).toBe("assigned");
    expect((await missionRow(m.id)).status).toBe("accepted");
  });

  it("accept and cancel started together, ten times: one wins, never both (never an order canceled with an accepted mission, or assigned after canceled)", async () => {
    for (let i = 0; i < 10; i += 1) {
      const d = await driver();
      const p = await place();
      const m = await offer(d.id, { order: p.order });
      const [a, c] = await Promise.all([
        settle(
          as({ user: d.id, role: "driver" }, "select core.accept_mission($1, $2)", [m.id, at()]),
        ),
        settle(
          as(
            { user: p.owner, role: "individual" },
            "select core.cancel_order($1, 'confirmed', 'none', null, $2)",
            [p.order, at()],
          ),
        ),
      ]);
      const order = await orderStatus(p.order);
      const mission = (await missionRow(m.id)).status as string;
      const trail = (await events(p.order)).map((e) => `${e.subject_type}:${e.to_status}`);
      // either the accept won (the cancel then found `assigned`: 40001) or the cancel won (the accept: 55000 notOffered)
      if (a.ok) {
        expect([i, c.ok ? "cancel ok" : (c as { code: string }).code]).toEqual([i, "40001"]);
        expect([order, mission]).toEqual(["assigned", "accepted"]);
        expect(trail).toEqual(["mission:accepted", "order:assigned"]);
      } else {
        expect([i, (a as { code: string }).code]).toEqual([i, "55000/notOffered"]);
        expect(c.ok).toBe(true);
        expect([order, mission]).toEqual(["canceled", "finished"]);
        expect(trail).not.toContain("order:assigned");
      }
    }
  });

  it("the lock order is order, then mission: with the mission held by someone, an accept and a cancel behind it end with no deadlock", async () => {
    const d = await driver();
    const p = await place();
    const m = await offer(d.id, { order: p.order });
    const holder = new pg.Client({ connectionString: testDb.url("postgres") });
    await holder.connect();
    await holder.query("begin");
    await holder.query("select 1 from core.missions where id = $1 for update", [m.id]);
    const drv = await appConnection({ user: d.id, role: "driver" });
    const acceptP = settle(drv.c.query("select core.accept_mission($1, $2)", [m.id, at()]));
    await waitsOnLock(drv.pid);
    const cust = await appConnection({ user: p.owner, role: "individual" });
    const cancelP = settle(
      cust.c.query("select core.cancel_order($1, 'confirmed', 'none', null, $2)", [p.order, at()]),
    );
    await waitsOnLock(cust.pid);
    await holder.query("rollback");
    await holder.end();
    const a = await acceptP;
    await drv.c.query(a.ok ? "commit" : "rollback");
    const c = await cancelP;
    await cust.c.query(c.ok ? "commit" : "rollback");
    await drv.c.end();
    await cust.c.end();
    expect(a.ok, JSON.stringify(a)).toBe(true);
    expect(c).toEqual({ ok: false, code: "40001" }); // the accept went first; never a 40P01
  });

  it("an off-duty call waits for an accept in progress and then finds the active mission (the duty row is taken FOR SHARE after the mission)", async () => {
    const d = await driver();
    const m = await offer(d.id);
    const drv = await appConnection({ user: d.id, role: "driver" });
    await drv.c.query("select core.accept_mission($1, $2)", [m.id, at()]);
    const off = await appConnection({ user: d.id, role: "driver" });
    const outcome = settle(off.c.query("select * from core.set_driver_duty(false, $1)", [at()]));
    await waitsOnLock(off.pid);
    await drv.c.query("commit");
    expect(await outcome).toEqual({ ok: false, code: "55000/activeMission" });
    await off.c.query("rollback");
    await drv.c.end();
    await off.c.end();
  });

  it("an off-duty change that committed first: the accept is 422 offDuty (it reads the duty row after the lock)", async () => {
    const d = await driver();
    const m = await offer(d.id);
    const off = await appConnection({ user: d.id, role: "driver" });
    await off.c.query("select * from core.set_driver_duty(false, $1)", [at()]);
    const drv = await appConnection({ user: d.id, role: "driver" });
    const outcome = settle(drv.c.query("select core.accept_mission($1, $2)", [m.id, at()]));
    await waitsOnLock(drv.pid);
    await off.c.query("commit");
    expect(await outcome).toEqual({ ok: false, code: "55000/offDuty" });
    await drv.c.query("rollback");
    await off.c.end();
    await drv.c.end();
    expect((await missionRow(m.id)).status).toBe("proposed");
  });

  it("two accepts of the same mission together: one writes, the other is the replay; the order is assigned once", async () => {
    const d = await driver();
    const m = await offer(d.id);
    const [x, y] = await Promise.all([accept(d, m.id), accept(d, m.id, "bearer")]);
    expect([x.statusCode, y.statusCode]).toEqual([200, 200]);
    expect((await events(m.order)).map((e) => e.to_status)).toEqual(["accepted", "assigned"]);
  });

  it("the same arrived event sent twice together: one writes, the other is the replay", async () => {
    const d = await driver();
    const m = await offer(d.id, { status: "accepted" });
    const body = { event_id: randomUUID(), occurred_at: iso() };
    const [x, y] = await Promise.all([arrive(d, m.id, body), arrive(d, m.id, body, "bearer")]);
    expect([x.statusCode, y.statusCode]).toEqual([200, 200]);
    expect((await events(m.order)).length).toBe(1);
  });
});

// ---- review round 1 of DA3 ---------------------------------------------------------------------------------------------------------
const ENDED = ["delivered", "partially_delivered", "returned", "lost", "canceled"] as const;

describe("GH-205 DA3 round 1 S1: the event route and the read after it find the caller's mission in any state", () => {
  it("arrived, then the customer cancels (the pickup is finished), then the phone retries the same event: 200 with the mission, nothing written", async () => {
    const d = await driver();
    const p = await place();
    const m = await offer(d.id, { order: p.order });
    await accept(d, m.id);
    tick(1000);
    const body = { event_id: randomUUID(), occurred_at: iso() };
    const first = await arrive(d, m.id, body);
    expect(first.statusCode).toBe(200);
    await as(
      { user: p.owner, role: "individual" },
      "select core.cancel_order($1, 'assigned', 'none', null, $2)",
      [p.order, at()],
    );
    expect((await missionRow(m.id)).status).toBe("finished");
    const before = await missionRow(m.id);
    const evBefore = await events(p.order);
    tick(5000);
    const again = await arrive(d, m.id, body);
    expect([again.statusCode, again.json().status, again.json().id]).toEqual([
      200,
      "finished",
      m.id,
    ]);
    expect(await missionRow(m.id)).toEqual(before);
    expect(await events(p.order)).toEqual(evBefore);
    // a NEW event id on the finished mission is an illegal move (409), not a 404
    const other = await arrive(d, m.id, { event_id: randomUUID(), occurred_at: iso() });
    expect([other.statusCode, other.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "illegalMove" }],
    ]);
  });
});

describe("GH-205 DA3 round 1 N5: the order of the answers of the arrived event", () => {
  it("a mission that can never arrive (proposed, refused, expired): illegalMove first, even when the event id was used on another mission; the id stays free", async () => {
    const d = await driver();
    const used = await offer(d.id, { status: "accepted" });
    const id = randomUUID();
    expect((await arrive(d, used.id, { event_id: id, occurred_at: iso() })).statusCode).toBe(200);
    for (const status of ["proposed", "refused", "expired"]) {
      const m = await offer(d.id, { status });
      const r = await arrive(d, m.id, { event_id: id, occurred_at: iso() });
      expect([status, r.statusCode, r.json().error.fields]).toEqual([
        status,
        409,
        [{ name: "status", reason: "illegalMove" }],
      ]);
    }
  });

  it("an accepted mission with an event id used on another mission: eventReused", async () => {
    const d = await driver();
    const used = await offer(d.id, { status: "accepted" });
    const next = await offer(d.id, { status: "accepted" });
    const id = randomUUID();
    await arrive(d, used.id, { event_id: id, occurred_at: iso() });
    const r = await arrive(d, next.id, { event_id: id, occurred_at: iso() });
    expect([r.statusCode, r.json().error.fields]).toEqual([
      409,
      [{ name: "event_id", reason: "eventReused" }],
    ]);
    expect((await missionRow(next.id)).status).toBe("accepted");
  });

  it("an arrived mission: the same id with another time is eventReused, a NEW id is illegalMove (the event is looked at before the state)", async () => {
    const d = await driver();
    const m = await offer(d.id, { status: "accepted" });
    const id = randomUUID();
    await arrive(d, m.id, { event_id: id, occurred_at: iso() });
    const reused = await arrive(d, m.id, {
      event_id: id,
      occurred_at: new Date(clock.now - 1000).toISOString(),
    });
    expect([reused.statusCode, reused.json().error.fields]).toEqual([
      409,
      [{ name: "event_id", reason: "eventReused" }],
    ]);
    const illegal = await arrive(d, m.id, { event_id: randomUUID(), occurred_at: iso() });
    expect([illegal.statusCode, illegal.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "illegalMove" }],
    ]);
  });

  it("the definer, called directly, gives the same order: proposed with a used id is illegalMove; arrived with another time is eventReused", async () => {
    const d = await driver();
    const used = await offer(d.id, { status: "accepted" });
    const proposed = await offer(d.id);
    const id = randomUUID();
    const caller = { user: d.id, role: "driver" };
    await as(caller, "select core.mission_arrived($1, $2, $3, $3)", [used.id, id, at()]);
    expect(
      await code(
        as(caller, "select core.mission_arrived($1, $2, $3, $3)", [proposed.id, id, at()]),
      ),
    ).toBe("55000/illegalMove");
    expect(
      await code(
        as(caller, "select core.mission_arrived($1, $2, $3, $4)", [
          used.id,
          id,
          new Date(clock.now - 5000).toISOString(),
          at(),
        ]),
      ),
    ).toBe("55000/eventReused");
  });
});

describe("GH-205 DA3 round 1 N2: the history keeps the phone's time clamped to the reception time", () => {
  it("a phone 4 minutes ahead: the event is stored at the reception time, arrived_at keeps the phone's time, the replay is 200, a later accept is not pushed into the future", async () => {
    const d = await driver();
    const p = await place();
    const pickup = await offer(d.id, { status: "accepted", order: p.order });
    const delivery = await offer(d.id, { kind: "delivery", order: p.order });
    const phone = new Date(clock.now + 4 * 60_000).toISOString();
    const body = { event_id: randomUUID(), occurred_at: phone };
    const r = await arrive(d, pickup.id, body);
    expect([r.statusCode, r.json().arrived_at]).toEqual([200, phone]);
    const ev = await one(
      "select occurred_at, received_at from core.status_events where subject_id = $1 and to_status = 'arrived'",
      [pickup.id],
    );
    expect([ev.occurred_at.toISOString(), ev.received_at.toISOString()]).toEqual([iso(), iso()]);
    tick(30_000);
    const again = await arrive(d, pickup.id, body); // same id and phone time, later: still the replay
    expect([again.statusCode, again.json().arrived_at]).toEqual([200, phone]);
    tick(1000);
    // the parcel is picked up meanwhile: the delivery has something ready to take (#437)
    await q("update core.parcels set status = 'taken' where order_id = $1", [p.order]);
    await q("update core.orders set status = 'picked_up' where id = $1", [p.order]);
    expect((await accept(d, delivery.id)).statusCode).toBe(200);
    const acc = await one(
      "select occurred_at from core.status_events where subject_id = $1 and to_status = 'accepted'",
      [delivery.id],
    );
    expect(acc.occurred_at.toISOString()).toBe(iso()); // not the phone's +4 minutes
  });
});

describe("GH-205 DA3 round 1 N1: the expiry edge, one rule everywhere", () => {
  it("at expires_at exactly the offer is listed and can be accepted; one millisecond after it is not listed and is 409 expired", async () => {
    const d = await driver();
    const atEdge = await offer(d.id, { expiresAt: new Date(clock.now) });
    const late = await offer(d.id, { expiresAt: new Date(clock.now) });
    expect((await list(d)).json().items.map((m: { id: string }) => m.id)).toEqual(
      expect.arrayContaining([atEdge.id, late.id]),
    );
    expect((await accept(d, atEdge.id)).statusCode).toBe(200);
    expect((await refuse(d, late.id, "indisponible")).statusCode).toBe(200); // refuse agrees at the edge
    const after = await offer(d.id, { expiresAt: new Date(clock.now) });
    tick(1);
    expect((await list(d)).json().items.map((m: { id: string }) => m.id)).not.toContain(after.id);
    const r = await accept(d, after.id);
    expect([r.statusCode, r.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "expired" }],
    ]);
  });

  it("N5: expired is answered before offDuty (a delay that has passed, for a driver who is off duty)", async () => {
    const off = await driver(false);
    const m = await offer(off.id, { expiresAt: new Date(clock.now - 1000) });
    const r = await accept(off, m.id);
    expect([r.statusCode, r.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "expired" }],
    ]);
  });
});

describe("GH-205 DA3 round 1 S4: a delivery mission on an order that has ended is not on offer", () => {
  it.each(ENDED)(
    "order %s: the delivery accept is 409 notOffered, nothing written; the offer is not listed",
    async (state) => {
      const d = await driver();
      const p = await place({ status: state });
      const m = await offer(d.id, { kind: "delivery", order: p.order });
      const before = await missionRow(m.id);
      const evBefore = await events(p.order);
      expect((await list(d)).json().items.map((x: { id: string }) => x.id)).not.toContain(m.id);
      const r = await accept(d, m.id);
      expect([r.statusCode, r.json().error.fields]).toEqual([
        409,
        [{ name: "status", reason: "notOffered" }],
      ]);
      expect(await missionRow(m.id)).toEqual(before);
      expect(await events(p.order)).toEqual(evBefore);
      expect(await orderStatus(p.order)).toBe(state);
    },
  );

  it("a delivery mission on an order still on its way is listed and accepted (the control)", async () => {
    const d = await driver();
    const p = await place({ status: "in_transit", parcels: [{ status: "taken" }] });
    const m = await offer(d.id, { kind: "delivery", order: p.order });
    expect((await list(d)).json().items.map((x: { id: string }) => x.id)).toContain(m.id);
    expect((await accept(d, m.id)).statusCode).toBe(200);
  });
});

describe("GH-205 DA3 round 1 N3: a mission whose delivery zone is unknown is not read and not accepted", () => {
  it("an order with no quote and a recipient with no address: not listed, accept is 409 notOffered with nothing written; the event route is 404", async () => {
    const d = await driver();
    const p = await place({ noArrival: true });
    const m = await offer(d.id, { order: p.order });
    expect((await list(d)).json().items.map((x: { id: string }) => x.id)).not.toContain(m.id);
    const before = await missionRow(m.id);
    const r = await accept(d, m.id);
    expect([r.statusCode, r.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "notOffered" }],
    ]);
    expect(await missionRow(m.id)).toEqual(before);
    expect(await orderStatus(p.order)).toBe("confirmed");
    expect(await events(p.order)).toEqual([]);
    expect((await arrive(d, m.id, {})).statusCode).toBe(404);
  });
});

describe("GH-205 DA3 round 1 S2 (RV-20): the three writers lock the driver's account row FOR SHARE first", () => {
  const closeHeld = async (id: string) => {
    const h = new pg.Client({ connectionString: testDb.url("postgres") });
    await h.connect();
    await h.query("begin");
    await h.query(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [id],
    );
    return h;
  };
  const cases: [string, (d: Driver) => Promise<{ sql: string; args: unknown[]; m: string }>][] = [
    [
      "accept_mission",
      async (d) => {
        const m = await offer(d.id);
        return { sql: "select core.accept_mission($1, $2)", args: [m.id, at()], m: m.id };
      },
    ],
    [
      "refuse_mission",
      async (d) => {
        const m = await offer(d.id);
        return {
          sql: "select core.refuse_mission($1, 'indisponible', $2)",
          args: [m.id, at()],
          m: m.id,
        };
      },
    ],
    [
      "mission_arrived",
      async (d) => {
        const m = await offer(d.id, { status: "accepted" });
        return {
          sql: "select core.mission_arrived($1, $2, $3, $3)",
          args: [m.id, randomUUID(), at()],
          m: m.id,
        };
      },
    ],
  ];
  it.each(cases)(
    "%s: a close held open, then the call: it waits, then refuses (42501) and writes nothing",
    async (_name, make) => {
      const d = await driver();
      const c = await make(d);
      const before = await missionRow(c.m);
      const h = await closeHeld(d.id);
      const drv = await appConnection({ user: d.id, role: "driver" });
      try {
        const outcome = settle(drv.c.query(c.sql, c.args));
        await waitsOnLock(drv.pid);
        await h.query("commit");
        expect(await outcome).toEqual({ ok: false, code: "42501" });
      } finally {
        await drv.c.query("rollback").catch(() => undefined);
        await drv.c.end();
        await h.end();
      }
      expect(await missionRow(c.m)).toEqual(before);
    },
  );

  it("the account lock lets nothing through: the writer role cannot change an account (WITH CHECK false), and only its own row is lockable", async () => {
    const d = await driver();
    const other = await driver();
    const c = new pg.Client({ connectionString: testDb.url("postgres") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query("set local role fastgo_driver_writer");
      await c.query("select set_config('app.user_id', $1, true)", [d.id]);
      await expect(
        c.query("update core.accounts set updated_at = now() where id = $1", [d.id]),
      ).rejects.toMatchObject({
        code: "42501",
      });
      await c.query("rollback");
      await c.query("begin");
      await c.query("set local role fastgo_driver_writer");
      await c.query("select set_config('app.user_id', $1, true)", [d.id]);
      // another driver's row: the update policy hides it, so the lock finds no row
      expect(
        (await c.query("select id from core.accounts where id = $1 for share", [other.id]))
          .rowCount,
      ).toBe(0);
      await c.query("rollback");
    } finally {
      await c.end();
    }
  });
});
