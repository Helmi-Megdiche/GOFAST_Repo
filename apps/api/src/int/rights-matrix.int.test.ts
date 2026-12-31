import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { PhoneChecks } from "../auth/phone-check.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { bankOptions } from "../bank/wiring.ts";
import { campaignsOptions } from "../campaigns/wiring.ts";
import { cashOptions } from "../cash/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { dashboardOptions } from "../dashboard/wiring.ts";
import { approveContract } from "./approve-contract.ts";
import { asApp, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { refundsOptions } from "../refunds/wiring.ts";
import { accountingOptions } from "../accounting/wiring.ts";
import { reportsOptions } from "../reports/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { customersOptions } from "../customers/wiring.ts";
import { AltchaCaptcha, type CaptchaChallenge, RedisUsedAnswers } from "../contact/captcha.ts";
import { multipartForm } from "../contact/multipart-form.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { FakeScanner } from "../files/scan.ts";
import { contactOptions } from "../contact/wiring.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { documentsOptions } from "../documents/wiring.ts";
import { readyDriver } from "./driver-ready.ts";
import { codMerchant, codParcel } from "./cod-seed.ts";
import { enrol } from "../driver/enrol-cli.ts";
import type { FileStore } from "../files/file-store.ts";
import { driverApplicationsOptions } from "../driver-applications/wiring.ts";
import { driverOptions } from "../driver/wiring.ts";
import { meOptions } from "../me/wiring.ts";
import { pushOptions } from "../push/wiring.ts";
import { FakeCallBridge } from "../orders/call-bridge.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { alertsOptions } from "../alerts/wiring.ts";
import { auditOptions } from "../audit/wiring.ts";
import { addressSearchOptions } from "../address-search/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { usersOptions } from "../users/wiring.ts";
import { zonesOptions } from "../zones/wiring.ts";
import { vehiclesOptions } from "../vehicles/wiring.ts";
import { fleetOptions } from "../fleet/wiring.ts";
import { staffFilesOptions } from "../staff-files/wiring.ts";
import {
  KNOWN_FINDINGS,
  NO_SESSION_ROLES,
  ROWS,
  SIGNED_IN_ROLES,
  cahierRoles,
  mappedOperations,
} from "./rights-matrix.ts";
import {
  seedMerchants,
  stagingEnrol,
  startPgBouncer,
  startRedis,
  startTestDb,
  type TestDb,
} from "./harness.ts";

// GH-54 T29: every mapped route of the cahier's matrix (rights-matrix.ts) is called as each of the 11 signed-in roles and with no session,
// against the real API, PostgreSQL behind PgBouncer, and Redis. The letters are the cahier's, not the contract's: a role the cahier allows
// gets the success code, any other signed-in role 403 ACCESS_DENIED with nothing written, no session 401. A write call gets a fresh fixture;
// the reads share theirs. The EX rows add the owner rule: another owner's resource is a 404 identical to an unknown id.
// "A" (acts in their own work) is tested as the role only; the scope rule is the route's own PR (supervisor answer 2). DR06 has its scope here
// too: "DR06 T29: logistics and an order that waits for an agent".

/** Today, `YYYY-MM-DD`, Africa/Tunis, by `clock`: the driver routes read it, and it is on the next day from 23:00. */
const tunisDay = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(new Date(clock.now));

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";
const WEB = "https://app.gofast.example";
const HMAC = "h".repeat(40);

let testDb: TestDb;
let stopBouncer: () => Promise<void>;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let migrator: pg.Client;
let captcha: AltchaCaptcha;
let app: NestFastifyApplication;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
const passwords = new Passwords();
// The driver routes read this clock, ahead of the database's now(), so removed_at is never before enrolled_at (as driver-signin.int.test.ts).
const clock = { now: Date.now() + 3_600_000 };
/** R801: today in Tunis (UTC+1, no summer time) by the REAL clock, which the claim routes of this file run on; `clock` can be a day ahead (RV-08). */
const tunisToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };

beforeAll(async () => {
  testDb = await startTestDb();
  const bouncer = await startPgBouncer(testDb);
  stopBouncer = bouncer.stop;
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  // The app goes through PgBouncer in transaction mode, as in production; seeding and the enrolment command use their own logins.
  db = new Db(bouncer.url, 4);
  migrator = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
  await migrator.connect();
  await stagingEnrol(testDb.superClient);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [ZONES.alpha, ZONES.bravo],
  );
  // Two merchants with a company and an address each: the fixtures of the dispatch rows (orders on the road) hang on company A.
  ids = await seedMerchants(testDb);
  const deps = { db, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6), passwords };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  // The contact form is called with no attachment, so the store is never touched: one that fails loudly if it ever is.
  const noFiles: FileStore = {
    newKey: () => {
      throw new Error("the matrix sends no attachment");
    },
    put: () => Promise.reject(new Error("the matrix sends no attachment")),
    delete: () => Promise.reject(new Error("the matrix sends no attachment")),
  };
  captcha = new AltchaCaptcha({
    hmacKey: HMAC,
    ttlMs: 600_000,
    maxNumber: 2_000, // a small search space, so the test solves it at once
    used: new RedisUsedAnswers(redis),
  });
  const merged = mergeOptions(
    auth,
    pricingOptions({ ...deps, limitPerMinute: 10_000 }),
    addressSearchOptions(deps),
    // the guest wiring of main.ts (#181): without it createOrder answers 401 (orders.controller.ts:68)
    ordersOptions({
      ...deps,
      webUrl: WEB,
      guest: auth.csrf,
      proofs: { files: proofFiles },
      calls: { bridge: new FakeCallBridge() }, // SUI-08: on, so an allowed actor's call is a 201
    }),
    meOptions(deps),
    pushOptions(deps),
    driverOptions({
      ...deps,
      now: () => new Date(clock.now),
      photos: { files: proofFiles, scanner: new FakeScanner() },
    }),
    cashOptions({ db }),
    dashboardOptions({ db }),
    claimsOptions({ db, redis, attachments: { files: proofFiles, scanner: new FakeScanner() } }),
    invoicesOptions({ db }),
    paymentsOptions({ db, proofs: { files: proofFiles, scanner: new FakeScanner() } }),
    bankOptions({ db }),
    refundsOptions({ db }),
    accountingOptions({ db }),
    reportsOptions({ db }),
    merchantsOptions({
      db,
      redis,
      imports: { redis, authSecret: SECRET },
      webhookSecretKey: Buffer.alloc(32, 9),
    }),
    customersOptions({ db, redis, authSecret: SECRET }),
    campaignsOptions({ db, redis, authSecret: SECRET, emailDailyLimit: 300 }),
    auditOptions({ db }),
    alertsOptions({ db }),
    zonesOptions({ db }),
    vehiclesOptions({ db }),
    fleetOptions({ db }),
    staffFilesOptions({ db }),
    dispatchOptions({ authSecret: "s".repeat(40), db }),
    contactOptions({ ...deps, altchaHmacKey: HMAC, files: noFiles, captcha }),
    driverApplicationsOptions({
      ...deps,
      altchaHmacKey: HMAC,
      files: proofFiles,
      scanner: new FakeScanner(),
      captcha,
    }),
    documentsOptions({ db, files: proofFiles, scanner: new FakeScanner() }),
    usersOptions(deps),
  );
  app = await createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers },
  );
  await seedShared();
}, 300_000);

afterAll(async () => {
  await app?.close();
  await migrator?.end().catch(() => undefined);
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await stopBouncer?.();
  await stopRedis?.();
  await testDb?.stop();
});

type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
let ipSeq = 0;
/** Each call comes from its own address: the per-IP limits (guest quotes, sign-in) are not what this file tests. */
const freshIp = () =>
  `10.${Math.floor(++ipSeq / 60000)}.${Math.floor(ipSeq / 250) % 250}.${ipSeq % 250}`;
const call = (
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  opts: { body?: unknown; cookie?: string; key?: string; headers?: Record<string, string> } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: freshIp(),
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.cookie ? { cookie: `session=${opts.cookie}`, origin: ORIGIN } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
      ...opts.headers,
    },
  }) as unknown as Promise<Res>;
const cookieOf = (res: Res): string => {
  const m = [res.headers["set-cookie"]]
    .flat()
    .join(";")
    .match(/session=([^;]+)/);
  if (!m?.[1]) throw new Error("no session cookie");
  return m[1];
};

// ---- the people ---------------------------------------------------------------------------------------------------------------------

/** Counted, not drawn: accounts and vehicles are unique by phone and by plate, and two equal draws would be a red with no fault. */
let given = 0;
const freshPhone = () => `+2169${String(1_000_000 + ++given)}`;
const freshPlate = () => `100 TU ${String(1000 + ++given)}`;

type Actor = { role: string; id: string; cookie: string; phone?: string; company?: string };
let seq = 0;
const validFromOf = async (id: string) =>
  (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;

/** A signed-in account of any role but driver, seeded as superuser (fake name, Tunisian-format fake phone). */
/** A staff account with an e-mail and no password: the state of a person who has been invited (ADM5). */
async function invitedStaff(): Promise<string> {
  seq += 1;
  return (
    await q(
      "insert into core.accounts (kind, role, full_name, email) values ('staff', 'agent', 'Invite Matrice', $1) returning id",
      [`invite${seq}@fastgo.example`],
    )
  ).rows[0].id as string;
}
async function account(role: string, company?: string, companyRole = "admin"): Promise<Actor> {
  seq += 1;
  const phone = `+2162054${String(1000 + seq)}`;
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at)
       values ($1, $2, 'Compte Test', $3, now()) returning id`,
      [kind, role, phone],
    )
  ).rows[0].id as string;
  let companyId = company;
  if (role === "merchant") {
    companyId ??= (
      await q(`insert into core.companies (legal_name) values ('Boutique Test') returning id`)
    ).rows[0].id as string;
    await q(`insert into core.company_members (company_id, account_id, role) values ($1, $2, $3)`, [
      companyId,
      id,
      companyRole,
    ]);
  }
  const fixed = kind === "staff";
  const cookie = await new SessionStore(redis).create(id, fixed, await validFromOf(id));
  return { role, id, cookie, phone, company: companyId };
}

/** A driver and their enrolled phone, made by the staging command's own code. */
async function driverPhone() {
  seq += 1;
  const done = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    { name: "Mohamed Ben Ali", phone: `+2165${String(3000000 + seq)}`, label: "Samsung A14" },
    PIN,
  );
  const device = (
    await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
      done.driverId,
    ])
  ).rows[0].id as string;
  return { ...done, device };
}
async function driverActor(): Promise<Actor & { device: string }> {
  const d = await driverPhone();
  const res = await call("POST", "/v1/driver/sessions", {
    body: { device_id: d.deviceId, pin: PIN },
    headers: { origin: ORIGIN },
  });
  expect(res.statusCode).toBe(201);
  return { role: "driver", id: d.driverId, cookie: cookieOf(res), device: d.device };
}

// ---- the orders ---------------------------------------------------------------------------------------------------------------------

const quoteBody = (over: Record<string, unknown> = {}) => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: 1000 }, { weight_g: 3500 }],
  departure: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
  arrival: { text: "34 Avenue du Test", pin: { x: 10.15, y: 36.05 } },
  ...over,
});
/** A driver with nothing open and no phone enrolled, and what a refused call must leave as it is. */
async function loneDriver() {
  const id = (
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', 'Livreur Test', $1) returning id",
      [freshPhone()],
    )
  ).rows[0].id as string;
  return {
    id,
    state: async () =>
      JSON.stringify(
        (await q("select status, full_name from core.accounts where id = $1", [id])).rows,
      ),
  };
}

const newQuote = async (over: Record<string, unknown> = {}) => {
  const res = await call("POST", "/v1/quotes", { body: quoteBody(over) });
  expect(res.statusCode).toBe(201);
  return res.json();
};
const hoursAhead = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const orderBody = (quote: any, phone: string, over: Record<string, unknown> = {}) => ({
  quote_id: quote.id,
  accepted_total_millimes: quote.total_millimes,
  sender: {
    name: "Expéditeur Test",
    phone,
    address: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
    slot: { start_at: hoursAhead(24), end_at: hoursAhead(26) },
  },
  recipient: {
    name: "Destinataire Test",
    phone: "+21620999001",
    address: { text: "34 Avenue du Test", pin: { x: 10.15, y: 36.05 } },
    instructions: "Sonner deux fois",
    sms_locale: "fr",
    save: false,
  },
  parcel: {
    type: "small",
    parcels: [{ weight_g: 1000 }, { weight_g: 3500 }],
    content: "Documents",
    fragile: false,
    packaging: false,
  },
  service: { code: "standard" },
  payment_mode: "cashPickup",
  terms_accepted: true,
  ...over,
});
/** An order placed through the API by `owner`. `pending`: an address with no pin, so the order waits to be confirmed (R209). */
async function newOrder(owner: Actor, pending = false) {
  const quote = await newQuote(
    pending ? { departure: { text: "Rue sans repère", zone_id: ZONES.alpha } } : {},
  );
  const body = orderBody(
    quote,
    owner.phone!,
    pending
      ? {
          sender: {
            ...orderBody(quote, owner.phone!).sender,
            address: { text: "Rue sans repère", zone_id: ZONES.alpha },
          },
        }
      : {},
  );
  // #733: the matrix places far more orders for one account than a day allows
  const counted = await redis.keys("rl:orders-day:*");
  if (counted.length > 0) await redis.del(...counted);
  const res = await call("POST", "/v1/orders", { body, cookie: owner.cookie, key: randomUUID() });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; status: string; tracking_number: string };
}
/** INV1: a delivered order of `owner`; the trigger of 0063 makes its invoice in the same commit. */
async function newInvoice(owner: Actor): Promise<string> {
  const order = await newOrder(owner);
  await q("update core.orders set status = 'delivered' where id = $1", [order.id]);
  return (await q("select id from gestion.invoices where source_order_id = $1", [order.id])).rows[0]
    .id as string;
}
const orderRows = async () => Number((await q("select count(*) as n from core.orders")).rows[0].n);
const orderState = async (id: string) =>
  JSON.stringify([
    (await q("select status, canceled_at from core.orders where id = $1", [id])).rows,
    (await q("select count(*) as n from core.status_events where order_id = $1", [id])).rows,
  ]);

// ---- fixtures of the claims, dispatch, driver and contact rows ---------------------------------------------------------------------------

/** A claim of `owner` on a fresh order of theirs (any state of the order will do, GH-24). Its reference is `T-0001`-shaped. */
async function newTicket(owner: Actor): Promise<string> {
  const order = await newOrder(owner);
  // GH-239: the cells open more claims than one account may in an hour; the cap is tested in claims.int.test.ts.
  await redis.del(`rl:claim-create:${owner.id}`);
  const res = await call("POST", "/v1/tickets", {
    body: {
      order_code: order.tracking_number,
      category: "damage",
      found_on: tunisToday(),
      message: "Le colis est arrivé abîmé.",
    },
    cookie: owner.cookie,
    key: randomUUID(),
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  return res.json().ref as string;
}
const ticketState = async (ref: string) =>
  JSON.stringify([
    (await q("select status, closed_at from core.tickets where ref = $1", [ref])).rows,
    (
      await q(
        "select count(*) as n from core.ticket_messages m join core.tickets t on t.id = m.ticket_id where t.ref = $1",
        [ref],
      )
    ).rows,
  ]);

let roadSeq = 0;
/** An order of company A on the road with two parcels `in_transit` (the fixture of `dispatch.int.test.ts`). */
async function onTheRoad(): Promise<{ order: string; parcels: string[] }> {
  roadSeq += 1;
  const order = randomUUID();
  const recipient = randomUUID();
  await q(
    `insert into core.recipients (id, owner_company_id, name, phone_e164) values ($1, $2, 'D', '+21620000099')`,
    [recipient, ids.companyA],
  );
  await q(
    `insert into core.orders (id, tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status)
     values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 5000, $5, $6, 'in_transit')`,
    [
      order,
      `FG-R${String(roadSeq).padStart(3, "0")}-0000`,
      ids.companyA,
      ids.userA,
      ids.addressA,
      recipient,
    ],
  );
  await q(
    `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, 'in_transit'), ($1, 'small', 900, 'codeOrPhotoWithPosition', 2, 'in_transit')`,
    [order],
  );
  const parcels = (
    await q("select id from core.parcels where order_id = $1 order by position", [order])
  ).rows.map((r) => r.id as string);
  return { order, parcels };
}
/** Everything a dispatch move can change on one order: its status, its parcels, its events, its declarations, its audit rows, its missions. */
const roadState = async (order: string) =>
  JSON.stringify(
    (
      await q(
        `select (select status from core.orders where id = $1) as order_status,
                (select string_agg(status || ':' || attempts, ',' order by position) from core.parcels where order_id = $1) as parcels,
                (select count(*) from core.status_events where order_id = $1) as events,
                (select count(*) from core.loss_declarations where order_id = $1) as declarations,
                (select count(*) from gestion.audit_events where details->>'order_id' = $1::text) as audits,
                (select string_agg(status || ':' || coalesce(end_reason, ''), ',') from core.missions where order_id = $1) as missions,
                (select pickup_slot_start from core.orders where id = $1) as slot`,
        [order],
      )
    ).rows,
  );
/** A confirmed order waiting for a driver. */
async function confirmedOrder(): Promise<string> {
  const { order } = await onTheRoad();
  await q(
    "update core.orders set status = 'confirmed', departure_zone_id = (select id from core.zones where active order by name limit 1) where id = $1",
    [order],
  );
  await q("update core.parcels set status = 'to_collect' where order_id = $1", [order]);
  return order;
}
/** A round of one waiting pickup, written by operations. */
async function aRound() {
  const order = await confirmedOrder();
  // Now, not later: a round is given to a driver on its own day only, and one hour ahead is tomorrow from 23:00.
  const startAt = hoursAhead(0);
  const stops = [{ order_id: order, leg: "pickup" }];
  const res = await call("POST", "/v1/rounds", {
    body: { name: "Lac", start_at: startAt, stops },
    cookie: actors.operations!.cookie,
    key: randomUUID(),
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  return { id: res.json().id as string, order, startAt, stops };
}
/** What a write of a round can change: the rounds of this order, their stops and its missions. */
async function roundState(order: string) {
  const rounds = await q(
    `select r.name, r.driver_id, r.revision, r.canceled_at, s.position, s.mission_id
       from core.round_stops s join core.rounds r on r.id = s.round_id where s.order_id = $1 order by r.id, s.position`,
    [order],
  );
  const missions = await q("select status from core.missions where order_id = $1", [order]);
  return JSON.stringify([rounds.rows, missions.rows]);
}
/** What a pause or a resume can change. */
async function pauseState() {
  const r = await q("select id, resumed_at from core.auto_dispatch_pauses order by id");
  return JSON.stringify(r.rows);
}
/** A recurring round of one new merchant, as a body and as a row written by operations. */
async function recurringBody() {
  const company = (
    await q("insert into core.companies (legal_name) values ('Société Test') returning id")
  ).rows[0].id as string;
  const name = `Tournée ${randomUUID()}`;
  return { name, body: { name, weekdays: [1], start_time: "09:00", company_ids: [company] } };
}
async function aRecurringRound() {
  const made = await recurringBody();
  const res = await call("POST", "/v1/recurring-rounds", {
    body: made.body,
    cookie: actors.operations!.cookie,
    key: randomUUID(),
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  return { ...made, id: res.json().id as string };
}
const recurringState = async (name: string) =>
  JSON.stringify(
    (
      await q(
        "select start_time, revision, stopped_at from core.recurring_rounds where name = $1",
        [name],
      )
    ).rows,
  );
// CMD-11: the recurring orders are the owner's; a refused role is tried on the individual's.
const recurringOwner = (actor: Actor) =>
  actor.role === "merchant" ? actors.merchant! : actors.individual!;
const recurringOrderState = async () =>
  JSON.stringify(
    (
      await q(
        `select id, stopped_at, next_day, (select count(*) from core.recurring_order_days d where d.recurring_order_id = r.id) as days,
                (select count(*) from core.recurring_order_days d where d.recurring_order_id = r.id and d.state = 'ordered') as ordered
           from core.recurring_orders r order by id`,
      )
    ).rows,
  );
/** A quote for the parcels and addresses of `newOrder`, as its owner, at this pickup start. */
async function dayQuote(owner: Actor, startAt: string) {
  const res = await call("POST", "/v1/quotes", {
    body: quoteBody({ pickup_start_at: startAt }),
    cookie: owner.cookie,
  });
  expect(res.statusCode).toBe(201);
  return res.json();
}
/** The body that repeats a new finished order of `owner` every day; the live ones before it are stopped (20 at most). */
async function recurringOrderBody(owner: Actor) {
  await q("update core.recurring_orders set stopped_at = now() where stopped_at is null");
  const order = await newOrder(owner);
  await q("update core.orders set status = 'delivered' where id = $1", [order.id]);
  // 10:00 in Tunis (UTC+1) of tomorrow, or of the day after when that is past
  const start = new Date();
  start.setUTCHours(9, 0, 0, 0);
  if (start.getTime() <= Date.now()) start.setUTCDate(start.getUTCDate() + 1);
  const quote = await dayQuote(owner, start.toISOString());
  return {
    source_order_id: order.id,
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    pickup_start: "10:00",
    pickup_end: "12:00",
    payment_mode: "cashPickup",
    quote_id: quote.id as string,
    accepted_total_millimes: quote.total_millimes as number,
    terms_accepted: true,
  };
}
async function aRecurringOrder(owner: Actor) {
  const body = await recurringOrderBody(owner);
  const res = await call("POST", "/v1/recurring-orders", {
    body,
    cookie: owner.cookie,
    key: randomUUID(),
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  return res.json() as { id: string; next_day: { day: string; start_at: string } };
}
const FROM_ROAD = { from: "in_transit" };
const FAILED = { from: "delivery_failed" };

/** An order with a pickup mission of `driverId` (the fixture of `driver-missions.int.test.ts`, fake names and phones). */
async function offerMission(driverId: string, status: "proposed" | "accepted"): Promise<string> {
  roadSeq += 1;
  const zones = (await q("select id from core.zones order by name")).rows as { id: string }[];
  const owner = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id`,
    )
  ).rows[0].id as string;
  const pickup = (
    await q(
      `insert into core.addresses (owner_account_id, line, landmark, zone_id, location)
       values ($1, 'Rue du Départ 1', 'Près du café', $2, ST_SetSRID(ST_MakePoint(10.18, 36.8), 4326)::geography) returning id`,
      [owner, zones[0]!.id],
    )
  ).rows[0].id as string;
  const dest = (
    await q(
      `insert into core.addresses (owner_account_id, line, landmark, zone_id) values ($1, 'Avenue de l''Arrivée 9', '', $2) returning id`,
      [owner, zones[1]!.id],
    )
  ).rows[0].id as string;
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Leila Destinataire', $2, $3) returning id`,
      [owner, `+2162099${String(1000 + roadSeq)}`, dest],
    )
  ).rows[0].id as string;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id, sender_name, sender_phone, pickup_slot_start, pickup_slot_end)
       values ($1, $2, $2, 'standard', 'cashPickup', 'sender', 10000, $3, $4, 'Sami Expéditeur', '+21620555000', '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
      [`FG-R${String(roadSeq).padStart(3, "0")}-0001`, owner, pickup, recipient],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes, status) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, 0, 'to_collect')`,
    [order],
  );
  await q("update core.orders set status = 'confirmed' where id = $1", [order]);
  return (
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at)
       values ($1, $2, 'pickup', $3, now(), case when $3::text = 'accepted' then date_trunc('milliseconds', now() - interval '1 hour') end) returning id`,
      [order, driverId, status],
    )
  ).rows[0].id as string;
}
/** A driver on duty with a mission (R4: accepting needs the duty), made fresh for each call. */
async function driverWithMission(status: "proposed" | "accepted") {
  const d = await driverActor();
  await q(`insert into core.driver_duty (driver_id, on_duty, since) values ($1, true, now())`, [
    d.id,
  ]);
  return { d, mission: await offerMission(d.id, status) };
}
/** An arrived delivery mission with its one parcel in transit at the level that needs an agent (LIV-07). */
async function agentParcel() {
  const { d, mission } = await driverWithMission("accepted");
  const { order_id: order, driver_id: driver } = (
    await q("select order_id, driver_id from core.missions where id = $1", [mission])
  ).rows[0];
  await q(
    `update core.missions set kind = 'delivery', status = 'arrived', arrived_at = accepted_at + interval '1 minute' where id = $1`,
    [mission],
  );
  await q("update core.orders set status = 'in_transit' where id = $1", [order]);
  await q(
    "update core.parcels set status = 'in_transit', proof_level = 'codeOrAgentPhoneWithSignatureAndPhoto' where order_id = $1",
    [order],
  );
  const parcel = (await q("select id from core.parcels where order_id = $1", [order])).rows[0]
    .id as string;
  return {
    d,
    mission,
    driver: driver as string,
    parcel,
    snapshot: async () =>
      JSON.stringify(
        (await q("select * from core.agent_validations where parcel_id = $1", [parcel])).rows,
      ),
  };
}
/** ESP-07: a new order of `owner` with an accepted delivery mission of a new driver, and one message of `from` in its chat. */
async function openChat(owner: Actor, from: "customer" | "driver") {
  const order = await newOrder(owner);
  const d = await driverActor();
  const mission = (
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at)
       values ($1, $2, 'delivery', 'accepted', now(), now()) returning id`,
      [order.id, d.id],
    )
  ).rows[0].id as string;
  const message = (
    await q(
      `insert into core.delivery_messages (order_id, mission_id, sender, author_id, body, sent_at)
       values ($1, $2, $3, $4, 'Message', $5) returning id`,
      [
        order.id,
        mission,
        from,
        from === "driver" ? d.id : owner.id,
        new Date(clock.now).toISOString(),
      ],
    )
  ).rows[0].id as string;
  return { d, order: order.id, mission, message };
}
const chatState = async (order: string) =>
  JSON.stringify(
    (
      await q("select id, read_at from core.delivery_messages where order_id = $1 order by seq", [
        order,
      ])
    ).rows,
  );
const callState = async (order: string) =>
  JSON.stringify(
    (await q("select id, state from core.masked_calls where order_id = $1 order by id", [order]))
      .rows,
  );
const missionState = async (id: string) =>
  JSON.stringify(
    (
      await q(
        "select status, accepted_at, arrived_at, refusal_reason from core.missions where id = $1",
        [id],
      )
    ).rows,
  );

/** What the widget does: find the number, send it back (the real ALTCHA check, a small search space). */
async function solvedCaptcha(): Promise<string> {
  const res = await call("GET", "/v1/captcha-challenges");
  expect(res.statusCode).toBe(200);
  const c = res.json() as CaptchaChallenge;
  for (let n = 0; n <= c.maxnumber; n += 1)
    if (
      createHash("sha256")
        .update(c.salt + n)
        .digest("hex") === c.challenge
    )
      return Buffer.from(
        JSON.stringify({
          algorithm: c.algorithm,
          challenge: c.challenge,
          number: n,
          salt: c.salt,
          signature: c.signature,
        }),
      ).toString("base64");
  throw new Error("unsolvable challenge");
}

/** SUI-02 (#38): a live recipient link of the shared individual order; the database keeps only the hash of the token. */
async function recipientToken(): Promise<string> {
  const token = randomBytes(16).toString("base64url");
  await q(
    "insert into core.recipient_links (order_id, token_hash, expires_at) values ($1, $2, now() + interval '1 hour')",
    [shared.individualOrder.id, createHash("sha256").update(token).digest("hex")],
  );
  return token;
}

// ---- the fixtures of the cash rows (DR27 to DR29, EX17) --------------------------------------------------------------------------------

let customer: Awaited<ReturnType<typeof individual>>;
/** A finished pickup mission of `driverId` with its freight of 5000 recorded in a session, through the definer (as `cash.int.test.ts`). */
async function collected(driverId: string): Promise<{ session: string; mission: string }> {
  customer ??= await individual(testDb);
  const order = await seedOrder(testDb, ids, customer, { total: 5000 });
  // `cash-seed.ts` writes no pickup window, and the order list the matrix also reads cannot answer for such an order.
  await q(
    "update core.orders set pickup_slot_start = '2026-12-01T08:00:00Z', pickup_slot_end = '2026-12-01T10:00:00Z' where id = $1",
    [order.id],
  );
  const mission = await seedMission(testDb, order.id, driverId);
  const rows = await asApp(
    testDb,
    { user: driverId, role: "driver" },
    "select gestion.record_cash_collection($1::uuid, $2::timestamptz, null) as r",
    [mission, new Date(Date.now() - 3_600_000).toISOString()],
  );
  return { session: rows[0]!.r.session_id as string, mission };
}
/** The session of a fresh cash collection, moved by the definers to `state` (a gap of 500 for `gapPending`). */
async function cashSession(
  driverId: string,
  state: "open" | "declared" | "counted" | "gapPending",
) {
  const { session, mission } = await collected(driverId);
  const at = new Date(Date.now() - 1_800_000).toISOString();
  const driver = { user: driverId, role: "driver" };
  const cashier = { user: actors.cashier!.id, role: "cashier" };
  if (state !== "open")
    await asApp(
      testDb,
      driver,
      "select gestion.declare_cash_handover($1::uuid, 'open', 5000, $2::timestamptz)",
      [session, at],
    );
  if (state === "counted" || state === "gapPending")
    await asApp(
      testDb,
      cashier,
      "select gestion.count_cash_session($1::uuid, 'declared', $2::bigint, $3, $4::timestamptz)",
      [session, 4500, "pièce manquante", at],
    );
  if (state === "gapPending")
    await asApp(
      testDb,
      driver,
      "select gestion.confirm_cash_count($1::uuid, 'counted', false, 'je conteste', $2::timestamptz)",
      [session, at],
    );
  return { session, mission };
}
const sessionState = async (id: string) =>
  JSON.stringify(
    (
      await q(
        `select to_jsonb(s) as session,
                (select jsonb_agg(to_jsonb(e) order by e.id) from gestion.cash_entries e where e.session_id = s.id) as entries
           from gestion.cash_sessions s where s.id = $1`,
        [id],
      )
    ).rows,
  );
/** A driver-only cash step: the driver is called on a session of their own, every other role on the session of another driver. */
async function ownCashStep(
  actor: Actor,
  state: "open" | "counted",
  step: "handover" | "confirm",
  body: unknown,
): Promise<Prepared> {
  const d = await driverActor();
  const { session } = await cashSession(d.id, state);
  return {
    method: "POST",
    url: `/v1/cash-sessions/${session}/${step}`,
    body,
    key: randomUUID(),
    cookie: actor.role === "driver" ? d.cookie : undefined,
    snapshot: () => sessionState(session),
  };
}

// What every role signs in with, and what the reads share.
const actors: Record<string, Actor> = {};
let shared: {
  individualOrder: Awaited<ReturnType<typeof newOrder>>;
  merchantOrder: Awaited<ReturnType<typeof newOrder>>;
  quote: { id: string };
  individualTicket: string;
  merchantTicket: string;
  /** INV1: the invoice of a delivered order of each customer (made by the database when the order ended). */
  individualInvoice: string;
  merchantInvoice: string;
  merchantImport: string;
  /** EX17: a cash session of the matrix's own driver. */
  cashSession: string;
};
/** MER2: an open draft of a past month, for a new company with a member and an approved contract, billing one order (inserted by the owner). */
async function newDraft(): Promise<string> {
  const company = (
    await q("insert into core.companies (legal_name) values ('Boutique Matrice') returning id")
  ).rows[0].id as string;
  const by = actors.merchant!.id;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, by],
  );
  await q(
    "insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by) values ($1, 0, 30, 'weekly', $2)",
    [company, by],
  );
  await q(
    "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() where company_id = $1",
    [company, by],
  );
  const draft = (
    await q(
      "insert into gestion.invoice_drafts (company_id, period) values ($1, '2025-01') returning id",
      [company],
    )
  ).rows[0].id as string;
  const order = await newOrder(actors.individual!);
  await q(
    `insert into gestion.invoice_draft_lines (draft_id, order_id, tracking_number, kind, service, net_millimes)
     values ($1, $2, $3, 'freight', 'standard', 1000)`,
    [draft, order.id, order.tracking_number],
  );
  return draft;
}
/** MER4: a company with one delivered COD parcel whose cash is counted, and, `prepared`, its payout (made by the owner). */
async function newCodCompany(): Promise<string> {
  const m = await codMerchant(testDb);
  // Counted before a Tuesday that is already past, whatever the day the suite runs (RV-08).
  await codParcel(testDb, m, {
    cod: 1000,
    deliveredAt: "2026-12-10T10:00:00.000Z",
    countedAt: "2026-12-11T16:00:00.000Z",
  });
  return m.company;
}
let payouts = 0;
/** One payout per company and Tuesday: each call takes the Tuesday after the last one. */
async function newPayout(company?: string): Promise<string> {
  const id = company ?? (await codMerchant(testDb)).company;
  return (
    await q(
      `insert into gestion.cod_payouts (company_id, payout_on, period_from, period_to, status, collected_millimes, fees_millimes,
                                        deducted_millimes, net_millimes, prepared_by, prepared_at)
       values ($1, date '2025-01-07' + 7 * $3::int, date '2024-12-31' + 7 * $3::int, date '2025-01-06' + 7 * $3::int, 'prepared', 1000, 0, 0, 1000, $2, now()) returning id`,
      [id, actors.accountant!.id, payouts++],
    )
  ).rows[0].id as string;
}
/** INV2: a credit note of 1 millime proposed by customer service, and (approved) approved by operations: the accountant and operations are other people. */
async function newCreditNote(status: "proposed" | "approved" | "rejected"): Promise<string> {
  // Born proposed (the guard of 0065 refuses anything else), then approved the way the definer does.
  const id = (
    await q(
      `insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at)
       values ($1, 1, 'erreur de tarif', $2, now()) returning id`,
      [shared.individualInvoice, actors.customer_service!.id],
    )
  ).rows[0].id as string;
  if (status !== "proposed")
    await q(
      "update gestion.credit_notes set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
      [id, actors.operations!.id],
    );
  // ZA5: issued (the trigger queues it), then refused by TTN.
  if (status === "rejected") {
    await q(
      `update gestion.credit_notes set status = 'issued', issued_by = $2, issued_at = now(),
              number = 'AV-2019-' || lpad((select count(*) + 1 from gestion.credit_notes where number like 'AV-2019-%')::text, 7, '0')
        where id = $1`,
      [id, actors.accountant!.id],
    );
    for (const set of [
      "status = 'sending', attempts = 1, teif = '<x/>'",
      "status = 'rejected', reject_code = 'bad-credit'",
    ])
      await q(`update gestion.ttn_submissions set ${set} where credit_note_id = $1`, [id]);
  }
  return id;
}
async function seedShared() {
  for (const role of SIGNED_IN_ROLES) {
    actors[role] = role === "driver" ? await driverActor() : await account(role);
  }
  shared = {
    individualOrder: await newOrder(actors.individual!),
    merchantOrder: await newOrder(actors.merchant!),
    quote: await newQuote(),
    individualTicket: await newTicket(actors.individual!),
    merchantTicket: await newTicket(actors.merchant!),
    individualInvoice: await newInvoice(actors.individual!),
    merchantInvoice: await newInvoice(actors.merchant!),
    merchantImport: await newImport(actors.merchant!),
    cashSession: (await collected(actors.driver!.id)).session,
  };
}

/** MER5: an import of one line, with a fake recipient; `dry` creates no order. */
function importForm(dry: boolean) {
  const start = Date.now() + 24 * 3_600_000;
  return multipartForm(
    {
      dry_run: String(dry),
      service: "standard",
      parcel_type: "small",
      payment_mode: "cashPickup",
      pickup_address: "12 Rue de la Boutique Fictive",
      pickup_zone_id: ZONES.alpha,
      pickup_start_at: new Date(start).toISOString(),
      pickup_end_at: new Date(start + 2 * 3_600_000).toISOString(),
    },
    [
      {
        filename: "commandes.csv",
        type: "text/csv",
        bytes: Buffer.from(
          "nom,telephone,adresse,ville,contenu,poids_kg\nSami Test,20999101,1 Rue Test,Alpha,Livres,1",
        ),
      },
    ],
  );
}
async function newImport(merchant: Actor): Promise<string> {
  const form = importForm(true);
  const res = await call("POST", "/v1/order-imports", {
    body: form.payload,
    headers: form.headers,
    cookie: merchant.cookie,
    key: randomUUID(),
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  return res.json().id as string;
}

/** A kind the role reads and, when it adds anything, adds: a customer document, else (logistics, hr) a driver document. */
const kindOf = (actor: Actor) =>
  actor.role === "logistics" || actor.role === "hr" ? "driver_document" : "customer_document";
/** An upload of the caller's own, inserted by the owner. */
async function newDocument(actor: Actor): Promise<{ id: string }> {
  const kind = kindOf(actor);
  const key = proofFiles.newKey("document");
  await proofFiles.put(key, SAMPLES["image/png"], "image/png");
  const { rows } = await q(
    `with f as (
       insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at, file_name)
       values ($1, 'image/png', $2, $3, now(), 'piece.png') returning id)
     insert into core.documents (kind, account_id, driver_id, file_id, created_by, created_at)
     select $4, case when $4 = 'customer_document' then $5::uuid end, case when $4 = 'driver_document' then $6::uuid end,
            f.id, $7, now() from f returning id`,
    [
      key,
      SAMPLES["image/png"].length,
      "a".repeat(64),
      kind,
      actors.individual!.id,
      actors.driver!.id,
      actor.id,
    ],
  );
  return rows[0] as { id: string };
}

// ---- how each mapped operation is called ---------------------------------------------------------------------------------------------

type Prepared = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
  key?: string;
  /** The session to use when the role's own one cannot be reused (a driver who removes their own phone ends it). */
  cookie?: string;
  /** XA3: the merchant's API key of a partner route (see `Def.partner`). */
  apiKey?: string;
  /** What a refused call must leave as it was; for an allowed call it must change. Reads have none. */
  snapshot?: () => Promise<string>;
};
type Def = {
  success: number;
  prepare: (actor: Actor) => Promise<Prepared>;
  /**
   * XA3 (EX13): a partner route takes no session, only an API key. `prepare` puts the key of the merchant's company in `apiKey`: every
   * role's session is a 401, and the merchant gets `success` with the key.
   */
  partner?: true;
};

/** XA3: a key of the merchant's company, written by the owner (the cap of working keys is not this file's subject). */
async function apiKey(mode: "live" | "test" = "test") {
  if (mode === "live") await approveContract(testDb, actors.merchant!.company!);
  const secret = `fg_${mode}_${randomBytes(32).toString("hex")}`;
  const id = (
    await q(
      `insert into core.api_keys (company_id, created_by, name, mode, key_hash, last4, created_at)
       values ($1, $2, 'Cle Matrice', $3, $4, $5, now()) returning id`,
      [
        actors.merchant!.company,
        actors.merchant!.id,
        mode,
        createHash("sha256").update(secret).digest("hex"),
        secret.slice(-4),
      ],
    )
  ).rows[0].id as string;
  return { id, secret };
}
const apiKeyState = async (where: string, values: unknown[]) =>
  JSON.stringify(
    (await q(`select id, revoked_at from core.api_keys where ${where} order by id`, values)).rows,
  );
/** RA9 (R208): the merchant's company order, picked up, with a price that waits. */
async function priceWaits() {
  const order = await newOrder(actors.merchant!);
  await q("update core.parcels set status = 'taken' where order_id = $1", [order.id]);
  await q("update core.orders set status = 'picked_up' where id = $1", [order.id]);
  await q(
    `insert into core.order_weight_prices (order_id, status, base_total_millimes, base_lines, base_null_lines, previous_total_millimes,
       total_millimes, lines, null_lines, parcel_ids, asked_at)
     select o.id, 'pending', o.total_millimes, o.lines, o.null_lines, o.total_millimes, o.total_millimes, o.lines, o.null_lines,
            array(select p.id from core.parcels p where p.order_id = o.id), now() from core.orders o where o.id = $1`,
    [order.id],
  );
  const total = Number(
    (await q("select total_millimes from core.orders where id = $1", [order.id])).rows[0]
      .total_millimes,
  );
  return { id: order.id, total };
}
const weightPriceState = async (order: string) =>
  (await q("select status from core.order_weight_prices where order_id = $1", [order])).rows[0]
    .status as string;
/** XA4: a webhook of the merchant's company, written by the owner; the cap of 5 is not this file's subject. */
async function webhook(mode: "live" | "test" = "test") {
  return (
    await q(
      `insert into core.webhooks (id, company_id, mode, url, secret_sealed, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, now()) returning id`,
      [
        randomUUID(),
        actors.merchant!.company,
        mode,
        `https://boutique.example/${randomUUID()}`,
        Buffer.alloc(60),
        actors.merchant!.id,
      ],
    )
  ).rows[0].id as string;
}
const webhookState = async () =>
  JSON.stringify((await q("select id from core.webhooks order by id")).rows);
/** Under the cap, whatever this file made before. */
const noWebhooks = () => q("delete from core.webhooks");
const testOrderState = async () =>
  JSON.stringify((await q("select id from core.partner_test_orders order by id")).rows);
const partnerBody = () => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: 1000 }],
  content: "Livres",
  payment_mode: "cashPickup",
  pickup: {
    address: "12 Rue du Test",
    city: "Alpha",
    start_at: hoursAhead(24),
    end_at: hoursAhead(26),
  },
  recipient: { name: "Sami Test", phone: "+21620999101", address: "34 Avenue", city: "Bravo" },
});

/** The order a role works on: a customer their own, staff the individual's. */
const ownerOf = (actor: Actor) =>
  actor.role === "merchant" ? actor : actor.role === "individual" ? actor : actors.individual!;

/** INV5: the objects of the payment proofs (the matrix reads and writes none for real: a pdf header is enough). */
const proofFiles = new MemoryFileStore();
/** A statement of one line to match, inserted by the owner; `aside` for a line a person set aside. */
async function newBankLine(aside = false): Promise<{ statement: string; line: string }> {
  const statement = (
    await q(
      `insert into gestion.bank_statements (account, account_key, file_name, sha256, columns, imported_by, imported_at, first_day, last_day,
                                            line_count, known_count, look_alike_count, skipped)
       values ($1, $1, 'releve.csv', encode(sha256(convert_to($1, 'UTF8')), 'hex'), '{}', $2, now(), '2026-12-01', '2026-12-01', 1, 0, 0, '[]')
       returning id`,
      [`compte ${randomUUID()}`, actors.accountant!.id],
    )
  ).rows[0].id as string;
  const line = (
    await q(
      `insert into gestion.bank_lines (statement_id, account_key, day, amount_millimes, label, line_key, occurrence, set_aside_at, set_aside_by, set_aside_reason)
       select id, account_key, '2026-12-01', 1000, 'LIGNE TEST', 'LIGNETEST|', 1,
              case when $2 then now() end, case when $2 then imported_by end, case when $2 then 'test' end
         from gestion.bank_statements where id = $1 returning id`,
      [statement, aside],
    )
  ).rows[0].id as string;
  return { statement, line };
}
const lineSnapshot = (line: string) => async () =>
  JSON.stringify(
    (await q("select matched_at, set_aside_at from gestion.bank_lines where id = $1", [line])).rows,
  );
const statementCount = async () =>
  String(
    (await q("select count(*) as n from gestion.bank_statements where removed_at is null")).rows[0]
      .n,
  );

/** A payment of the accountant on a fresh invoice, inserted by the owner. */
async function newPayment(): Promise<string> {
  const invoice = await newInvoice(actors.individual!);
  return (
    await q(
      `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
       values ($1, 1000, 'cash', 'R-FAKE-2', current_date, 'manual', $2, now()) returning id`,
      [invoice, actors.accountant!.id],
    )
  ).rows[0].id as string;
}

/** GES-03: a vehicle made as superuser, with no driver. */
async function newVehicle(): Promise<string> {
  const r = await q(
    "insert into core.vehicles (kind, plate, created_at) values ('moto', $1, now()) returning id",
    [`T ${randomUUID().slice(0, 8)}`],
  );
  return r.rows[0].id as string;
}

/** GES-06: an HR file and an open shift, inserted by the owner. */
const countOf = async (text: string, value: string) => String((await q(text, [value])).rows[0].n);
async function newStaffFile(): Promise<string> {
  const r = await q(
    "insert into gestion.staff_files (full_name, status, hired_on, created_at) values ($1, 'employee', '2025-01-01', now()) returning id",
    [`Fiche ${randomUUID()}`],
  );
  return r.rows[0].id as string;
}
async function newOpenShift(): Promise<string> {
  const r = await q(
    `insert into gestion.staff_shifts (staff_file_id, started_at, created_at, created_by)
     values ($1, '2025-03-03T08:00:00Z', now(), $2) returning id`,
    [await newStaffFile(), actors.admin!.id],
  );
  return r.rows[0].id as string;
}

/** GES-07: rows of the fleet, inserted by the owner. */
const fleetRow = async (text: string, values: unknown[] = []) =>
  (await q(`${text} returning id`, values)).rows[0].id as string;
const newReading = async () => {
  const vehicle = await newVehicle();
  const id = await fleetRow(
    `insert into core.vehicle_mileage (vehicle_id, read_on, km, created_by, created_at) values ($1, '2025-01-01', 10, $2, now())`,
    [vehicle, actors.admin!.id],
  );
  return { vehicle, id };
};
const newMaintenance = async () =>
  fleetRow(
    `insert into core.vehicle_maintenance (vehicle_id, work, due_on, created_by, created_at) values ($1, 'Vidange', '2025-01-01', $2, now())`,
    [await newVehicle(), actors.admin!.id],
  );
const newEquipment = () =>
  fleetRow(
    `insert into core.equipment (name, condition, created_by, created_at) values ('Casque', 'good', $1, now())`,
    [actors.admin!.id],
  );
const newExpense = () =>
  fleetRow(
    `insert into gestion.fleet_expenses (category, amount_millimes, spent_on, payment_method, created_by, created_at)
     values ('other', 1000, '2025-01-01', 'cash', $1, now())`,
    [actors.admin!.id],
  );
const newPurchase = () =>
  fleetRow(
    `insert into gestion.supplier_purchases (supplier, bought_on, amount_millimes, created_by, created_at)
     values ('Garage Test', '2025-01-01', 1000, $1, now())`,
    [actors.admin!.id],
  );
/** The rows of a table matching `where`, as a snapshot. */
const rowsOf =
  (from: string, values: unknown[] = []) =>
  async () =>
    JSON.stringify((await q(`select * from ${from}`, values)).rows);

/** GH-62: a received application with one document, inserted by the owner. */
async function newApplication(): Promise<{ id: string; state: () => Promise<string> }> {
  const key = proofFiles.newKey("driverapp");
  await proofFiles.put(key, SAMPLES["image/png"], "image/png");
  const { id } = (
    await q(
      `with a as (
         insert into core.driver_applications (status, token_hash, started_at, reference, full_name, phone_e164, vehicle_kind,
           submitted_at)
         values ('received', $1, now(), core.driver_application_ref(nextval('core.driver_application_ref_seq')), 'Candidat Test', $2,
           'moto', now()) returning id),
       f as (
         insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
         values ($3, 'image/png', $4, $5, now()) returning id)
       insert into core.driver_application_files (application_id, kind, file_id, created_at)
       select a.id, 'cin', f.id, now() from a, f returning application_id as id`,
      [
        randomUUID().replaceAll("-", "").repeat(2),
        freshPhone(),
        key,
        SAMPLES["image/png"].length,
        "a".repeat(64),
      ],
    )
  ).rows[0] as { id: string };
  return {
    id,
    state: async () =>
      JSON.stringify(
        (await q("select status from core.driver_applications where id = $1", [id])).rows,
      ),
  };
}

/** SUI-05: an accepted photo proof on a fresh order of the owner, inserted by the superuser; returns the image id. */
async function newImageProof(owner: Actor): Promise<string> {
  const order = (await newOrder(owner)).id;
  const parcel = (await q("select id from core.parcels where order_id = $1", [order])).rows[0]
    .id as string;
  const key = proofFiles.newKey("photo");
  await proofFiles.put(key, SAMPLES["image/jpeg"], "image/jpeg");
  const file = (
    await q(
      `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
       values ($1, 'image/jpeg', 10, $2, now()) returning id`,
      [key, "a".repeat(64)],
    )
  ).rows[0].id as string;
  const proof = (
    await q(
      "insert into core.proofs (parcel_id, kind, file_id) values ($1, 'photo', $2) returning id",
      [parcel, file],
    )
  ).rows[0].id as string;
  const mission = (
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, finished_at)
       values ($1, $2, 'delivery', 'finished', now(), now(), now()) returning id`,
      [order, actors.driver!.id],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.proof_attempts (parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                      offline_failed_attempts, verdict, proof_id)
     values ($1, $2, $3, gen_random_uuid(), now(), now(), false, 0, 'verified', $4)`,
    [parcel, mission, actors.driver!.id, proof],
  );
  return proof;
}

const memberState = async (id: string) =>
  JSON.stringify(
    (await q("select role, removed_at from core.company_members where account_id = $1", [id])).rows,
  );
const pickupPoint = async () =>
  (
    await q(
      `insert into core.addresses (owner_company_id, label, line, is_pickup_point)
       values ($1, 'Entrepot', '3 Rue du Test', true) returning id`,
      [actors.merchant!.company],
    )
  ).rows[0].id as string;
const pointState = async (id: string) =>
  JSON.stringify(
    (await q("select label, archived_at, is_default from core.addresses where id = $1", [id])).rows,
  );

// GES-10: a quote in the wanted state, prepared and approved by two accounts that are no actor of the matrix.
let quoteSeq = 0;
const newMerchantQuote = async (state: "draft" | "approved" | "accepted") => {
  const staff = async (role: string) =>
    (
      await q(
        "insert into core.accounts (kind, role, full_name) values ('staff', $1, 'Devis Matrice') returning id",
        [role],
      )
    ).rows[0].id as string;
  const author = await staff("operations");
  quoteSeq += 1;
  const id = (
    await q(
      `insert into core.merchant_quotes (number, shop, phone_e164, valid_until, credit_limit_millimes, payment_terms_days, cod_cycle,
                                         cod_offsets_overdue, prices, fees, created_by)
         values ($1, 'Boutique Matrice', '+21620999001', '2099-01-01', 1, 30, 'weekly', false,
                 '[{"service":"standard","zone_id":null,"base_millimes":1,"packaging_millimes":null}]',
                 '{"distance_millimes":null,"weight_included_g":null,"weight_per_kg_millimes":null,"fragile_millimes":null}', $2)
         returning id`,
      [`DV-9${String(quoteSeq).padStart(4, "0")}`, author],
    )
  ).rows[0].id as string;
  if (state === "draft") return id;
  await q(
    "update core.merchant_quotes set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
    [id, await staff("management")],
  );
  if (state === "accepted")
    await q(
      "update core.merchant_quotes set status = 'accepted', closed_by = $2, closed_at = now() where id = $1",
      [id, author],
    );
  return id;
};
const merchantQuoteStep = async (
  state: "draft" | "approved" | "accepted",
  step: "approve" | "close" | "contract",
  body?: Record<string, unknown>,
) => {
  const id = await newMerchantQuote(state);
  return {
    method: "POST" as const,
    url: `/v1/merchant-quotes/${id}/${step}`,
    key: randomUUID(),
    ...(body ? { body } : {}),
    snapshot: async () =>
      (await q("select status from core.merchant_quotes where id = $1", [id])).rows[0].status,
  };
};

const DEFS: Record<string, Def> = {
  listApiKeys: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/me/api-keys" }) },
  createApiKey: {
    success: 201,
    prepare: async () => {
      // under the cap of working keys, whatever this file made before
      await q("update core.api_keys set revoked_at = now() where revoked_at is null");
      return {
        method: "POST",
        url: "/v1/me/api-keys",
        body: { name: "Matrice", mode: "test" },
        snapshot: () => apiKeyState("true", []),
      };
    },
  },
  revokeApiKey: {
    success: 204,
    prepare: async () => {
      const { id } = await apiKey();
      return {
        method: "DELETE",
        url: `/v1/me/api-keys/${id}`,
        snapshot: () => apiKeyState("id = $1", [id]),
      };
    },
  },
  listTestOrders: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/me/test-orders" }),
  },
  createPartnerOrder: {
    success: 201,
    partner: true,
    prepare: async () => ({
      method: "POST",
      url: "/v1/partner/orders",
      body: partnerBody(),
      key: randomUUID(),
      apiKey: (await apiKey()).secret,
      snapshot: testOrderState,
    }),
  },
  listPartnerOrders: {
    success: 200,
    partner: true,
    prepare: async () => ({
      method: "GET",
      url: "/v1/partner/orders",
      apiKey: (await apiKey("live")).secret,
    }),
  },
  getPartnerOrder: {
    success: 200,
    partner: true,
    prepare: async () => ({
      method: "GET",
      url: `/v1/partner/orders/${shared.merchantOrder.id}`,
      apiKey: (await apiKey("live")).secret,
    }),
  },
  answerPartnerWeightPrice: {
    success: 200,
    partner: true,
    prepare: async () => {
      const { id, total } = await priceWaits();
      return {
        method: "POST",
        url: `/v1/partner/orders/${id}/weight-price`,
        body: { decision: "accept", total_millimes: total },
        apiKey: (await apiKey("live")).secret,
        snapshot: () => weightPriceState(id),
      };
    },
  },
  listWebhooks: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/me/webhooks" }) },
  createWebhook: {
    success: 201,
    prepare: async () => {
      await noWebhooks();
      return {
        method: "POST",
        url: "/v1/me/webhooks",
        body: { url: "https://boutique.example/matrice", mode: "test" },
        snapshot: webhookState,
      };
    },
  },
  deleteWebhook: {
    success: 204,
    prepare: async () => {
      const id = await webhook();
      return { method: "DELETE", url: `/v1/me/webhooks/${id}`, snapshot: webhookState };
    },
  },
  listPartnerWebhooks: {
    success: 200,
    partner: true,
    prepare: async () => ({
      method: "GET",
      url: "/v1/partner/webhooks",
      apiKey: (await apiKey()).secret,
    }),
  },
  createPartnerWebhook: {
    success: 201,
    partner: true,
    prepare: async () => {
      await noWebhooks();
      return {
        method: "POST",
        url: "/v1/partner/webhooks",
        body: { url: "https://boutique.example/matrice" },
        apiKey: (await apiKey()).secret,
        snapshot: webhookState,
      };
    },
  },
  deletePartnerWebhook: {
    success: 204,
    partner: true,
    prepare: async () => {
      const id = await webhook();
      return {
        method: "DELETE",
        url: `/v1/partner/webhooks/${id}`,
        apiKey: (await apiKey()).secret,
        snapshot: webhookState,
      };
    },
  },
  listOrders: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/orders" }) },
  getOrder: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/orders/${(actor.role === "merchant" ? shared.merchantOrder : shared.individualOrder).id}`,
    }),
  },
  getOrderSlip: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/orders/${(actor.role === "merchant" ? shared.merchantOrder : shared.individualOrder).id}/slip`,
    }),
  },
  getOrderCopy: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/orders/${(actor.role === "merchant" ? shared.merchantOrder : shared.individualOrder).id}/copy`,
    }),
  },
  listRecurringOrders: {
    success: 200,
    // staff name the customer, a customer must not
    prepare: async (actor) => ({
      method: "GET",
      url:
        actor.role === "individual" || actor.role === "merchant"
          ? "/v1/recurring-orders"
          : `/v1/recurring-orders?customer_record_id=${actors.individual!.id}`,
    }),
  },
  getRecurringOrder: {
    success: 200,
    prepare: async (actor) => {
      const made = await aRecurringOrder(recurringOwner(actor));
      return { method: "GET", url: `/v1/recurring-orders/${made.id}` };
    },
  },
  createRecurringOrder: {
    success: 201,
    prepare: async (actor) => ({
      method: "POST",
      url: "/v1/recurring-orders",
      body: await recurringOrderBody(recurringOwner(actor)),
      key: randomUUID(),
      snapshot: recurringOrderState,
    }),
  },
  stopRecurringOrder: {
    success: 200,
    prepare: async (actor) => {
      const made = await aRecurringOrder(recurringOwner(actor));
      return {
        method: "POST",
        url: `/v1/recurring-orders/${made.id}/stop`,
        snapshot: recurringOrderState,
      };
    },
  },
  skipRecurringDay: {
    success: 200,
    prepare: async (actor) => {
      const made = await aRecurringOrder(recurringOwner(actor));
      return {
        method: "POST",
        url: `/v1/recurring-orders/${made.id}/days/${made.next_day.day}/skip`,
        snapshot: recurringOrderState,
      };
    },
  },
  orderRecurringDay: {
    success: 201,
    prepare: async (actor) => {
      const owner = recurringOwner(actor);
      const made = await aRecurringOrder(owner);
      const { day, start_at } = made.next_day;
      // the day waits, as the worker leaves it when the price moved
      await q(
        `insert into core.recurring_order_days (recurring_order_id, day, start_at, end_at, state, reason, created_at)
           values ($1, $2, $3, $3::timestamptz + interval '2 hours', 'waiting', 'priceChanged', now())`,
        [made.id, day, start_at],
      );
      const quote = await dayQuote(owner, start_at);
      return {
        method: "POST",
        url: `/v1/recurring-orders/${made.id}/days/${day}/order`,
        body: { quote_id: quote.id, accepted_total_millimes: quote.total_millimes },
        key: randomUUID(),
        snapshot: recurringOrderState,
      };
    },
  },
  getParcelLabels: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: `/v1/parcel-labels?order_id=${shared.merchantOrder.id}`,
    }),
  },
  getOrderProofs: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/orders/${(actor.role === "merchant" ? shared.merchantOrder : shared.individualOrder).id}/proofs`,
    }),
  },
  getProofImage: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/proofs/${await newImageProof(ownerOf(actor))}/image`,
    }),
  },
  // ESP-07: the order of the caller (the individual's or the merchant's).
  getOrderRating: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/orders/${(actor.role === "merchant" ? shared.merchantOrder : shared.individualOrder).id}/rating`,
    }),
  },
  // SUI-06: the order of the caller, as getOrderRating.
  getOrderDriver: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/orders/${(actor.role === "merchant" ? shared.merchantOrder : shared.individualOrder).id}/driver`,
    }),
  },
  // LIV-08: the order of the caller, as getOrderRating.
  getOrderCashReceipts: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/orders/${(actor.role === "merchant" ? shared.merchantOrder : shared.individualOrder).id}/cash-receipts`,
    }),
  },
  // ESP-07: the chat of a delivery under way, the customer's side on an order of their own and the driver's on a mission of theirs.
  listOrderNotes: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/orders/${shared.individualOrder.id}/notes` }),
  },
  getOrderChat: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/orders/${(actor.role === "merchant" ? shared.merchantOrder : shared.individualOrder).id}/chat`,
    }),
  },
  readOrderChat: {
    success: 204,
    prepare: async (actor) => {
      const { order, message } = await openChat(ownerOf(actor), "driver");
      return {
        method: "PUT",
        url: `/v1/orders/${order}/chat/read`,
        body: { up_to: message },
        snapshot: () => chatState(order),
      };
    },
  },
  sendOrderChatMessage: {
    success: 201,
    prepare: async (actor) => {
      const { order } = await openChat(ownerOf(actor), "driver");
      return {
        method: "POST",
        url: `/v1/orders/${order}/chat/messages`,
        body: { text: "Bonjour" },
        key: randomUUID(),
        snapshot: () => chatState(order),
      };
    },
  },
  createOrderCall: {
    success: 201,
    prepare: async (actor) => {
      const { order } = await openChat(ownerOf(actor), "driver");
      return {
        method: "POST",
        url: `/v1/orders/${order}/calls`,
        key: randomUUID(),
        snapshot: () => callState(order),
      };
    },
  },
  createMissionCall: {
    success: 201,
    prepare: async (actor) => {
      const { d, order, mission } = await openChat(actors.individual!, "customer");
      return {
        method: "POST",
        url: `/v1/missions/${mission}/calls`,
        key: randomUUID(),
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot: () => callState(order),
      };
    },
  },
  getMissionChat: {
    success: 200,
    prepare: async (actor) => {
      const { d, mission } = await openChat(actors.individual!, "customer");
      return {
        method: "GET",
        url: `/v1/missions/${mission}/chat`,
        cookie: actor.role === "driver" ? d.cookie : undefined,
      };
    },
  },
  readMissionChat: {
    success: 204,
    prepare: async (actor) => {
      const { d, order, mission, message } = await openChat(actors.individual!, "customer");
      return {
        method: "PUT",
        url: `/v1/missions/${mission}/chat/read`,
        body: { up_to: message },
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot: () => chatState(order),
      };
    },
  },
  sendMissionChatMessage: {
    success: 201,
    prepare: async (actor) => {
      const { d, order, mission } = await openChat(actors.individual!, "customer");
      return {
        method: "POST",
        url: `/v1/missions/${mission}/chat/messages`,
        body: { text: "Bonjour" },
        key: randomUUID(),
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot: () => chatState(order),
      };
    },
  },
  rateOrder: {
    success: 200,
    prepare: async (actor) => {
      // Only a delivered order can be rated: a new order, handed over by the driver as the database records it.
      const order = await newOrder(ownerOf(actor));
      const driver = actors.driver!.id;
      await q(
        `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'finished', now())`,
        [order.id, driver],
      );
      await q(
        `insert into core.status_events (subject_type, subject_id, order_id, from_status, to_status, actor_id, occurred_at)
         select 'parcel', p.id, p.order_id, 'in_transit', 'handed_over', $2, now() from core.parcels p where p.order_id = $1`,
        [order.id, driver],
      );
      await q("update core.orders set status = 'delivered', ended_at = now() where id = $1", [
        order.id,
      ]);
      return {
        method: "PUT",
        url: `/v1/orders/${order.id}/rating`,
        body: { stars: 5 },
        snapshot: async () =>
          String(
            (await q("select 1 from core.delivery_ratings where order_id = $1", [order.id]))
              .rowCount,
          ),
      };
    },
  },
  confirmOrder: {
    success: 200,
    prepare: async () => {
      const order = await newOrder(actors.individual!, true);
      expect(order.status).toBe("received");
      return {
        method: "POST",
        url: `/v1/orders/${order.id}/confirm`,
        snapshot: () => orderState(order.id),
      };
    },
  },
  cancelOrder: {
    success: 200,
    prepare: async (actor) => {
      const order = await newOrder(ownerOf(actor));
      // DR06 T29: logistics' "A" never reaches an order that waits for an agent; that case is tested in its own describe.
      expect(order.status).toBe("confirmed");
      return {
        method: "POST",
        url: `/v1/orders/${order.id}/cancel`,
        body: { accepted_fee: "none" },
        snapshot: () => orderState(order.id),
      };
    },
  },
  answerWeightPrice: {
    success: 200,
    prepare: async () => {
      const { id, total } = await priceWaits();
      return {
        method: "POST",
        url: `/v1/orders/${id}/weight-price`,
        body: { decision: "accept", total_millimes: total },
        snapshot: () => weightPriceState(id),
      };
    },
  },
  editOrder: {
    success: 200,
    prepare: async (actor) => {
      // BO-04: a written edit (a new sender name at the same price), so an allowed call changes the order and a refused one does not.
      const order = await newOrder(ownerOf(actor));
      expect(order.status).toBe("confirmed"); // DR06 T29: as for cancelOrder
      const total = Number(
        (await q("select total_millimes from core.orders where id = $1", [order.id])).rows[0]
          .total_millimes,
      );
      return {
        method: "PATCH",
        url: `/v1/orders/${order.id}`,
        body: { accepted_total_millimes: total, sender: { name: "Nom modifié" } },
        snapshot: async () =>
          JSON.stringify([
            (await q("select sender_name from core.orders where id = $1", [order.id])).rows,
            (
              await q("select count(*) as n from gestion.audit_events where entity_id = $1::text", [
                order.id,
              ])
            ).rows,
          ]),
      };
    },
  },
  createOrder: {
    success: 201,
    prepare: async (actor) => {
      const quote = await newQuote();
      // BO-04 (GH-221 P2c): a staff member orders for an existing customer (the individual, whose phone is verified).
      const forCustomer = !["individual", "merchant"].includes(actor.role);
      return {
        method: "POST",
        url: "/v1/orders",
        body: {
          ...orderBody(quote, (forCustomer ? undefined : actor.phone) ?? actors.individual!.phone!),
          ...(forCustomer ? { customer_id: actors.individual!.id } : {}),
        },
        key: randomUUID(),
        snapshot: async () => String(await orderRows()),
      };
    },
  },
  // BO-04 (R102): a fresh caller each time; the send queues an SMS, the right code makes an account.
  sendCustomerPhoneCode: {
    success: 202,
    prepare: async () => {
      seq += 1;
      return {
        method: "POST",
        url: "/v1/customer-phone-checks",
        body: { phone: `+2162367${String(1000 + seq)}`, locale: "fr" },
        snapshot: async () =>
          String(
            (await q("select count(*) as n from core.outbox where topic = 'sms.code'")).rows[0].n,
          ),
      };
    },
  },
  verifyCustomerPhoneCode: {
    success: 200,
    prepare: async () => {
      seq += 1;
      const phone = `+2162368${String(1000 + seq)}`;
      await new PhoneChecks(redis, new Keys(SECRET)).send(phone, "customerPhone", "123456");
      return {
        method: "POST",
        url: "/v1/customer-phone-checks/verify",
        body: { phone, locale: "fr", code: "123456" },
        snapshot: async () =>
          String((await q("select count(*) as n from core.accounts")).rows[0].n),
      };
    },
  },
  listServices: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/services" }) },
  getHeadOffice: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/head-office" }) },
  listZoneOutlines: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/zone-outlines" }),
  },
  createZoneCheck: {
    success: 200,
    prepare: async () => ({
      method: "POST",
      url: "/v1/zone-checks",
      body: { pin: { x: 10.05, y: 36.05 } },
    }),
  },
  createAddressSearch: {
    success: 200,
    // CMD-02: no ADDRESS_SEARCH_URL here, so `available: false` with no network call.
    prepare: async () => ({
      method: "POST",
      url: "/v1/address-searches",
      body: { text: "rue de Marseille" },
    }),
  },
  getTracking: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: `/v1/tracking/${shared.individualOrder.tracking_number}`,
    }),
  },
  // SUI-02 (#38): the token of a live link is the proof; the route is public.
  getRecipientLink: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/recipient-links/${await recipientToken()}` }),
  },
  // SUI-06: the same token.
  getRecipientLinkDriver: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: `/v1/recipient-links/${await recipientToken()}/driver`,
    }),
  },
  // SUI-03 (#38): the language of the link; the token is the proof, the route is public.
  updateRecipientLink: {
    success: 200,
    prepare: async () => ({
      method: "PATCH",
      url: `/v1/recipient-links/${await recipientToken()}`,
      body: { locale: "en" },
    }),
  },
  createQuote: {
    success: 201,
    prepare: async () => ({ method: "POST", url: "/v1/quotes", body: quoteBody() }),
  },
  getQuote: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/quotes/${shared.quote.id}` }),
  },
  // GH-290 DR19: the zones and the licence of a driver (Dir and Ops read, Log and Adm read and write).
  getDriverProfile: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/drivers/${actors.driver!.id}/profile` }),
  },
  // BO-11 DR19 (#189): the drivers list, one driver, a new driver and the registration of their phone.
  listDrivers: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/drivers" }) },
  getDriverPerformance: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/drivers/${actors.driver!.id}/performance` }),
  },
  getDriverRatings: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/drivers/${actors.driver!.id}/ratings` }),
  },
  getDriverPlanningForStaff: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/drivers/${actors.driver!.id}/planning` }),
  },
  setDriverWeeklyHours: {
    success: 200,
    prepare: async () => {
      const driver = actors.driver!.id;
      await q("delete from core.driver_shifts where driver_id = $1", [driver]);
      return {
        method: "PUT",
        url: `/v1/drivers/${driver}/weekly-hours`,
        body: {
          shifts: [{ weekday: 1, start_time: "09:00", end_time: "17:00", zone_ids: [] }],
        },
        snapshot: async () =>
          JSON.stringify(
            (await q("select * from core.driver_shifts where driver_id = $1", [driver])).rows,
          ),
      };
    },
  },
  getDriverHistory: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/driver/history" }),
  },
  getDriverHistoryDay: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/driver/history/${tunisDay()}` }),
  },
  getDriverPlanning: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/driver/planning" }),
  },
  getDriverOwnVehicle: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/driver/vehicle" }),
  },
  setDriverUnavailableDays: {
    success: 200,
    prepare: async () => {
      await q("delete from core.driver_unavailable_days");
      return {
        method: "PUT",
        url: "/v1/driver/unavailable-days",
        body: { days: [tunisDay()] },
        snapshot: async () =>
          JSON.stringify((await q("select * from core.driver_unavailable_days")).rows),
      };
    },
  },
  getDriverCash: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/drivers/${actors.driver!.id}/cash` }),
  },
  getDriver: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/drivers/${actors.driver!.id}` }),
  },
  createDriver: {
    success: 201,
    prepare: async () => {
      const phone = freshPhone();
      return {
        method: "POST",
        url: "/v1/drivers",
        body: { name: "Livreur Test", phone },
        snapshot: async () =>
          JSON.stringify(
            (await q("select role from core.accounts where phone_e164 = $1", [phone])).rows,
          ),
      };
    },
  },
  // GH-62 (BO-11, DR19): the driver applications, each on an application made fresh by the owner.
  listDriverApplications: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/driver-applications" }),
  },
  getDriverApplication: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: `/v1/driver-applications/${(await newApplication()).id}`,
    }),
  },
  // GES-02: no one kind is read or added by every role of the row, so each call takes a kind of the caller's.
  listDocuments: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/documents" }) },
  getDocumentFile: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/documents/upload/${(await newDocument(actor)).id}/file`,
    }),
  },
  listDocumentLinks: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/document-links?kind=${kindOf(actor)}&q=zz`,
    }),
  },
  createDocument: {
    success: 201,
    prepare: async (actor) => {
      const kind = kindOf(actor);
      const link = kind === "driver_document" ? actors.driver!.id : actors.individual!.id;
      const form = multipartForm({ kind, link_id: link }, [
        { filename: "piece.pdf", type: "application/pdf", bytes: SAMPLES["application/pdf"] },
      ]);
      return {
        method: "POST",
        url: "/v1/documents",
        body: form.payload,
        headers: form.headers,
        key: randomUUID(),
        snapshot: async () =>
          String((await q("select count(*) as n from core.documents")).rows[0].n),
      };
    },
  },
  removeDocument: {
    success: 204,
    prepare: async (actor) => {
      const { id } = await newDocument(actor);
      return {
        method: "DELETE",
        url: `/v1/documents/${id}`,
        snapshot: async () =>
          String(
            (await q("select removed_at is null as kept from core.documents where id = $1", [id]))
              .rows[0].kept,
          ),
      };
    },
  },
  getDriverApplicationDocument: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: `/v1/driver-applications/${(await newApplication()).id}/documents/cin`,
    }),
  },
  acceptDriverApplication: {
    success: 200,
    prepare: async () => {
      const { id, state } = await newApplication();
      return {
        method: "POST",
        url: `/v1/driver-applications/${id}/accept`,
        body: {},
        snapshot: state,
      };
    },
  },
  refuseDriverApplication: {
    success: 200,
    prepare: async () => {
      const { id, state } = await newApplication();
      return {
        method: "POST",
        url: `/v1/driver-applications/${id}/refuse`,
        body: { reason: "Dossier incomplet" },
        snapshot: state,
      };
    },
  },
  openDriverPhoneRegistration: {
    success: 200,
    prepare: async () => {
      // A driver with no phone enrolled, made fresh.
      const phone = freshPhone();
      const { id } = (
        await q(
          "insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', 'Livreur Test', $1) returning id",
          [phone],
        )
      ).rows[0] as { id: string };
      return {
        method: "POST",
        url: `/v1/drivers/${id}/phone-registration`,
        body: { phone },
        snapshot: async () =>
          JSON.stringify(
            (
              await q(
                "select driver_id from core.driver_phone_registrations where driver_id = $1",
                [id],
              )
            ).rows,
          ),
      };
    },
  },
  // ZB3: the end of a driver
  cancelDriverPhoneRegistration: {
    success: 200,
    prepare: async () => {
      const d = await loneDriver();
      await q(
        `insert into core.driver_phone_registrations (driver_id, opened_by, opened_at, expires_at)
         values ($1, $2, now(), now() + interval '3 days')`,
        [d.id, actors.admin!.id],
      );
      return {
        method: "DELETE",
        url: `/v1/drivers/${d.id}/phone-registration`,
        snapshot: async () =>
          JSON.stringify(
            (
              await q(
                "select driver_id from core.driver_phone_registrations where driver_id = $1",
                [d.id],
              )
            ).rows,
          ),
      };
    },
  },
  updateDriver: {
    success: 200,
    prepare: async () => {
      const d = await loneDriver();
      return {
        method: "PATCH",
        url: `/v1/drivers/${d.id}`,
        body: { name: "Livreur Corrigé" },
        snapshot: d.state,
      };
    },
  },
  closeDriverAccess: {
    success: 200,
    prepare: async () => {
      const d = await loneDriver();
      return { method: "POST", url: `/v1/drivers/${d.id}/close`, snapshot: d.state };
    },
  },
  closeUnreachableDriver: {
    success: 200,
    prepare: async () => {
      const d = await loneDriver();
      return {
        method: "POST",
        url: `/v1/drivers/${d.id}/close-unreachable`,
        body: { reason: "Injoignable depuis deux jours" },
        snapshot: d.state,
      };
    },
  },
  reopenDriverAccess: {
    success: 200,
    prepare: async () => {
      const d = await loneDriver();
      await q("update core.accounts set status = 'closed', closed_at = now() where id = $1", [
        d.id,
      ]);
      return { method: "POST", url: `/v1/drivers/${d.id}/reopen`, snapshot: d.state };
    },
  },
  updateDriverProfile: {
    success: 200,
    prepare: async () => {
      const driver = actors.driver!.id;
      await readyDriver(q, driver);
      await q("update core.driver_profiles set licence_until = null where driver_id = $1", [
        driver,
      ]);
      return {
        method: "PATCH",
        url: `/v1/drivers/${driver}/profile`,
        body: { licence_until: "2031-01-01" },
        snapshot: async () =>
          JSON.stringify(
            (
              await q(
                "select licence_until from core.driver_profiles where driver_id = $1 and licence_until is not null",
                [driver],
              )
            ).rows,
          ),
      };
    },
  },
  // GES-03 DR19: the vehicles, each call on one made fresh.
  listVehicles: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/vehicles" }) },
  getVehicle: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/vehicles/${await newVehicle()}` }),
  },
  createVehicle: {
    success: 201,
    prepare: async () => {
      const plate = freshPlate();
      return {
        method: "POST",
        url: "/v1/vehicles",
        body: { kind: "moto", plate },
        snapshot: async () =>
          String(
            (await q("select count(*) as n from core.vehicles where plate = $1", [plate])).rows[0]
              .n,
          ),
      };
    },
  },
  updateVehicle: {
    success: 200,
    prepare: async () => {
      const id = await newVehicle();
      return {
        method: "PATCH",
        url: `/v1/vehicles/${id}`,
        body: { name: "Moto Test" },
        snapshot: async () =>
          String((await q("select name from core.vehicles where id = $1", [id])).rows[0].name),
      };
    },
  },
  // GES-06 DR36: HR files, leave and clocking, each call on a file made fresh.
  listStaffFiles: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/staff-files" }),
  },
  getStaffFile: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/staff-files/${await newStaffFile()}` }),
  },
  listStaffFileAccounts: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/staff-file-accounts?q=zz" }),
  },
  createStaffFile: {
    success: 201,
    prepare: async () => {
      const name = `Personne ${randomUUID().slice(0, 8)}`;
      return {
        method: "POST",
        url: "/v1/staff-files",
        body: { full_name: name, status: "employee", hired_on: "2025-01-01" },
        snapshot: () =>
          countOf("select count(*) as n from gestion.staff_files where full_name = $1", name),
      };
    },
  },
  updateStaffFile: {
    success: 200,
    prepare: async () => {
      const id = await newStaffFile();
      return {
        method: "PATCH",
        url: `/v1/staff-files/${id}`,
        body: { job: "Poste Test" },
        snapshot: async () =>
          String((await q("select job from gestion.staff_files where id = $1", [id])).rows[0].job),
      };
    },
  },
  listStaffLeaves: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/staff-leaves" }),
  },
  createStaffLeave: {
    success: 201,
    prepare: async () => {
      const file = await newStaffFile();
      return {
        method: "POST",
        url: "/v1/staff-leaves",
        body: {
          staff_file_id: file,
          kind: "paid",
          first_day: "2025-02-01",
          last_day: "2025-02-02",
        },
        snapshot: () =>
          countOf("select count(*) as n from gestion.staff_leaves where staff_file_id = $1", file),
      };
    },
  },
  updateStaffLeave: {
    success: 200,
    prepare: async () => {
      const id = (
        await q(
          `insert into gestion.staff_leaves (staff_file_id, kind, first_day, last_day, created_at, created_by)
           values ($1, 'paid', '2025-02-01', '2025-02-02', now(), $2) returning id`,
          [await newStaffFile(), actors.admin!.id],
        )
      ).rows[0].id as string;
      return {
        method: "PATCH",
        url: `/v1/staff-leaves/${id}`,
        body: { status: "approved" },
        snapshot: async () =>
          String(
            (await q("select status from gestion.staff_leaves where id = $1", [id])).rows[0].status,
          ),
      };
    },
  },
  listStaffShifts: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/staff-shifts?from=2025-03-01&to=2025-03-31" }),
  },
  getStaffHours: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/staff-hours?from=2025-03-01&to=2025-03-31" }),
  },
  createStaffShift: {
    success: 201,
    prepare: async () => {
      const file = await newStaffFile();
      return {
        method: "POST",
        url: "/v1/staff-shifts",
        body: {
          staff_file_id: file,
          started_at: "2025-03-03T08:00:00Z",
          ended_at: "2025-03-03T12:00:00Z",
        },
        snapshot: () =>
          countOf("select count(*) as n from gestion.staff_shifts where staff_file_id = $1", file),
      };
    },
  },
  updateStaffShift: {
    success: 200,
    prepare: async () => {
      const id = await newOpenShift();
      return {
        method: "PATCH",
        url: `/v1/staff-shifts/${id}`,
        body: { ended_at: "2025-03-03T12:00:00Z" },
        snapshot: () =>
          countOf(
            "select count(*) as n from gestion.staff_shifts where id = $1 and ended_at is null",
            id,
          ),
      };
    },
  },
  removeStaffShift: {
    success: 204,
    prepare: async () => {
      const id = await newOpenShift();
      return {
        method: "DELETE",
        url: `/v1/staff-shifts/${id}`,
        snapshot: () =>
          countOf(
            "select count(*) as n from gestion.staff_shifts where id = $1 and removed_at is null",
            id,
          ),
      };
    },
  },
  // GES-07 DR19: the mileage, maintenance, equipment and expenses of the fleet.
  listVehicleMileage: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/vehicles/${await newVehicle()}/mileage` }),
  },
  addVehicleMileage: {
    success: 201,
    prepare: async () => {
      const id = await newVehicle();
      return {
        method: "POST",
        url: `/v1/vehicles/${id}/mileage`,
        body: { read_on: "2025-01-01", km: 1 },
        key: randomUUID(),
        snapshot: rowsOf("core.vehicle_mileage where vehicle_id = $1", [id]),
      };
    },
  },
  removeVehicleMileage: {
    success: 204,
    prepare: async () => {
      const { vehicle, id } = await newReading();
      return {
        method: "DELETE",
        url: `/v1/vehicles/${vehicle}/mileage/${id}`,
        snapshot: rowsOf("core.vehicle_mileage where id = $1", [id]),
      };
    },
  },
  listVehicleMaintenance: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/vehicle-maintenance" }),
  },
  createVehicleMaintenance: {
    success: 201,
    prepare: async () => {
      const id = await newVehicle();
      return {
        method: "POST",
        url: "/v1/vehicle-maintenance",
        body: { vehicle_id: id, work: "Freins", due_on: "2025-01-01" },
        key: randomUUID(),
        snapshot: rowsOf("core.vehicle_maintenance where vehicle_id = $1", [id]),
      };
    },
  },
  updateVehicleMaintenance: {
    success: 200,
    prepare: async () => {
      const id = await newMaintenance();
      return {
        method: "PATCH",
        url: `/v1/vehicle-maintenance/${id}`,
        body: { work: "Pneus" },
        snapshot: rowsOf("core.vehicle_maintenance where id = $1", [id]),
      };
    },
  },
  removeVehicleMaintenance: {
    success: 204,
    prepare: async () => {
      const id = await newMaintenance();
      return {
        method: "DELETE",
        url: `/v1/vehicle-maintenance/${id}`,
        snapshot: rowsOf("core.vehicle_maintenance where id = $1", [id]),
      };
    },
  },
  listEquipment: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/equipment" }) },
  createEquipment: {
    success: 201,
    prepare: async () => {
      const name = `Sac ${randomUUID()}`;
      return {
        method: "POST",
        url: "/v1/equipment",
        body: { name },
        key: randomUUID(),
        snapshot: rowsOf("core.equipment where name = $1", [name]),
      };
    },
  },
  updateEquipment: {
    success: 200,
    prepare: async () => {
      const id = await newEquipment();
      return {
        method: "PATCH",
        url: `/v1/equipment/${id}`,
        body: { name: "Gants" },
        snapshot: rowsOf("core.equipment where id = $1", [id]),
      };
    },
  },
  listFleetExpenses: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/fleet-expenses" }),
  },
  getFleetExpense: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/fleet-expenses/${await newExpense()}` }),
  },
  createFleetExpense: {
    success: 201,
    prepare: async () => {
      const amount = randomInt(1, 1_000_000_000);
      return {
        method: "POST",
        url: "/v1/fleet-expenses",
        body: {
          category: "other",
          amount_millimes: amount,
          spent_on: "2025-01-01",
          payment_method: "cash",
        },
        key: randomUUID(),
        snapshot: rowsOf("gestion.fleet_expenses where amount_millimes = $1", [amount]),
      };
    },
  },
  updateFleetExpense: {
    success: 200,
    prepare: async () => {
      const id = await newExpense();
      return {
        method: "PATCH",
        url: `/v1/fleet-expenses/${id}`,
        body: { amount_millimes: 2000 },
        snapshot: rowsOf("gestion.fleet_expenses where id = $1", [id]),
      };
    },
  },
  removeFleetExpense: {
    success: 204,
    prepare: async () => {
      const id = await newExpense();
      return {
        method: "DELETE",
        url: `/v1/fleet-expenses/${id}`,
        snapshot: rowsOf("gestion.fleet_expenses where id = $1", [id]),
      };
    },
  },
  // GES-10: the supplier purchases.
  listSupplierPurchases: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/supplier-purchases" }),
  },
  getSupplierPurchase: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/supplier-purchases/${await newPurchase()}` }),
  },
  createSupplierPurchase: {
    success: 201,
    prepare: async () => {
      const amount = randomInt(1, 1_000_000_000);
      return {
        method: "POST",
        url: "/v1/supplier-purchases",
        body: { supplier: "Garage Test", bought_on: "2025-01-01", amount_millimes: amount },
        key: randomUUID(),
        snapshot: rowsOf("gestion.supplier_purchases where amount_millimes = $1", [amount]),
      };
    },
  },
  updateSupplierPurchase: {
    success: 200,
    prepare: async () => {
      const id = await newPurchase();
      return {
        method: "PATCH",
        url: `/v1/supplier-purchases/${id}`,
        body: { amount_millimes: 2000 },
        snapshot: rowsOf("gestion.supplier_purchases where id = $1", [id]),
      };
    },
  },
  removeSupplierPurchase: {
    success: 204,
    prepare: async () => {
      const id = await newPurchase();
      return {
        method: "DELETE",
        url: `/v1/supplier-purchases/${id}`,
        snapshot: rowsOf("gestion.supplier_purchases where id = $1", [id]),
      };
    },
  },
  // ADM6 DR18: the zones, drawn far from the seeded délégations.
  listZones: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/zones" }) },
  getZonesMap: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/zones/map" }) },
  listZoneLoads: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/zones/load" }) },
  createZone: {
    success: 201,
    prepare: async () => {
      const name = `Zone ${randomUUID()}`;
      return {
        method: "POST",
        url: "/v1/zones",
        body: {
          name,
          name_ar: name,
          name_en: name,
          governorate: "Tunis",
          points: [
            { lat: 34, lng: 8 },
            { lat: 34, lng: 8.01 },
            { lat: 34.01, lng: 8 },
          ],
        },
        snapshot: async () =>
          JSON.stringify((await q("select id from core.zones where name = $1", [name])).rows),
      };
    },
  },
  updateZone: {
    success: 200,
    prepare: async () => {
      const name = `Zone ${randomUUID()}`;
      const { id } = (
        await q(
          "insert into core.zones (name, name_ar, name_en, governorate, active) values ($1, $1, $1, 'Tunis', false) returning id",
          [name],
        )
      ).rows[0] as { id: string };
      return {
        method: "PATCH",
        url: `/v1/zones/${id}`,
        body: { name_en: `Renamed ${id}` },
        snapshot: async () =>
          JSON.stringify((await q("select name_en from core.zones where id = $1", [id])).rows),
      };
    },
  },
  listDevices: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/devices" }) },
  deleteDevice: {
    success: 204,
    prepare: async (actor) => {
      // A driver removes their own phone (cahier p.60); everyone else removes a driver's.
      const own = actor.role === "driver" ? await driverActor() : undefined;
      const device = own ? own.device : (await driverPhone()).device;
      return {
        method: "DELETE",
        url: `/v1/devices/${device}`,
        cookie: own?.cookie,
        snapshot: async () =>
          JSON.stringify(
            (
              await q("select removed_at is null as live from core.driver_devices where id = $1", [
                device,
              ])
            ).rows,
          ),
      };
    },
  },

  // ---- claims (EX10: a customer's own; DR21: staff open and answer them too, on any order) ----
  createTicket: {
    success: 201,
    prepare: async (actor) => {
      const order = await newOrder(ownerOf(actor));
      return {
        method: "POST",
        url: "/v1/tickets",
        body: {
          order_code: order.tracking_number,
          category: "damage",
          found_on: tunisToday(),
          message: "Le colis est arrivé abîmé.",
        },
        key: randomUUID(),
        snapshot: async () => String((await q("select count(*) as n from core.tickets")).rows[0].n),
      };
    },
  },
  listInvoices: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/invoices" }) },
  getInvoice: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/invoices/${actor.role === "merchant" ? shared.merchantInvoice : shared.individualInvoice}`,
    }),
  },
  // RA17 (DR02): the totals above the list.
  getInvoiceTotals: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/invoice-totals" }),
  },
  // MER2 (DR25): the monthly drafts.
  listInvoiceDrafts: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/invoice-drafts" }),
  },
  getInvoiceDraft: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/invoice-drafts/${await newDraft()}` }),
  },
  issueInvoiceDraft: {
    success: 200,
    prepare: async () => {
      const id = await newDraft();
      return {
        method: "POST",
        url: `/v1/invoice-drafts/${id}/issue`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from gestion.invoice_drafts where id = $1", [id])).rows[0].status,
      };
    },
  },
  // INV7 (ESP-05): the PDFs of the shared invoice of the caller's side.
  getInvoicePdf: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/invoices/${actor.role === "merchant" ? shared.merchantInvoice : shared.individualInvoice}/pdf`,
    }),
  },
  getInvoiceReceipt: {
    success: 200,
    prepare: async (actor) => {
      // A receipt needs a payment: a fresh invoice, so the shared ones stay unpaid.
      const invoice = await newInvoice(ownerOf(actor));
      await q(
        `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
         values ($1, 1000, 'cash', 'R-FAKE-3', current_date, 'manual', $2, now())`,
        [invoice, actors.accountant!.id],
      );
      return { method: "GET", url: `/v1/invoices/${invoice}/receipt` };
    },
  },
  getCreditNotePdf: {
    success: 200,
    prepare: async (actor) => {
      const invoice = actor.role === "merchant" ? shared.merchantInvoice : shared.individualInvoice;
      const note = (
        await q(
          `insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at)
           values ($1, 1, 'erreur de tarif', $2, now()) returning id`,
          [invoice, actors.customer_service!.id],
        )
      ).rows[0].id as string;
      await q(
        "update gestion.credit_notes set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
        [note, actors.operations!.id],
      );
      await q(
        `update gestion.credit_notes set status = 'issued', issued_by = $2, issued_at = now(), number = 'AV-2025-' || lpad((floor(random() * 9000000) + 1000000)::text, 7, '0') where id = $1`,
        [note, actors.admin!.id],
      );
      return { method: "GET", url: `/v1/credit-notes/${note}/pdf` };
    },
  },
  // INV3 (DR26): the accountant enters, lists and cancels payments; every other role is refused before anything is written.
  createPayment: {
    success: 201,
    prepare: async () => {
      const invoice = await newInvoice(actors.individual!);
      return {
        method: "POST",
        url: "/v1/payments",
        body: {
          invoice_id: invoice,
          amount_millimes: 1000,
          method: "transfer",
          reference: "VIR-FAKE-1",
          paid_on: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
        },
        key: randomUUID(),
        snapshot: async () =>
          String((await q("select count(*) as n from gestion.payments")).rows[0].n),
      };
    },
  },
  listPayments: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/payments" }) },
  // FIN-11 (DR26): the bank statements; every other role is refused before anything is written.
  listBankStatements: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/bank-statements" }),
  },
  importBankStatement: {
    success: 201,
    prepare: async () => ({
      method: "POST",
      url: "/v1/bank-statements",
      body: {
        account: "Compte matrice",
        file_name: "releve.csv",
        content: `t;${randomUUID()}\n01/12/2025;VIREMENT TEST;1,000`,
        columns: {
          delimiter: ";",
          first_row: 2,
          date: 0,
          date_format: "dmy",
          decimal: ",",
          label: 1,
          reference: null,
          amount: { kind: "signed", column: 2 },
        },
      },
      key: randomUUID(),
      snapshot: statementCount,
    }),
  },
  removeBankStatement: {
    success: 204,
    prepare: async () => {
      const { statement } = await newBankLine();
      return {
        method: "DELETE",
        url: `/v1/bank-statements/${statement}`,
        snapshot: statementCount,
      };
    },
  },
  listBankLines: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/bank-lines" }) },
  listBankLineCandidates: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: `/v1/bank-lines/${(await newBankLine()).line}/candidates`,
    }),
  },
  matchBankLine: {
    success: 200,
    prepare: async () => {
      const { line } = await newBankLine();
      // a transfer of the line's amount (`newPayment` is cash, which is never matched)
      const payment = (
        await q(
          `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
           values ($1, 1000, 'transfer', 'VIR-FAKE-3', current_date, 'manual', $2, now()) returning id`,
          [await newInvoice(actors.individual!), actors.accountant!.id],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/bank-lines/${line}/match`,
        body: { payment_ids: [payment] },
        key: randomUUID(),
        snapshot: lineSnapshot(line),
      };
    },
  },
  setAsideBankLine: {
    success: 200,
    prepare: async () => {
      const { line } = await newBankLine();
      return {
        method: "POST",
        url: `/v1/bank-lines/${line}/set-aside`,
        body: { reason: "Intérêts" },
        key: randomUUID(),
        snapshot: lineSnapshot(line),
      };
    },
  },
  reopenBankLine: {
    success: 200,
    prepare: async () => {
      const { line } = await newBankLine(true);
      return {
        method: "POST",
        url: `/v1/bank-lines/${line}/reopen`,
        key: randomUUID(),
        snapshot: lineSnapshot(line),
      };
    },
  },
  // INV6 (FIN-09): the accountant export holds payments and refunds, so only the accountant reads it.
  exportAccounting: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/accounting-export?kind=payments&from=2026-12-01&to=2026-12-31",
    }),
  },
  // XA10 (GES-05): the trial balance and the month closing of screen A24.
  getAccountingBalance: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/accounting-balance?from=2026-12-01&to=2026-12-31",
    }),
  },
  listAccountingMonths: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/accounting-months" }),
  },
  closeAccountingMonth: {
    success: 200,
    prepare: async () => {
      // A month long past: what the other operations write is dated today or yesterday and stays in an open month.
      if (!(await q("select 1 from gestion.invoices where issued_at < '2020-01-01'")).rowCount) {
        const invoice = await newInvoice(actors.individual!);
        await q("begin");
        await q("set local session_replication_role = replica");
        await q("update gestion.invoices set issued_at = '2019-01-15T10:00:00Z' where id = $1", [
          invoice,
        ]);
        await q("commit");
      }
      const month = (await q("select to_char(gestion.accounting_next_month(), 'YYYY-MM') as m"))
        .rows[0].m as string;
      return {
        method: "POST",
        url: `/v1/accounting-months/${month}/close`,
        body: { bank_checked: true },
        snapshot: async () =>
          String((await q("select count(*) as n from gestion.accounting_closings")).rows[0].n),
      };
    },
  },
  // XA9 (GES-05): the journals and the ledger of screen A24.
  getAccountingJournal: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/accounting-journal?from=2026-12-01&to=2026-12-31",
    }),
  },
  getAccountingLedger: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/accounting-ledger?account=customers&from=2026-12-01&to=2026-12-31",
    }),
  },
  // BO-01 (DR02): the money of the dashboard.
  getDashboardMoney: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/dashboard/money" }),
  },
  // BOR10 (GES-04): the indicators of screen A30.
  getIndicators: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/indicators?month=2025-01" }),
  },
  // QB1 (GES-08): the same month by delivery zone and offer.
  getIndicatorsBreakdown: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/indicators/breakdown?month=2025-01" }),
  },
  // BOR9 (BO-17): the orders report.
  getOrdersReport: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/reports/orders?from=2026-12-01&to=2026-12-31",
    }),
  },
  // XB3 (BO-17): the drivers and delays reports.
  getDriversReport: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/reports/drivers?from=2026-12-01&to=2026-12-31",
    }),
  },
  getDelaysReport: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/reports/delays?from=2026-12-01&to=2026-12-31",
    }),
  },
  getResultsReport: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/reports/results?from=2026-12-01&to=2026-12-31",
    }),
  },
  // XB4 (BO-17): the customers and satisfaction reports, and the report on screen as a PDF.
  getCustomersReport: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/reports/customers?from=2026-12-01&to=2026-12-31",
    }),
  },
  getSatisfactionReport: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/reports/satisfaction?from=2026-12-01&to=2026-12-31",
    }),
  },
  createReportPdf: {
    success: 200,
    prepare: async () => ({
      method: "POST",
      url: "/v1/reports/pdf",
      body: {
        report: "orders",
        lang: "fr",
        from: "2026-12-01",
        to: "2026-12-31",
        generated_at: "2026-12-15T11:00:00.000Z",
        tables: [
          {
            title: "Zones",
            columns: [
              { label: "Zone", numeric: false },
              { label: "Commandes", numeric: true },
            ],
            rows: [["Alpha", "1"]],
          },
        ],
        note: "",
      },
    }),
  },
  cancelPayment: {
    success: 200,
    prepare: async () => {
      const invoice = await newInvoice(actors.individual!);
      const payment = (
        await q(
          `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
           values ($1, 1000, 'cash', 'R-FAKE-1', current_date, 'manual', $2, now()) returning id`,
          [invoice, actors.accountant!.id],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/payments/${payment}/cancel`,
        body: { reason: "Erreur de saisie" },
        key: randomUUID(),
        snapshot: async () =>
          JSON.stringify(
            (
              await q("select canceled_at is null as valid from gestion.payments where id = $1", [
                payment,
              ])
            ).rows,
          ),
      };
    },
  },
  // ZA1: the refunds of one invoice, the accountant's alone.
  listInvoiceRefunds: {
    success: 200,
    prepare: async () => {
      const invoice = await newInvoice(actors.individual!);
      return { method: "GET", url: `/v1/invoices/${invoice}/refunds` };
    },
  },
  // INV4 (DR26): the accountant refunds money against an issued credit note; every other role is refused before anything is written.
  createRefund: {
    success: 201,
    prepare: async () => {
      const invoice = await newInvoice(actors.individual!);
      const total = Number(
        (await q("select total_millimes as t from gestion.invoices where id = $1", [invoice]))
          .rows[0].t,
      );
      await q(
        `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
         values ($1, $2, 'cash', 'R-FAKE-2', current_date, 'manual', $3, now())`,
        [invoice, total, actors.accountant!.id],
      );
      const note = (
        await q(
          `insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at)
           values ($1, 1, 'erreur de tarif', $2, now()) returning id`,
          [invoice, actors.customer_service!.id],
        )
      ).rows[0].id as string;
      await q(
        "update gestion.credit_notes set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
        [note, actors.operations!.id],
      );
      await q(
        `update gestion.credit_notes set status = 'issued', issued_by = $2, issued_at = now(), number = 'AV-2026-' || lpad((floor(random() * 9000000) + 1000000)::text, 7, '0') where id = $1`,
        [note, actors.admin!.id],
      );
      return {
        method: "POST",
        url: "/v1/refunds",
        body: {
          credit_note_id: note,
          amount_millimes: 1,
          method: "transfer",
          reference: "VIR-FAKE-9",
          refunded_on: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
        },
        key: randomUUID(),
        snapshot: async () =>
          String((await q("select count(*) as n from gestion.refunds")).rows[0].n),
      };
    },
  },
  // INV5 (DR26): the proof of a payment, attached and read by the accountant only.
  uploadPaymentProof: {
    success: 201,
    prepare: async () => {
      const payment = await newPayment();
      const form = multipartForm({}, [
        {
          filename: "justificatif.pdf",
          type: "application/pdf",
          bytes: SAMPLES["application/pdf"],
        },
      ]);
      return {
        method: "POST",
        url: `/v1/payments/${payment}/proof`,
        body: form.payload,
        headers: form.headers,
        key: randomUUID(),
        snapshot: async () =>
          String(
            (
              await q("select count(*) as n from gestion.payment_proofs where payment_id = $1", [
                payment,
              ])
            ).rows[0].n,
          ),
      };
    },
  },
  getPaymentProof: {
    success: 200,
    prepare: async () => {
      const payment = await newPayment();
      const key = proofFiles.newKey("payment-proofs");
      await proofFiles.put(key, SAMPLES["application/pdf"], "application/pdf");
      await q(
        `insert into gestion.payment_proofs (payment_id, file_key, content_type, size_bytes, uploaded_at, uploaded_by)
         values ($1, $2, 'application/pdf', $3, now(), $4)`,
        [payment, key, SAMPLES["application/pdf"].length, actors.accountant!.id],
      );
      return { method: "GET", url: `/v1/payments/${payment}/proof` };
    },
  },
  // INV5 (DR25): the list of the credit notes, for the five staff roles of the invoices.
  listCreditNotes: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/credit-notes" }),
  },
  // INV2: a credit note made by other people each time (the three steps are three different persons, CC1), inserted by the owner.
  proposeCreditNote: {
    success: 201,
    prepare: async () => ({
      method: "POST",
      url: "/v1/credit-notes",
      key: randomUUID(),
      body: { invoice_id: shared.individualInvoice, total_millimes: 1, reason: "erreur de tarif" },
      snapshot: async () =>
        String(
          (
            await q("select count(*) as n from gestion.credit_notes where invoice_id = $1", [
              shared.individualInvoice,
            ])
          ).rows[0].n,
        ),
    }),
  },
  approveCreditNote: {
    success: 200,
    prepare: async () => {
      const id = await newCreditNote("proposed");
      return {
        method: "POST",
        url: `/v1/credit-notes/${id}/approve`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from gestion.credit_notes where id = $1", [id])).rows[0].status,
      };
    },
  },
  issueCreditNote: {
    success: 200,
    prepare: async () => {
      const id = await newCreditNote("approved");
      return {
        method: "POST",
        url: `/v1/credit-notes/${id}/issue`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from gestion.credit_notes where id = $1", [id])).rows[0].status,
      };
    },
  },
  resendCreditNote: {
    success: 200,
    prepare: async () => {
      const id = await newCreditNote("rejected");
      return {
        method: "POST",
        url: `/v1/credit-notes/${id}/resend`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from gestion.ttn_submissions where credit_note_id = $1", [id]))
            .rows[0].status,
      };
    },
  },
  // MER4 (DR30, EX11): the merchant reads the payout of its own company; a fresh company for each write.
  listCodPayouts: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/cod-payouts" }),
  },
  // MER9 (DR30, DR12): the balance of a Tuesday; the companies, merchant A's for the page.
  getCodBalance: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/cod-balance?payout_on=2026-12-15" }),
  },
  // BOR7 (DR12, DR13): the customer records; merchant A's company for the page and the change.
  listCustomerRecords: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/customer-records" }),
  },
  getCustomerRecord: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: `/v1/customer-records/${actors.merchant!.company}`,
    }),
  },
  createCustomerRecord: {
    success: 201,
    prepare: async () => {
      seq += 1;
      return {
        method: "POST",
        url: "/v1/customer-records",
        body: {
          kind: "individual",
          name: "Client Matrice",
          phone: `+2162366${String(1000 + seq)}`,
        },
        snapshot: async () =>
          String((await q("select count(*) as n from core.accounts")).rows[0].n),
      };
    },
  },
  updateCustomerRecord: {
    success: 200,
    prepare: async () => {
      const id = actors.merchant!.company!;
      seq += 1;
      return {
        method: "PATCH",
        url: `/v1/customer-records/${id}`,
        body: { name: `Boutique Matrice ${seq}` },
        snapshot: async () =>
          (await q("select legal_name from core.companies where id = $1", [id])).rows[0].legal_name,
      };
    },
  },
  suspendCustomerRecord: {
    success: 200,
    prepare: async () => {
      seq += 1;
      const id = String(
        (
          await q(
            `insert into core.accounts (kind, role, full_name, suspended_at, suspension_reason)
               values ('customer', 'individual', 'Client Matrice', null, null) returning id`,
          )
        ).rows[0].id,
      );
      return {
        method: "POST",
        url: `/v1/customer-records/${id}/suspend`,
        body: { reason: `Motif matrice ${seq}` },
        snapshot: async () =>
          String(
            (await q("select suspended_at from core.accounts where id = $1", [id])).rows[0]
              .suspended_at,
          ),
      };
    },
  },
  closeFormerMember: {
    success: 200,
    prepare: async () => {
      seq += 1;
      const company = actors.merchant!.company!;
      const id = String(
        (
          await q(
            `insert into core.accounts (kind, role, full_name, phone_e164)
               values ('merchant', 'merchant', 'Membre Matrice', $1) returning id`,
            [`+2162367${String(1000 + seq)}`],
          )
        ).rows[0].id,
      );
      await q(
        "insert into core.company_members (company_id, account_id, role, removed_at) values ($1, $2, 'user', now())",
        [company, id],
      );
      return {
        method: "POST",
        url: `/v1/customer-records/${company}/former-members/${id}/close`,
        snapshot: async () =>
          String((await q("select status from core.accounts where id = $1", [id])).rows[0].status),
      };
    },
  },
  reopenCustomerRecord: {
    success: 200,
    prepare: async () => {
      seq += 1;
      const id = String(
        (
          await q(
            `insert into core.accounts (kind, role, full_name, suspended_at, suspension_reason)
               values ('customer', 'individual', 'Client Matrice', now(), 'Motif') returning id`,
          )
        ).rows[0].id,
      );
      return {
        method: "POST",
        url: `/v1/customer-records/${id}/reopen`,
        body: { reason: `Motif matrice ${seq}` },
        snapshot: async () =>
          String(
            (await q("select suspended_at from core.accounts where id = $1", [id])).rows[0]
              .suspended_at,
          ),
      };
    },
  },
  listCompanies: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/companies" }),
  },
  listAuditEvents: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/audit-events" }),
  },
  getAuditIntegrity: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/audit-events/integrity" }),
  },
  listAuditFilters: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/audit-events/filters?from=2026-12-01&to=2026-12-31",
    }),
  },
  getCompany: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/companies/${actors.merchant!.company}` }),
  },
  getCodPayout: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/cod-payouts/${await newPayout(actor.role === "merchant" ? actor.company : undefined)}`,
    }),
  },
  getCodPayoutPdf: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/cod-payouts/${await newPayout(actor.role === "merchant" ? actor.company : undefined)}/pdf`,
    }),
  },
  // PRO-01: the merchant's own company, named by the session.
  getMyCompany: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/me/company" }),
  },
  // WA2 (PRO-01, FIN-01): the merchant's own company too.
  updateMyCompany: {
    success: 200,
    prepare: async () => {
      seq += 1;
      return {
        method: "PATCH",
        url: "/v1/me/company",
        body: { tax_number: `${seq}A`, billing_address: `Rue Matrice ${seq}` },
        snapshot: async () =>
          JSON.stringify(
            (
              await q("select tax_number, billing_address_id from core.companies where id = $1", [
                actors.merchant!.company!,
              ])
            ).rows[0],
          ),
      };
    },
  },
  // MER7 (EX11): the merchant's own company, named by the session.
  getMerchantDashboard: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/me/merchant-dashboard" }),
  },
  // PRO-09 (EX11): the merchant's own company, named by the session.
  getReturnsAnalysis: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: "/v1/me/returns-analysis?from=2026-12-01&to=2026-12-31",
    }),
  },
  createCodPayout: {
    success: 201,
    prepare: async () => {
      const company = await newCodCompany();
      return {
        method: "POST",
        url: "/v1/cod-payouts",
        key: randomUUID(),
        body: { company_id: company, payout_on: "2026-12-15" },
        snapshot: async () =>
          String(
            (
              await q("select count(*) as n from gestion.cod_payouts where company_id = $1", [
                company,
              ])
            ).rows[0].n,
          ),
      };
    },
  },
  transferCodPayout: {
    success: 200,
    prepare: async () => {
      const id = await newPayout();
      // A transfer is not dated before the payout's own Tuesday.
      const day = (
        await q("select payout_on::text as d from gestion.cod_payouts where id = $1", [id])
      ).rows[0].d as string;
      return {
        method: "POST",
        url: `/v1/cod-payouts/${id}/transfer`,
        key: randomUUID(),
        body: { reference: "VIR-MATRICE", transferred_on: day },
        snapshot: async () =>
          (await q("select status from gestion.cod_payouts where id = $1", [id])).rows[0].status,
      };
    },
  },
  // MER1 (DR14-DR16, R104): a fresh company each time; the draft to approve is inserted by the owner.
  listContracts: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/contracts" }) },
  // MER3 (DR14, R211): a merchant reads its own, staff name a company (merchant A's).
  getCreditBalance: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url:
        actor.role === "merchant"
          ? "/v1/credit-balance"
          : `/v1/credit-balance?company_id=${actors.merchant!.company}`,
    }),
  },
  createContract: {
    success: 201,
    prepare: async () => {
      const co = (
        await q("insert into core.companies (legal_name) values ('Boutique Matrice') returning id")
      ).rows[0].id as string;
      return {
        method: "POST",
        url: "/v1/contracts",
        key: randomUUID(),
        body: {
          company_id: co,
          credit_limit_millimes: 0,
          payment_terms_days: 30,
          cod_cycle: "weekly",
        },
        snapshot: async () =>
          String(
            (await q("select count(*) as n from core.contracts where company_id = $1", [co]))
              .rows[0].n,
          ),
      };
    },
  },
  approveContract: {
    success: 200,
    prepare: async (actor) => {
      const co = (
        await q("insert into core.companies (legal_name) values ('Boutique Matrice') returning id")
      ).rows[0].id as string;
      const id = (
        await q(
          "insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by) values ($1, 0, 30, 'weekly', $2) returning id",
          [co, actor.id],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/contracts/${id}/approve`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from core.contracts where id = $1", [id])).rows[0].status,
      };
    },
  },
  listPriceLists: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/price-lists" }),
  },
  createPriceList: {
    success: 201,
    prepare: async () => {
      const count = async () =>
        String((await q("select count(*) as n from core.price_lists")).rows[0].n);
      return {
        method: "POST",
        url: "/v1/price-lists",
        key: randomUUID(),
        body: {
          effective_on: "2099-01-01",
          prices: [
            { service: "standard", zone_id: null, base_millimes: 1, packaging_millimes: null },
          ],
        },
        snapshot: count,
      };
    },
  },
  approvePriceList: {
    success: 200,
    prepare: async (actor) => {
      // Never the author (CC4): the draft is someone else's.
      const author = (
        await q(
          "insert into core.accounts (kind, role, full_name) values ('staff', 'operations', 'Grille Matrice') returning id",
        )
      ).rows[0].id as string;
      expect(author).not.toBe(actor.id);
      const id = (
        await q(
          `insert into core.price_lists (version, effective_on, created_by)
             select coalesce(max(version), 0) + 1, '2099-01-01', $1 from core.price_lists where contract_id is null returning id`,
          [author],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/price-lists/${id}/approve`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from core.price_lists where id = $1", [id])).rows[0].status,
      };
    },
  },
  listMerchantQuotes: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/merchant-quotes" }),
  },
  getMerchantQuote: {
    success: 200,
    prepare: async () => {
      const id = await newMerchantQuote("draft");
      return { method: "GET", url: `/v1/merchant-quotes/${id}` };
    },
  },
  getMerchantQuotePdf: {
    success: 200,
    prepare: async () => {
      const id = await newMerchantQuote("approved");
      return { method: "GET", url: `/v1/merchant-quotes/${id}/pdf` };
    },
  },
  createMerchantQuote: {
    success: 201,
    prepare: async () => ({
      method: "POST",
      url: "/v1/merchant-quotes",
      key: randomUUID(),
      body: {
        shop: "Boutique Matrice",
        phone: "+21620999001",
        email: null,
        valid_until: "2099-01-01",
        terms: {
          credit_limit_millimes: 1,
          payment_terms_days: 30,
          cod_cycle: "weekly",
          cod_offsets_overdue: false,
        },
        prices: [
          { service: "standard", zone_id: null, base_millimes: 1, packaging_millimes: null },
        ],
        fees: {
          distance_millimes: null,
          weight_included_g: null,
          weight_per_kg_millimes: null,
          fragile_millimes: null,
        },
      },
      snapshot: async () =>
        String((await q("select count(*) as n from core.merchant_quotes")).rows[0].n),
    }),
  },
  approveMerchantQuote: {
    success: 200,
    prepare: async () => merchantQuoteStep("draft", "approve"),
  },
  closeMerchantQuote: {
    success: 200,
    prepare: async () => merchantQuoteStep("approved", "close", { outcome: "accepted" }),
  },
  contractMerchantQuote: {
    success: 200,
    prepare: async () => {
      const company = (
        await q("insert into core.companies (legal_name) values ('Devis Matrice') returning id")
      ).rows[0].id as string;
      return merchantQuoteStep("accepted", "contract", {
        company_id: company,
        effective_on: "2099-01-01",
      });
    },
  },
  listPromoCodes: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/promo-codes" }),
  },
  createPromoCode: {
    success: 201,
    prepare: async () => {
      const count = async () =>
        String((await q("select count(*) as n from core.promo_codes")).rows[0].n);
      return {
        method: "POST",
        url: "/v1/promo-codes",
        key: randomUUID(),
        body: {
          code: `MATRICE-${randomUUID().slice(0, 8)}`,
          kind: "amount",
          amount_millimes: 1,
          starts_on: "2099-01-01",
          ends_on: "2099-01-31",
          max_uses: 1,
          max_uses_per_customer: 1,
        },
        snapshot: count,
      };
    },
  },
  approvePromoCode: {
    success: 200,
    prepare: async (actor) => {
      // Never the author (CC4): the draft is someone else's.
      const author = (
        await q(
          "insert into core.accounts (kind, role, full_name) values ('staff', 'operations', 'Code Matrice') returning id",
        )
      ).rows[0].id as string;
      expect(author).not.toBe(actor.id);
      const id = (
        await q(
          `insert into core.promo_codes (code, kind, amount_millimes, starts_on, ends_on, max_uses, max_uses_per_customer, created_by)
             values ($2, 'amount', 1, '2099-01-01', '2099-01-31', 1, 1, $1) returning id`,
          [author, `MATRICE-${randomUUID().slice(0, 8).toUpperCase()}`],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/promo-codes/${id}/approve`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from core.promo_codes where id = $1", [id])).rows[0].status,
      };
    },
  },
  listSurcharges: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/surcharges" }),
  },
  // Switching off the night surcharge, on with equal hours: it is in no price, so the other operations see no change of amount.
  updateSurcharge: {
    success: 200,
    prepare: async () => {
      await q(
        `update core.pricing_settings set night_surcharge_millimes = 1, night_ceiling_millimes = 1, night_start_hour = 0,
           night_end_hour = 0, night_active = true`,
      );
      return {
        method: "PATCH",
        url: "/v1/surcharges/night",
        body: { active: false },
        snapshot: async () =>
          (await q("select night_active from core.pricing_settings")).rows[0].night_active,
      };
    },
  },
  // ---- the staff accounts (ADM5, DR33, DR34) ----------------------------------------------------------------------------------------
  listStaffUsers: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/users" }) },
  createStaffUser: {
    success: 201,
    prepare: async () => {
      seq += 1;
      return {
        method: "POST",
        url: "/v1/users",
        body: { name: "Recrue Matrice", email: `recrue${seq}@fastgo.example`, role: "agent" },
        snapshot: async () =>
          String((await q("select count(*) as n from core.accounts")).rows[0].n),
      };
    },
  },
  updateStaffUser: {
    success: 200,
    prepare: async () => {
      const id = await invitedStaff();
      return {
        method: "PATCH",
        url: `/v1/users/${id}`,
        body: { name: "Nom Matrice" },
        snapshot: async () =>
          (await q("select full_name from core.accounts where id = $1", [id])).rows[0].full_name,
      };
    },
  },
  resendStaffInvitation: {
    success: 200,
    prepare: async () => {
      const id = await invitedStaff();
      return {
        method: "POST",
        url: `/v1/users/${id}/invitation`,
        snapshot: async () =>
          String(
            (
              await q("select count(*) as n from core.staff_invitations where account_id = $1", [
                id,
              ])
            ).rows[0].n,
          ),
      };
    },
  },
  listRoleChanges: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/role-changes" }),
  },
  approveRoleChange: {
    success: 200,
    prepare: async () => {
      // Never the requester nor the person it is for (CC3).
      const [asker, target] = [await invitedStaff(), await invitedStaff()];
      const id = (
        await q(
          `insert into gestion.role_changes (account_id, role_before, role_after, opens_account, requested_by, requested_at)
           values ($1, 'agent', 'accountant', false, $2, now()) returning id`,
          [target, asker],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/role-changes/${id}/approve`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from gestion.role_changes where id = $1", [id])).rows[0].status,
      };
    },
  },
  refuseRoleChange: {
    success: 200,
    prepare: async () => {
      // Never the requester nor the person it is for (CC3).
      const [asker, target] = [await invitedStaff(), await invitedStaff()];
      const id = (
        await q(
          `insert into gestion.role_changes (account_id, role_before, role_after, opens_account, requested_by, requested_at)
           values ($1, 'agent', 'accountant', false, $2, now()) returning id`,
          [target, asker],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/role-changes/${id}/refuse`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from gestion.role_changes where id = $1", [id])).rows[0].status,
      };
    },
  },
  listSettings: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/settings" }) },
  listSettingChanges: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/setting-changes" }),
  },
  createSettingChange: {
    success: 201,
    prepare: async () => ({
      method: "POST",
      url: "/v1/setting-changes",
      key: randomUUID(),
      // Never the value in force (422): one hour more.
      body: {
        setting: "driver_alerts_window_hours",
        value: Number(
          (await q("select driver_alerts_window_hours + 1 as v from core.pricing_settings")).rows[0]
            .v,
        ),
      },
      snapshot: async () =>
        String((await q("select count(*) as n from gestion.setting_changes")).rows[0].n),
    }),
  },
  approveSettingChange: {
    success: 200,
    prepare: async () => {
      // Never the author (CC3): the request is someone else's.
      const author = (
        await q(
          "insert into core.accounts (kind, role, full_name) values ('staff', 'admin', 'Reglage Matrice') returning id",
        )
      ).rows[0].id as string;
      const id = (
        await q(
          `insert into gestion.setting_changes (setting, value_before, value_after, requested_by)
           select 'driver_alerts_window_hours', driver_alerts_window_hours, driver_alerts_window_hours + 1, $1
             from core.pricing_settings returning id`,
          [author],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/setting-changes/${id}/approve`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from gestion.setting_changes where id = $1", [id])).rows[0]
            .status,
      };
    },
  },
  refuseSettingChange: {
    success: 200,
    prepare: async () => {
      const author = (
        await q(
          "insert into core.accounts (kind, role, full_name) values ('staff', 'admin', 'Refus Matrice') returning id",
        )
      ).rows[0].id as string;
      const id = (
        await q(
          `insert into gestion.setting_changes (setting, value_before, value_after, requested_by)
           select 'driver_alerts_window_hours', driver_alerts_window_hours, driver_alerts_window_hours + 1, $1
             from core.pricing_settings returning id`,
          [author],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/setting-changes/${id}/refuse`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from gestion.setting_changes where id = $1", [id])).rows[0]
            .status,
      };
    },
  },
  withdrawSettingChange: {
    success: 200,
    // Only the admin who asked withdraws: the request is the caller's own.
    prepare: async (actor) => {
      const id = (
        await q(
          `insert into gestion.setting_changes (setting, value_before, value_after, requested_by)
           select 'driver_alerts_window_hours', driver_alerts_window_hours, driver_alerts_window_hours + 1, $1
             from core.pricing_settings returning id`,
          [actor.id],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/setting-changes/${id}/withdraw`,
        key: randomUUID(),
        snapshot: async () =>
          (await q("select status from gestion.setting_changes where id = $1", [id])).rows[0]
            .status,
      };
    },
  },
  listTickets: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/tickets" }) },
  createTicketAttachment: {
    success: 201,
    prepare: async () => {
      const form = multipartForm({}, [
        { filename: "photo.png", type: "image/png", bytes: SAMPLES["image/png"] },
      ]);
      return {
        method: "POST",
        url: "/v1/ticket-attachments",
        body: form.payload,
        headers: form.headers,
        key: randomUUID(),
        snapshot: async () =>
          String((await q("select count(*) as n from core.claim_uploads")).rows[0].n),
      };
    },
  },
  getTicketAttachment: {
    success: 200,
    prepare: async (actor) => {
      const ref = actor.role === "merchant" ? shared.merchantTicket : shared.individualTicket;
      const key = proofFiles.newKey("claim");
      await proofFiles.put(key, SAMPLES["image/png"], "image/png");
      // A message with one file, inserted by the owner.
      const { rows } = await q(
        `with f as (
           insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at, file_name)
           values ($2, 'image/png', $3, $4, now(), 'photo.png') returning id),
         m as (
           insert into core.ticket_messages (ticket_id, author_id, body, author_kind)
           select t.id, t.opened_by, 'Photo.', 'client' from core.tickets t where t.ref = $1 returning id, ticket_id)
         insert into core.ticket_files (ticket_id, file_id, message_id, position)
         select m.ticket_id, f.id, m.id, 1 from m, f returning file_id`,
        [ref, key, SAMPLES["image/png"].length, "a".repeat(64)],
      );
      return { method: "GET", url: `/v1/tickets/${ref}/attachments/${rows[0].file_id}` };
    },
  },
  getTicket: {
    success: 200,
    prepare: async (actor) => ({
      method: "GET",
      url: `/v1/tickets/${actor.role === "merchant" ? shared.merchantTicket : shared.individualTicket}`,
    }),
  },
  createTicketMessage: {
    success: 201,
    prepare: async (actor) => {
      const ref = await newTicket(ownerOf(actor));
      return {
        method: "POST",
        url: `/v1/tickets/${ref}/messages`,
        body: { message: "Voici les photos." },
        key: randomUUID(),
        snapshot: () => ticketState(ref),
      };
    },
  },
  reopenTicket: {
    success: 200,
    prepare: async (actor) => {
      const ref = await newTicket(ownerOf(actor));
      // The back-office (#44) closes a claim; the superuser stands in, two days back.
      await q(
        `update core.tickets set created_at = now() - interval '3 days', status = 'resolved', closed_at = now() - interval '2 days', updated_at = now() - interval '2 days' where ref = $1`,
        [ref],
      );
      return {
        method: "POST",
        url: `/v1/tickets/${ref}/reopen`,
        snapshot: () => ticketState(ref),
      };
    },
  },

  // ---- claims as staff handle them (DR21, BO-12) ----
  listTicketQueue: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/tickets/queue" }),
  },
  getStaffTicket: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: `/v1/tickets/${shared.individualTicket}/staff-view`,
    }),
  },
  getTicketProofs: {
    success: 200,
    prepare: async () => ({
      method: "GET",
      url: `/v1/tickets/${shared.individualTicket}/proofs`,
    }),
  },
  getTicketProofImage: {
    success: 200,
    prepare: async () => {
      const image = await newImageProof(actors.individual!);
      const { rows } = await q(
        `insert into core.tickets (order_id, opened_by, category)
         select p.order_id, $2, 'damage' from core.proofs x join core.parcels p on p.id = x.parcel_id where x.id = $1 returning ref`,
        [image, actors.individual!.id],
      );
      return { method: "GET", url: `/v1/tickets/${rows[0].ref}/proofs/${image}/image` };
    },
  },
  listTicketAssignees: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/tickets/assignees" }),
  },
  updateTicket: {
    success: 200,
    prepare: async () => {
      const ref = await newTicket(actors.individual!);
      return {
        method: "PATCH",
        url: `/v1/tickets/${ref}`,
        body: { priority: "high" },
        snapshot: async () =>
          (await q("select priority from core.tickets where ref = $1", [ref])).rows[0].priority,
      };
    },
  },
  listTicketTemplates: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/ticket-templates" }),
  },
  createTicketTemplate: {
    success: 201,
    prepare: async () => ({
      method: "POST",
      url: "/v1/ticket-templates",
      body: { title: randomUUID(), body_fr: "Bonjour" },
      key: randomUUID(),
      snapshot: async () =>
        String((await q("select count(*) as n from gestion.ticket_templates")).rows[0].n),
    }),
  },
  updateTicketTemplate: {
    success: 200,
    prepare: async () => {
      const { id } = (
        await q(
          "insert into gestion.ticket_templates (title, body_fr, created_at, updated_at) values ($1, 'Bonjour', now(), now()) returning id",
          [randomUUID()],
        )
      ).rows[0] as { id: string };
      return {
        method: "PATCH",
        url: `/v1/ticket-templates/${id}`,
        body: { active: false },
        snapshot: async () =>
          String(
            (await q("select active from gestion.ticket_templates where id = $1", [id])).rows[0]
              .active,
          ),
      };
    },
  },

  // ---- dispatch and incidents (DR06, DR08, DR10, DR11) ----
  declareLoss: {
    success: 201,
    prepare: async () => {
      const { order, parcels } = await onTheRoad();
      return {
        method: "POST",
        url: `/v1/parcels/${parcels[0]}/loss-declarations`,
        body: { ...FROM_ROAD, reason: "introuvable" },
        snapshot: () => roadState(order),
      };
    },
  },
  validateLoss: {
    success: 200,
    prepare: async () => {
      const { order, parcels } = await onTheRoad();
      // Declared by an agent, so that Operations is another person (R1); the agent is refused on the validation itself (Ops D alone).
      const declared = await call("POST", `/v1/parcels/${parcels[0]}/loss-declarations`, {
        body: { ...FROM_ROAD, reason: "introuvable" },
        cookie: actors.agent!.cookie,
      });
      expect(declared.statusCode, JSON.stringify(declared.json())).toBe(201);
      return {
        method: "POST",
        url: `/v1/loss-declarations/${declared.json().id}/validate`,
        body: FROM_ROAD,
        snapshot: () => roadState(order),
      };
    },
  },
  retryParcel: {
    success: 200,
    prepare: async () => {
      const { order, parcels } = await onTheRoad();
      await q("update core.parcels set status = 'delivery_failed', attempts = 1 where id = $1", [
        parcels[0],
      ]);
      return {
        method: "POST",
        url: `/v1/parcels/${parcels[0]}/retry`,
        body: FAILED,
        snapshot: () => roadState(order),
      };
    },
  },
  foundParcel: {
    success: 200,
    prepare: async () => {
      const { order, parcels } = await onTheRoad();
      await q("update core.parcels set status = 'lost' where id = $1", [parcels[0]]);
      await q("update core.parcels set status = 'handed_over' where id = $1", [parcels[1]]);
      await q("update core.orders set status = 'partially_delivered' where id = $1", [order]);
      return {
        method: "POST",
        url: `/v1/parcels/${parcels[0]}/found`,
        body: { from: "lost" },
        snapshot: () => roadState(order),
      };
    },
  },
  returnParcel: {
    success: 200,
    prepare: async () => {
      const { order, parcels } = await onTheRoad();
      // R5: the status first (the trigger counts the move), then the count.
      await q("update core.parcels set status = 'delivery_failed' where id = $1", [parcels[0]]);
      await q("update core.parcels set attempts = 1 where id = $1", [parcels[0]]);
      return {
        method: "POST",
        url: `/v1/parcels/${parcels[0]}/return`,
        body: { ...FAILED, reason: "retour demandé" },
        snapshot: () => roadState(order),
      };
    },
  },
  // INV4 (DR10): a parcel on its way back is handed back; the snapshot proves a refused role changed nothing.
  handBackParcel: {
    success: 200,
    prepare: async () => {
      const { order, parcels } = await onTheRoad();
      await q("update core.parcels set status = 'returning' where id = $1", [parcels[0]]);
      return {
        method: "POST",
        url: `/v1/parcels/${parcels[0]}/hand-back`,
        body: { from: "returning", fault: "none" },
        snapshot: () => roadState(order),
      };
    },
  },
  // BOR6 (DR10): a picked up parcel arrives at the depot, and is weighed; the snapshot proves a refused role changed nothing.
  receiveParcel: {
    success: 200,
    prepare: async () => {
      const { order, parcels } = await onTheRoad();
      await q("update core.parcels set status = 'taken' where id = $1", [parcels[0]]);
      return {
        method: "POST",
        url: `/v1/parcels/${parcels[0]}/depot`,
        body: { from: "taken" },
        snapshot: () => roadState(order),
      };
    },
  },
  weighParcel: {
    success: 200,
    prepare: async () => {
      const { order, parcels } = await onTheRoad();
      await q("update core.parcels set status = 'taken' where id = $1", [parcels[0]]);
      return {
        method: "POST",
        url: `/v1/parcels/${parcels[0]}/weight`,
        body: { from: "taken", weight_g: 4200 },
        snapshot: async () =>
          JSON.stringify([
            await roadState(order),
            (await q("select weight_measured_g from core.parcels where id = $1", [parcels[0]]))
              .rows,
          ]),
      };
    },
  },
  // BOR6 (DR09): one parcel.
  getParcel: {
    success: 200,
    prepare: async () => {
      const { parcels } = await onTheRoad();
      return { method: "GET", url: `/v1/parcels/${parcels[0]}` };
    },
  },
  // BOR6 (DR07): the offers nobody answered.
  listDispatchOffers: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/dispatch/offers" }),
  },
  // BOR5 (DR10, R505): a failed pickup waits for its fee; the snapshot proves a refused role wrote nothing.
  decidePickupFee: {
    success: 200,
    prepare: async () => {
      const { order } = await onTheRoad();
      await q("update core.orders set status = 'pickup_failed' where id = $1", [order]);
      const mission = (
        await q(
          "insert into core.missions (order_id, kind, status, end_reason) values ($1, 'pickup', 'finished', 'pickupFailed') returning id",
          [order],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/failed-pickups/${mission}/fee`,
        body: { decision: "charge" },
        snapshot: async () =>
          JSON.stringify([
            await roadState(order),
            (await q("select * from core.pickup_fees where order_id = $1", [order])).rows,
          ]),
      };
    },
  },
  listFailedPickups: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/failed-pickups?fee=pending" }),
  },
  assignMission: {
    success: 201,
    prepare: async () => {
      const order = await confirmedOrder();
      await readyDriver(q, actors.driver!.id); // GH-290 R302: zones, papers and presence of the driver
      return {
        method: "POST",
        url: "/v1/dispatch/assignments",
        body: { order_id: order, driver_id: actors.driver!.id },
        key: randomUUID(),
        snapshot: () => roadState(order),
      };
    },
  },
  unassignMission: {
    success: 200,
    prepare: async () => {
      const order = await confirmedOrder();
      await readyDriver(q, actors.driver!.id);
      const assigned = await call("POST", "/v1/dispatch/assignments", {
        body: { order_id: order, driver_id: actors.driver!.id },
        cookie: actors.operations!.cookie,
        key: randomUUID(),
      });
      expect(assigned.statusCode, JSON.stringify(assigned.json())).toBe(201);
      return {
        method: "DELETE",
        url: `/v1/dispatch/assignments?mission_id=${assigned.json().mission_id}&from=proposed`,
        key: randomUUID(),
        snapshot: () => roadState(order),
      };
    },
  },
  // GH-293 (DR07, BO-06): the queue of the orders waiting for a driver, and (DR08 roles) the drivers judged for one of them.
  listDispatchQueue: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/dispatch/queue" }),
  },
  // BOR1 (DR07, BO-02): the live map.
  getDispatchMap: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/dispatch/map" }),
  },
  listDispatchZones: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/dispatch/zones" }),
  },
  // GH-230 slice 4 (DR09, BO-09): the queue of the undelivered parcels.
  listParcels: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/parcels?status=delivery_failed" }),
  },
  listDispatchDrivers: {
    success: 200,
    prepare: async () => {
      const order = await confirmedOrder();
      return { method: "GET", url: `/v1/dispatch/drivers?order_id=${order}` };
    },
  },
  listDispatchChoices: {
    success: 200,
    prepare: async () => {
      const order = await confirmedOrder();
      return { method: "GET", url: `/v1/dispatch/choices?order_id=${order}` };
    },
  },
  // BO-15 (ZA6): the pause of automatic dispatch; there is something to pause only when the setting is on.
  pauseAutoDispatch: {
    success: 200,
    prepare: async () => {
      await q("delete from core.auto_dispatch_pauses");
      await q("update core.pricing_settings set auto_dispatch_lead_minutes = 60");
      return {
        method: "POST",
        url: "/v1/dispatch/pauses",
        snapshot: () => pauseState(),
      };
    },
  },
  resumeAutoDispatch: {
    success: 204,
    prepare: async () => {
      await q("delete from core.auto_dispatch_pauses");
      const id = (
        await q(
          "insert into core.auto_dispatch_pauses (paused_at, paused_by) values (now(), $1) returning id",
          [actors.operations!.id],
        )
      ).rows[0].id as string;
      return {
        method: "DELETE",
        url: `/v1/dispatch/pauses/${id}`,
        snapshot: () => pauseState(),
      };
    },
  },
  // BO-15 (A07): the ordered rounds (DR07 reads, DR08 writes).
  listRounds: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/rounds" }),
  },
  getRound: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/rounds/${(await aRound()).id}` }),
  },
  listRoundDrivers: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/rounds/${(await aRound()).id}/drivers` }),
  },
  createRound: {
    success: 201,
    prepare: async () => {
      const order = await confirmedOrder();
      return {
        method: "POST",
        url: "/v1/rounds",
        body: { name: "Lac", start_at: hoursAhead(1), stops: [{ order_id: order, leg: "pickup" }] },
        key: randomUUID(),
        snapshot: () => roundState(order),
      };
    },
  },
  updateRound: {
    success: 200,
    prepare: async () => {
      const round = await aRound();
      return {
        method: "PUT",
        url: `/v1/rounds/${round.id}`,
        body: { name: "Marsa", start_at: round.startAt, stops: round.stops, revision: 1 },
        snapshot: () => roundState(round.order),
      };
    },
  },
  cancelRound: {
    success: 204,
    prepare: async () => {
      const round = await aRound();
      return {
        method: "DELETE",
        url: `/v1/rounds/${round.id}`,
        snapshot: () => roundState(round.order),
      };
    },
  },
  assignRound: {
    success: 200,
    prepare: async () => {
      const round = await aRound();
      await readyDriver(q, actors.driver!.id);
      return {
        method: "POST",
        url: `/v1/rounds/${round.id}/driver`,
        body: { driver_id: actors.driver!.id, revision: 1 },
        key: randomUUID(),
        snapshot: () => roundState(round.order),
      };
    },
  },
  // GES-09 (A07): the recurring rounds.
  listRecurringRounds: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/recurring-rounds" }),
  },
  listDueRecurringRounds: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/recurring-rounds/due" }),
  },
  listRecurringRoundMerchants: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/recurring-rounds/merchants" }),
  },
  createRecurringRound: {
    success: 201,
    prepare: async () => {
      const { name, body } = await recurringBody();
      return {
        method: "POST",
        url: "/v1/recurring-rounds",
        body,
        key: randomUUID(),
        snapshot: () => recurringState(name),
      };
    },
  },
  updateRecurringRound: {
    success: 200,
    prepare: async () => {
      const made = await aRecurringRound();
      return {
        method: "PUT",
        url: `/v1/recurring-rounds/${made.id}`,
        body: { ...made.body, start_time: "10:00", revision: 1 },
        snapshot: () => recurringState(made.name),
      };
    },
  },
  stopRecurringRound: {
    success: 204,
    prepare: async () => {
      const made = await aRecurringRound();
      return {
        method: "DELETE",
        url: `/v1/recurring-rounds/${made.id}`,
        snapshot: () => recurringState(made.name),
      };
    },
  },
  rescheduleOrder: {
    success: 200,
    prepare: async () => {
      const { order } = await onTheRoad();
      await q("update core.parcels set status = 'to_collect' where order_id = $1", [order]);
      await q(
        `update core.orders set status = 'pickup_failed', service = 'standard', pickup_slot_start = $2, pickup_slot_end = $3,
                delivery_slot_start = null, delivery_slot_end = null where id = $1`,
        [order, hoursAhead(-5), hoursAhead(-3)],
      );
      return {
        method: "POST",
        url: `/v1/orders/${order}/reschedule`,
        body: { from: "pickup_failed", slot: { start_at: hoursAhead(24), end_at: hoursAhead(26) } },
        snapshot: () => roadState(order),
      };
    },
  },

  // ---- the driver's own duty and missions (EX14, EX15) ----
  getDriverDuty: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/driver/duty" }) },
  setDriverDuty: {
    success: 200,
    prepare: async (actor) => {
      // A fresh driver for each call, so that going on duty is a write the refused roles can be checked against.
      const own = actor.role === "driver" ? await driverActor() : undefined;
      const target = own ?? (await driverActor());
      return {
        method: "PUT",
        url: "/v1/driver/duty",
        body: { on_duty: true },
        cookie: own?.cookie,
        snapshot: async () =>
          JSON.stringify(
            (
              await q("select on_duty, since from core.driver_duty where driver_id = $1", [
                target.id,
              ])
            ).rows,
          ),
      };
    },
  },
  // LIV-01: a driver changes the PIN of his own phone; a refused role writes nothing.
  changeDriverPin: {
    success: 204,
    prepare: async (actor) => {
      const own = actor.role === "driver" ? await driverActor() : undefined;
      const target = own ?? (await driverActor());
      return {
        method: "PUT",
        url: "/v1/driver/pin",
        body: { current_pin: PIN, new_pin: "7305" },
        cookie: own?.cookie,
        snapshot: async () =>
          JSON.stringify(
            (await q("select pin_hash from core.driver_devices where id = $1", [target.device]))
              .rows,
          ),
      };
    },
  },
  // GH-293 (EX16, LIV-02): a driver sends the position of his own phone; a refused role writes nothing.
  createPositions: {
    success: 200,
    prepare: async (actor) => {
      const own = actor.role === "driver" ? await driverActor() : undefined;
      const target = own ?? (await driverActor());
      // On duty since two hours ago: the point of a minute ago is recorded (off duty it would be ignored, and a refused role is told apart by the count).
      await q(
        `insert into core.driver_duty (driver_id, on_duty, since) values ($1, true, $2)
         on conflict (driver_id) do update set on_duty = true, since = excluded.since`,
        [target.id, new Date(clock.now - 2 * 3_600_000).toISOString()],
      );
      return {
        method: "POST",
        url: "/v1/positions",
        body: {
          items: [
            {
              event_id: randomUUID(),
              occurred_at: new Date(clock.now - 60_000).toISOString(),
              lat: 36.8065,
              lng: 10.1815,
              accuracy_m: 10,
            },
          ],
        },
        cookie: own?.cookie,
        snapshot: async () =>
          JSON.stringify(
            (
              await q("select count(*)::int as n from core.driver_positions where driver_id = $1", [
                target.id,
              ])
            ).rows,
          ),
      };
    },
  },
  listMissions: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/missions" }) },
  acceptMission: {
    success: 200,
    prepare: async (actor) => {
      const { d, mission } = await driverWithMission("proposed");
      return {
        method: "POST",
        url: `/v1/missions/${mission}/accept`,
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot: () => missionState(mission),
      };
    },
  },
  refuseMission: {
    success: 200,
    prepare: async (actor) => {
      const { d, mission } = await driverWithMission("proposed");
      return {
        method: "POST",
        url: `/v1/missions/${mission}/refuse`,
        body: { reason: "indisponible" },
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot: () => missionState(mission),
      };
    },
  },
  createMissionEvent: {
    success: 200,
    prepare: async (actor) => {
      const { d, mission } = await driverWithMission("accepted");
      return {
        method: "POST",
        url: `/v1/missions/${mission}/events`,
        body: {
          event_id: randomUUID(),
          occurred_at: new Date(clock.now).toISOString(),
          type: "arrived",
        },
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot: () => missionState(mission),
      };
    },
  },
  // LIV-10 (EX15): the photo of a failed pickup, on an accepted mission of the driver.
  createMissionPhoto: {
    success: 201,
    prepare: async (actor) => {
      const { d, mission } = await driverWithMission("accepted");
      const form = multipartForm({}, [
        { filename: "photo.jpg", type: "image/jpeg", bytes: SAMPLES["image/jpeg"] },
      ]);
      return {
        method: "POST",
        url: `/v1/missions/${mission}/photos`,
        body: form.payload,
        headers: form.headers,
        key: randomUUID(),
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot: async () =>
          String(
            (
              await q("select count(*) as n from core.mission_photos where mission_id = $1", [
                mission,
              ])
            ).rows[0].n,
          ),
      };
    },
  },

  // ---- the activity tracking (DR01) and the cash sessions (DR27 to DR29, EX17) ----
  getDashboard: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/dashboard" }) },
  listCashSessions: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/cash-sessions" }),
  },
  getCashSession: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/cash-sessions/${shared.cashSession}` }),
  },
  countCashSession: {
    success: 200,
    prepare: async () => {
      const { session } = await cashSession((await driverPhone()).driverId, "declared");
      return {
        method: "POST",
        url: `/v1/cash-sessions/${session}/count`,
        body: { counted_millimes: 5000 },
        key: randomUUID(),
        snapshot: () => sessionState(session),
      };
    },
  },
  resolveCashGap: {
    success: 200,
    prepare: async () => {
      const { session } = await cashSession((await driverPhone()).driverId, "gapPending");
      return {
        method: "POST",
        url: `/v1/cash-sessions/${session}/resolve`,
        body: { decision: "justified", reason: "écart expliqué" },
        key: randomUUID(),
        snapshot: () => sessionState(session),
      };
    },
  },
  declareCashHandover: {
    success: 200,
    prepare: (actor) => ownCashStep(actor, "open", "handover", { declared_millimes: 5000 }),
  },
  confirmCashCount: {
    success: 200,
    prepare: (actor) => ownCashStep(actor, "counted", "confirm", { agree: true }),
  },
  enterMissionCash: {
    success: 200,
    prepare: async (actor) => {
      const d = await driverActor();
      const { session, mission } = await collected(d.id);
      return {
        method: "POST",
        url: `/v1/missions/${mission}/cash`,
        body: { collected_millimes: 4000, reason: "paidLess" },
        key: randomUUID(),
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot: () => sessionState(session),
      };
    },
  },

  // GH-230 (LIV-06): the delivery proof. A delivery mission `arrived`, its parcel in transit, a code the test knows (the API's own HMAC).
  createParcelProof: {
    success: 200,
    prepare: async (actor) => {
      const { d, mission } = await driverWithMission("accepted");
      const { order_id: order } = (
        await q("select order_id from core.missions where id = $1", [mission])
      ).rows[0];
      await q(
        `update core.missions set kind = 'delivery', status = 'arrived', arrived_at = accepted_at + interval '1 minute' where id = $1`,
        [mission],
      );
      await q("update core.orders set status = 'in_transit' where id = $1", [order]);
      await q("update core.parcels set status = 'in_transit' where order_id = $1", [order]);
      const parcel = (await q("select id from core.parcels where order_id = $1", [order])).rows[0]
        .id as string;
      await q(
        `insert into core.delivery_codes (parcel_id, code_hash, expires_at) values ($1, $2, now() + interval '7 days')`,
        [parcel, new Keys(SECRET).mac("delivery-code", `${parcel}:4821`)],
      );
      return {
        method: "POST",
        url: `/v1/parcels/${parcel}/proofs`,
        body: {
          event_id: randomUUID(),
          occurred_at: new Date(clock.now).toISOString(),
          client_sent_at: new Date(clock.now).toISOString(),
          proof: { kind: "code", code: "4821", checked_offline: false, offline_failed_attempts: 0 },
        },
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot: async () =>
          JSON.stringify(
            (
              await q(
                `select p.status, c.failed_attempts, (select count(*) from core.proofs x where x.parcel_id = p.id) as proofs
                   from core.parcels p join core.delivery_codes c on c.parcel_id = p.id where p.id = $1`,
                [parcel],
              )
            ).rows,
          ),
      };
    },
  },

  // LIV-07: a driver asks for an agent (EX15), an agent validates (DR05). A COD level parcel of an arrived delivery mission.
  requestAgentValidation: {
    success: 200,
    prepare: async (actor) => {
      const { d, parcel, snapshot } = await agentParcel();
      return {
        method: "POST",
        url: `/v1/parcels/${parcel}/validation-requests`,
        cookie: actor.role === "driver" ? d.cookie : undefined,
        snapshot,
      };
    },
  },
  validateDelivery: {
    success: 200,
    prepare: async () => {
      const { parcel, mission, driver, snapshot } = await agentParcel();
      const request = (
        await q(
          `insert into core.agent_validations (parcel_id, mission_id, driver_id, requested_at) values ($1, $2, $3, now()) returning id`,
          [parcel, mission, driver],
        )
      ).rows[0].id as string;
      return {
        method: "POST",
        url: `/v1/parcels/${parcel}/delivery-validation`,
        body: { request_id: request },
        snapshot,
      };
    },
  },

  // ---- the team and the pickup points of a company (EX12): an admin of the company writes; the matrix's merchant is one ------------------
  listTeamMembers: { success: 200, prepare: async () => ({ method: "GET", url: "/v1/me/team" }) },
  inviteTeamMember: {
    success: 201,
    prepare: async () => {
      seq += 1;
      return {
        method: "POST",
        url: "/v1/me/team",
        body: { name: "Invite Test", phone: `+2162056${String(1000 + seq)}`, role: "user" },
        key: randomUUID(),
        snapshot: async () =>
          String((await q("select count(*) as n from core.team_invitations")).rows[0].n),
      };
    },
  },
  updateTeamMember: {
    success: 200,
    prepare: async () => {
      // the target starts as `admin`, so the allowed call changes it
      const target = await account("merchant", actors.merchant!.company);
      return {
        method: "PATCH",
        url: `/v1/me/team/${target.id}`,
        body: { role: "user" },
        snapshot: () => memberState(target.id),
      };
    },
  },
  removeTeamMember: {
    success: 204,
    prepare: async () => {
      const target = await account("merchant", actors.merchant!.company);
      return {
        method: "DELETE",
        url: `/v1/me/team/${target.id}`,
        snapshot: () => memberState(target.id),
      };
    },
  },
  listPickupPoints: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/me/pickup-points" }),
  },
  createPickupPoint: {
    success: 201,
    prepare: async () => ({
      method: "POST",
      url: "/v1/me/pickup-points",
      body: { label: "Entrepot", text: "3 Rue du Test" },
      snapshot: async () =>
        String(
          (await q("select count(*) as n from core.addresses where is_pickup_point")).rows[0].n,
        ),
    }),
  },
  updatePickupPoint: {
    success: 200,
    prepare: async () => {
      const id = await pickupPoint();
      return {
        method: "PATCH",
        url: `/v1/me/pickup-points/${id}`,
        body: { label: "Nouveau nom", text: "3 Rue du Test" },
        snapshot: () => pointState(id),
      };
    },
  },
  setDefaultPickupPoint: {
    success: 204,
    prepare: async () => {
      const id = await pickupPoint();
      return {
        method: "POST",
        url: `/v1/me/pickup-points/${id}/default`,
        snapshot: () => pointState(id),
      };
    },
  },
  deletePickupPoint: {
    success: 204,
    prepare: async () => {
      const id = await pickupPoint();
      return {
        method: "DELETE",
        url: `/v1/me/pickup-points/${id}`,
        snapshot: () => pointState(id),
      };
    },
  },
  // ---- the order import (EX08) ----
  createOrderImport: {
    success: 201,
    prepare: async () => {
      const form = importForm(false);
      return {
        method: "POST",
        url: "/v1/order-imports",
        body: form.payload,
        headers: form.headers,
        key: randomUUID(),
        snapshot: async () =>
          JSON.stringify(
            (
              await q(
                "select (select count(*) from core.order_imports) as i, (select count(*) from core.orders) as o",
              )
            ).rows,
          ),
      };
    },
  },
  getOrderImport: {
    success: 200,
    prepare: async () => ({ method: "GET", url: `/v1/order-imports/${shared.merchantImport}` }),
  },

  // ---- the public contact form (EX01): a visitor, and everyone signed in, send it ----
  getCaptchaChallenge: {
    success: 200,
    prepare: async () => ({ method: "GET", url: "/v1/captcha-challenges" }),
  },
  createContactRequest: {
    success: 201,
    prepare: async () => {
      seq += 1;
      const form = multipartForm({
        type: "claim",
        name: "Salma Test",
        phone: `+2162011${String(1000 + (seq % 9000))}`,
        email: "salma@example.tn",
        message: "Mon colis est arrivé abîmé.",
        altcha: await solvedCaptcha(),
      });
      return {
        method: "POST",
        url: "/v1/contact-requests",
        body: form.payload,
        headers: form.headers,
        key: randomUUID(),
      };
    },
  },
};

/** What the matrix expects of one role on one operation: the cahier's answer, or today's answer where a finding is known. */
type Expect = { outcome: "allow" | "deny"; finding?: string };
function expectation(operation: string, role: string): Expect {
  const cahier = cahierRoles(operation);
  const allowed = cahier.includes("public") || cahier.includes(role);
  const finding = KNOWN_FINDINGS.find((f) => f.operation === operation && f.role === role);
  if (!finding) return { outcome: allowed ? "allow" : "deny" };
  return {
    outcome: finding.direction === "allowedButRefused" ? "deny" : "allow",
    finding: finding.reason,
  };
}

const sameError = (a: Res, b: Res) => {
  const strip = (r: Res) => {
    const rest = { ...r.json().error, trace_id: undefined };
    return { status: r.statusCode, error: rest };
  };
  return [strip(a), strip(b)] as const;
};

// ---- T29: every mapped operation, every role -----------------------------------------------------------------------------------------

describe("T29 the cahier's matrix is wired: every mapped route, every role", () => {
  it("every mapped operation has a call here (a new row cannot slip in uncalled)", () => {
    expect(Object.keys(DEFS).sort()).toEqual([...mappedOperations().keys()].sort());
  });
});

for (const [operation, { rows }] of mappedOperations()) {
  const def = DEFS[operation];
  if (!def) continue;
  const cahier = cahierRoles(operation);
  const isPublic = cahier.includes("public");
  describe(`${rows.join(" ")} ${operation}`, () => {
    for (const role of SIGNED_IN_ROLES) {
      const want = expectation(operation, role);
      const label = want.finding
        ? `FINDING (${KNOWN_FINDINGS.find((f) => f.operation === operation && f.role === role)!.direction}): ${role} gets ${want.outcome === "allow" ? def.success : "403"} today`
        : want.outcome === "allow"
          ? `${role} gets ${def.success}`
          : `${role} gets 403 ACCESS_DENIED and nothing is written`;
      if (def.partner) {
        const with_ = want.outcome === "allow" ? `; the company's API key gets ${def.success}` : "";
        it(`${rows.join(" ")} ${operation}: ${role}'s session gets 401 and nothing is written${with_}`, async () => {
          const actor = actors[role]!;
          const prepared = await def.prepare(actor);
          const before = await prepared.snapshot?.();
          const send = (cookie?: string, headers?: Record<string, string>) =>
            call(prepared.method, prepared.url, {
              body: prepared.body,
              headers,
              cookie,
              key: prepared.key,
            });
          const session = await send(actor.cookie);
          expect(session.statusCode, `${role} on ${operation}`).toBe(401);
          expect(session.json().error.code).toBe("AUTH_REQUIRED");
          if (prepared.snapshot)
            expect(await prepared.snapshot(), "nothing was written").toBe(before);
          if (want.outcome !== "allow") return;
          const res = await send(undefined, { authorization: `Bearer ${prepared.apiKey}` });
          // a 204 has no body to show
          expect(res.statusCode, def.success === 204 ? operation : JSON.stringify(res.json())).toBe(
            def.success,
          );
          if (prepared.snapshot)
            expect(await prepared.snapshot(), "the write happened").not.toBe(before);
        });
        continue;
      }
      it(`${rows.join(" ")} ${operation}: ${label}`, async () => {
        const actor = actors[role]!;
        const prepared = await def.prepare(actor);
        const before = await prepared.snapshot?.();
        const res = await call(prepared.method, prepared.url, {
          body: prepared.body,
          headers: prepared.headers,
          cookie: prepared.cookie ?? actor.cookie,
          key: prepared.key,
        });
        if (want.outcome === "allow") {
          expect(res.statusCode, `${role} on ${operation}`).toBe(def.success);
          if (prepared.snapshot)
            expect(await prepared.snapshot(), "the write happened").not.toBe(before);
        } else {
          expect(res.statusCode, `${role} on ${operation}`).toBe(403);
          expect(res.json().error.code).toBe("ACCESS_DENIED");
          if (prepared.snapshot)
            expect(await prepared.snapshot(), "nothing was written").toBe(before);
        }
      });
    }
    // A guest (NO_SESSION_ROLES, #181) reaches the operation with no session: no 401. The call must come from the site (the operation opens a
    // session, so CsrfGuard wants an allowed Origin and JSON), and with no Origin it is a 403 whatever else is wrong; with the Origin but no
    // phone proof it is a 422 phoneRequired (the proof is what a guest brings in place of a session).
    const guest = Object.values(NO_SESSION_ROLES).some((ids) => ids.includes(operation));
    it(`${rows.join(" ")} ${operation}: no session gets ${isPublic ? def.success : guest ? "403 without the site's Origin, 422 phoneRequired with it" : "401 AUTH_REQUIRED"}`, async () => {
      const prepared = await def.prepare(actors.individual!);
      const before = await prepared.snapshot?.();
      if (guest) {
        const send = (headers: Record<string, string>) =>
          call(prepared.method, prepared.url, {
            body: prepared.body,
            headers: { ...prepared.headers, ...headers },
            key: prepared.key,
          });
        const bare = await send({});
        expect(bare.statusCode).toBe(403);
        expect(bare.json().error.code).toBe("ACCESS_DENIED");
        const fromSite = await send({ origin: ORIGIN });
        expect(fromSite.statusCode).toBe(422);
        expect(fromSite.json().error.fields).toEqual([
          { name: "phone_check_id", reason: "phoneRequired" },
        ]);
        if (prepared.snapshot)
          expect(await prepared.snapshot(), "nothing was written").toBe(before);
        return;
      }
      const res = await call(prepared.method, prepared.url, {
        body: prepared.body,
        headers: prepared.headers,
        key: prepared.key,
      });
      if (isPublic) {
        expect(res.statusCode).toBe(def.success);
      } else {
        expect(res.statusCode).toBe(401);
        expect(res.json().error.code).toBe("AUTH_REQUIRED");
        if (prepared.snapshot)
          expect(await prepared.snapshot(), "nothing was written").toBe(before);
      }
    });
  });
}

// DR06 "A": a `received` order waits for an agent, so it is not logistics' work.
describe("DR06 T29: logistics and an order that waits for an agent", () => {
  async function waiting() {
    const order = await newOrder(actors.individual!, true);
    expect(order.status).toBe("received");
    return order;
  }
  const written = async (id: string) =>
    JSON.stringify(
      (
        await q(
          `select (select row_to_json(o)::text from core.orders o where id = $1) as orders,
                  (select count(*) from core.status_events where order_id = $1) as events,
                  (select count(*) from gestion.audit_events where entity_id = $1::text) as audits`,
          [id],
        )
      ).rows,
    );
  const totalOf = async (id: string) =>
    Number(
      (await q("select total_millimes from core.orders where id = $1", [id])).rows[0]
        .total_millimes,
    );
  const confirm = async (id: string) =>
    expect(
      (await call("POST", `/v1/orders/${id}/confirm`, { cookie: actors.agent!.cookie })).statusCode,
    ).toBe(200);
  const cancel = (role: string, id: string, fee = "none") =>
    call("POST", `/v1/orders/${id}/cancel`, {
      body: { accepted_fee: fee },
      cookie: actors[role]!.cookie,
    });
  const edit = (role: string, id: string, total: number | null) =>
    call("PATCH", `/v1/orders/${id}`, {
      body: { accepted_total_millimes: total, sender: { name: "Nom modifié" } },
      cookie: actors[role]!.cookie,
    });
  const refused = (res: Res) => {
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("ACCESS_DENIED");
    expect(res.json().error.fields).toEqual([]);
  };

  it("DR06 T29 cancelOrder: logistics gets 403 on an order that waits for an agent and nothing is written", async () => {
    const { id } = await waiting();
    const before = await written(id);
    refused(await cancel("logistics", id));
    // The right comes before the fee: a fee the order does not have is not a 422 here (the API's own check, not the database's).
    refused(await cancel("logistics", id, "backOfficeDecides"));
    expect(await written(id), "nothing was written").toBe(before);
    await confirm(id);
    expect((await cancel("logistics", id)).statusCode).toBe(200);
    expect((await cancel("logistics", id)).statusCode, "a replay stays 200").toBe(200);
  });

  it("DR06 T29 editOrder: logistics gets 403 on the preview and the apply, then 200 once confirmed", async () => {
    const { id } = await waiting();
    const before = await written(id);
    const total = await totalOf(id);
    refused(await edit("logistics", id, null));
    refused(await edit("logistics", id, total));
    expect(await written(id), "nothing was written").toBe(before);
    await confirm(id);
    expect((await edit("logistics", id, null)).statusCode).toBe(200);
    expect((await edit("logistics", id, await totalOf(id))).statusCode).toBe(200);
    expect(await written(id), "the write happened").not.toBe(before);
  });

  it("DR06 T29 an agent edits and cancels an order that waits for an agent", async () => {
    const { id } = await waiting();
    expect((await edit("agent", id, await totalOf(id))).statusCode).toBe(200);
    expect((await cancel("agent", id)).statusCode).toBe(200);
  });
});

// ---- EX: own data only, another's is a 404 identical to an unknown id ---------------------------------------------------------------------

describe("EX06 EX07: an owner sees and cancels their own orders, another's is a 404 like an unknown id", () => {
  async function pair(role: "individual" | "merchant") {
    const a = await account(role);
    const b = await account(role);
    return { a, b };
  }

  for (const role of ["individual", "merchant"] as const) {
    it(`EX06 ${role}: B reads A's order (404, same body as an unknown id) and A's order is not in B's list`, async () => {
      const { a, b } = await pair(role);
      const order = await newOrder(a);
      const own = await call("GET", `/v1/orders/${order.id}`, { cookie: a.cookie });
      expect(own.statusCode).toBe(200);
      expect(own.json().id).toBe(order.id);
      const other = await call("GET", `/v1/orders/${order.id}`, { cookie: b.cookie });
      const unknown = await call("GET", `/v1/orders/${randomUUID()}`, { cookie: b.cookie });
      const [x, y] = sameError(other, unknown);
      expect(x.status).toBe(404);
      expect(x).toEqual(y);
      const list = await call("GET", "/v1/orders?limit=100", { cookie: b.cookie });
      expect(list.statusCode).toBe(200);
      expect((list.json().items as { id: string }[]).map((i) => i.id)).not.toContain(order.id);
      // the same A's list does hold it, so the line above can fail (RV-12)
      const mine = await call("GET", "/v1/orders?limit=100", { cookie: a.cookie });
      expect((mine.json().items as { id: string }[]).map((i) => i.id)).toContain(order.id);
    });

    it(`EX07 ${role}: B cancels A's order (404, same body as an unknown id, the order is unchanged); A cancels their own`, async () => {
      const { a, b } = await pair(role);
      const order = await newOrder(a);
      const before = await orderState(order.id);
      const cancel = (cookie: string, id: string) =>
        call("POST", `/v1/orders/${id}/cancel`, { cookie, body: { accepted_fee: "none" } });
      const [x, y] = sameError(
        await cancel(b.cookie, order.id),
        await cancel(b.cookie, randomUUID()),
      );
      expect(x.status).toBe(404);
      expect(x).toEqual(y);
      expect(await orderState(order.id)).toBe(before);
      expect((await cancel(a.cookie, order.id)).statusCode).toBe(200);
      expect(await orderState(order.id)).not.toBe(before);
    });
  }

  it("EX06 EX07: an individual cannot reach a merchant's order, nor a merchant an individual's (404, nothing changed)", async () => {
    const individual = await account("individual");
    const merchant = await account("merchant");
    const mine = await newOrder(individual);
    const theirs = await newOrder(merchant);
    const before = [await orderState(mine.id), await orderState(theirs.id)];
    for (const [who, order] of [
      [individual, theirs],
      [merchant, mine],
    ] as const) {
      // M2: the cross-kind answer is the unknown id's answer, status and body (trace id aside), on the read and on the cancel.
      const read = (id: string) => call("GET", `/v1/orders/${id}`, { cookie: who.cookie });
      const cancel = (id: string) =>
        call("POST", `/v1/orders/${id}/cancel`, {
          cookie: who.cookie,
          body: { accepted_fee: "none" },
        });
      for (const act of [read, cancel]) {
        const [x, y] = sameError(await act(order.id), await act(randomUUID()));
        expect(x.status).toBe(404);
        expect(x).toEqual(y);
      }
    }
    expect([await orderState(mine.id), await orderState(theirs.id)]).toEqual(before);
  });

  it("EX06 EX07: a member of the company reads and cancels the company's order; another company's member gets 404", async () => {
    const owner = await account("merchant");
    const colleague = await account("merchant", owner.company);
    const stranger = await account("merchant");
    expect(colleague.company).toBe(owner.company);
    // The colleague places an order for the company (EX06): the row belongs to the company, not to the person.
    const placed = await newOrder(colleague);
    expect(
      (await q("select owner_company_id from core.orders where id = $1", [placed.id])).rows[0]
        .owner_company_id,
    ).toBe(owner.company);
    expect(
      (await call("GET", `/v1/orders/${placed.id}`, { cookie: owner.cookie })).statusCode,
    ).toBe(200);
    expect(
      (await call("GET", `/v1/orders/${placed.id}`, { cookie: stranger.cookie })).statusCode,
    ).toBe(404);
    const order = await newOrder(owner);
    expect(
      (await call("GET", `/v1/orders/${order.id}`, { cookie: colleague.cookie })).statusCode,
    ).toBe(200);
    const list = await call("GET", "/v1/orders?limit=100", { cookie: colleague.cookie });
    expect((list.json().items as { id: string }[]).map((i) => i.id)).toContain(order.id);
    expect(
      (await call("GET", `/v1/orders/${order.id}`, { cookie: stranger.cookie })).statusCode,
    ).toBe(404);
    const cancel = (cookie: string) =>
      call("POST", `/v1/orders/${order.id}/cancel`, { cookie, body: { accepted_fee: "none" } });
    expect((await cancel(stranger.cookie)).statusCode).toBe(404);
    expect(await orderState(order.id)).toContain("confirmed");
    expect((await cancel(colleague.cookie)).statusCode).toBe(200);
  });
});

describe("EX09: a customer sees their own invoices, another's is a 404 like an unknown id", () => {
  for (const role of ["individual", "merchant"] as const) {
    it(`EX09 ${role}: B reads A's invoice (404, same body as an unknown id) and it is not in B's list; A reads it and lists it`, async () => {
      const a = await account(role);
      const b = await account(role);
      const invoice = await newInvoice(a);
      const own = await call("GET", `/v1/invoices/${invoice}`, { cookie: a.cookie });
      expect(own.statusCode).toBe(200);
      expect(own.json().id).toBe(invoice);
      const [x, y] = sameError(
        await call("GET", `/v1/invoices/${invoice}`, { cookie: b.cookie }),
        await call("GET", `/v1/invoices/${randomUUID()}`, { cookie: b.cookie }),
      );
      expect(x.status).toBe(404);
      expect(x).toEqual(y);
      const ids = async (cookie: string) =>
        (
          (await call("GET", "/v1/invoices?limit=100", { cookie })).json().items as { id: string }[]
        ).map((i) => i.id);
      expect(await ids(b.cookie)).not.toContain(invoice);
      expect(await ids(a.cookie)).toContain(invoice);
    });
  }
  it("EX09: an individual cannot reach a merchant's invoice, nor a merchant an individual's (404)", async () => {
    for (const [who, invoice] of [
      [actors.individual!, shared.merchantInvoice],
      [actors.merchant!, shared.individualInvoice],
    ] as const) {
      const [x, y] = sameError(
        await call("GET", `/v1/invoices/${invoice}`, { cookie: who.cookie }),
        await call("GET", `/v1/invoices/${randomUUID()}`, { cookie: who.cookie }),
      );
      expect(x.status).toBe(404);
      expect(x).toEqual(y);
    }
  });
  it("EX09: an admin of the company reads the company's invoice whoever ordered; another company's member gets 404", async () => {
    const owner = await account("merchant");
    const colleague = await account("merchant", owner.company);
    const stranger = await account("merchant");
    const invoice = await newInvoice(colleague);
    expect(
      (await call("GET", `/v1/invoices/${invoice}`, { cookie: owner.cookie })).statusCode,
    ).toBe(200);
    expect(
      (await call("GET", `/v1/invoices/${invoice}`, { cookie: colleague.cookie })).statusCode,
    ).toBe(200);
    expect(
      (await call("GET", `/v1/invoices/${invoice}`, { cookie: stranger.cookie })).statusCode,
    ).toBe(404);
  });
});

// GH-600, ruling H5: the invoices, statements and COD of a company are for its admins. A `user` creates, tracks and cancels orders.
describe("EX09 EX11 GH-600: a company's money is read by its admins only", () => {
  /** A company's admin, and one of each money row: invoice with a payment, issued credit note, prepared COD payout. */
  async function companyMoney() {
    const admin = await account("merchant");
    const invoice = await newInvoice(admin);
    await q(
      `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
       values ($1, 1, 'cash', 'R-FAKE-600', current_date, 'manual', $2, now())`,
      [invoice, actors.accountant!.id],
    );
    const note = (
      await q(
        `insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at)
         values ($1, 1, 'erreur de tarif', $2, now()) returning id`,
        [invoice, actors.customer_service!.id],
      )
    ).rows[0].id as string;
    await q(
      "update gestion.credit_notes set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
      [note, actors.operations!.id],
    );
    const issued = await call("POST", `/v1/credit-notes/${note}/issue`, {
      cookie: actors.accountant!.cookie,
      key: randomUUID(),
    });
    expect(issued.statusCode).toBe(200);
    return { admin, invoice, note, payout: await newPayout(admin.company) };
  }
  type Money = Awaited<ReturnType<typeof companyMoney>>;
  /** Every money read, for the ids given. */
  const reads = (m: { invoice: string; note: string; payout: string }) => [
    "/v1/invoices",
    `/v1/invoices/${m.invoice}`,
    `/v1/invoices/${m.invoice}/pdf`,
    `/v1/invoices/${m.invoice}/receipt`,
    `/v1/credit-notes/${m.note}/pdf`,
    "/v1/cod-payouts",
    `/v1/cod-payouts/${m.payout}`,
    `/v1/cod-payouts/${m.payout}/pdf`,
    "/v1/credit-balance",
  ];
  const unknown = () => ({ invoice: randomUUID(), note: randomUUID(), payout: randomUUID() });
  const statuses = async (who: Actor, m: Money) => {
    const out: [string, number][] = [];
    for (const url of reads(m)) {
      const r = await call("GET", url, { cookie: who.cookie });
      out.push([url, r.statusCode]);
    }
    return out;
  };
  const all = (m: Money, status: number) => reads(m).map((url) => [url, status]);
  const dashboard = async (who: Actor) => {
    const r = await call("GET", "/v1/me/merchant-dashboard", { cookie: who.cookie });
    expect(r.statusCode).toBe(200);
    return r.json() as { cod: unknown; parcels: unknown };
  };

  it("EX09 EX11: a colleague `admin` reads all of it; a colleague `user` gets 403 ACCESS_DENIED, for a known id and an unknown one alike", async () => {
    const m = await companyMoney();
    const admin = await account("merchant", m.admin.company);
    const user = await account("merchant", m.admin.company, "user");
    expect(await statuses(admin, m)).toEqual(all(m, 200));
    const none = unknown();
    for (const [i, url] of reads(m).entries()) {
      const [x, y] = sameError(
        await call("GET", url, { cookie: user.cookie }),
        await call("GET", reads(none)[i]!, { cookie: user.cookie }),
      );
      expect([x.status, x.error.code], url).toEqual([403, "ACCESS_DENIED"]);
      expect(y, url).toEqual(x);
    }
    // Nor does a filter's validation answer anything about the data.
    for (const url of [
      `/v1/invoices?customer_id=${user.id}`,
      "/v1/invoices?cursor=abc",
      `/v1/cod-payouts?company_id=${user.company}`,
      "/v1/cod-payouts?cursor=abc",
      `/v1/credit-balance?company_id=${user.company}`,
    ])
      expect((await call("GET", url, { cookie: user.cookie })).statusCode, url).toBe(403);
  });

  it("EX11: the home dashboard answers a `user` with `cod: null` and the parcels; an `admin` has the COD figures", async () => {
    const m = await companyMoney();
    const user = await account("merchant", m.admin.company, "user");
    const theirs = await dashboard(user);
    expect(theirs.cod).toBeNull();
    expect(theirs.parcels).toEqual((await dashboard(m.admin)).parcels);
    expect((await dashboard(m.admin)).cod).toMatchObject({ to_transfer_millimes: 1000 });
  });

  it("EX09 EX12: an admin lowered to `user` is refused on the next call with the same cookie", async () => {
    const m = await companyMoney();
    const colleague = await account("merchant", m.admin.company);
    expect(await statuses(colleague, m)).toEqual(all(m, 200));
    await q("update core.company_members set role = 'user' where account_id = $1", [colleague.id]);
    expect(await statuses(colleague, m)).toEqual(all(m, 403));
    expect((await dashboard(colleague)).cod).toBeNull();
  });

  it("EX12 H5: the company page, the team list and the contracts are the admins'; a `user` keeps the pickup points; a lowered admin loses them at once", async () => {
    const admin = await account("merchant");
    const colleague = await account("merchant", admin.company);
    const read = async (who: Actor) => {
      const out: number[] = [];
      for (const url of ["/v1/me/company", "/v1/me/team", "/v1/me/pickup-points", "/v1/contracts"])
        out.push((await call("GET", url, { cookie: who.cookie })).statusCode);
      return out;
    };
    expect(await read(colleague)).toEqual([200, 200, 200, 200]);
    await q("update core.company_members set role = 'user' where account_id = $1", [colleague.id]);
    expect(await read(colleague)).toEqual([403, 403, 200, 403]);
    expect(await read(admin)).toEqual([200, 200, 200, 200]);
  });

  it("EX12 H5: a `user` still reads the contract state from /v1/me, and gets 403 on the contracts whatever the filter", async () => {
    const admin = await account("merchant");
    const user = await account("merchant", admin.company, "user");
    const contract = (
      await q(
        `insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by)
         values ($1, 0, 30, 'weekly', $2) returning id`,
        [admin.company, actors.operations!.id],
      )
    ).rows[0].id as string;
    await q(
      "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
      [contract, actors.operations!.id],
    );
    const me = await call("GET", "/v1/me", { cookie: user.cookie });
    expect(me.json().contract).toBe("validated");
    // The role is checked first: a `user` learns nothing from the staff filter's own refusal.
    const r = await call("GET", `/v1/contracts?company_id=${admin.company}`, {
      cookie: user.cookie,
    });
    expect([r.statusCode, r.json().error.code]).toEqual([403, "ACCESS_DENIED"]);
  });

  it("EX09 EX12: a removed member is refused on the next call with the same cookie", async () => {
    const m = await companyMoney();
    const colleague = await account("merchant", m.admin.company);
    await q("update core.company_members set removed_at = now() where account_id = $1", [
      colleague.id,
    ]);
    for (const url of [...reads(m), "/v1/me/merchant-dashboard"])
      expect((await call("GET", url, { cookie: colleague.cookie })).statusCode, url).toBe(401);
  });
});

describe("EX02: a tracking number out of scope is a 404", () => {
  it("EX02: an unknown number is 404 with no session, and a known one is 200 (the check can fail)", async () => {
    const known = await call("GET", `/v1/tracking/${shared.individualOrder.tracking_number}`);
    expect(known.statusCode).toBe(200);
    const unknown = await call("GET", "/v1/tracking/FG-ZZZZ-ZZZZ");
    expect(unknown.statusCode).toBe(404);
  });
});

describe("EX03: the recipient opens only their own link", () => {
  it("EX03: a live token is 200 with no session, an unknown or expired one is 404 (the check can fail)", async () => {
    const own = await call("GET", `/v1/recipient-links/${await recipientToken()}`);
    expect(own.statusCode).toBe(200);
    // the recipient's link answers for its own order only: the number of the link is the one of the order it was made for
    expect(own.json().tracking_number).toBe(shared.individualOrder.tracking_number);
    const unknown = await call(
      "GET",
      `/v1/recipient-links/${randomBytes(16).toString("base64url")}`,
    );
    expect(unknown.statusCode).toBe(404);
    const expired = randomBytes(16).toString("base64url");
    await q(
      "insert into core.recipient_links (order_id, token_hash, expires_at) values ($1, $2, now() - interval '1 minute')",
      [shared.individualOrder.id, createHash("sha256").update(expired).digest("hex")],
    );
    expect((await call("GET", `/v1/recipient-links/${expired}`)).statusCode).toBe(404);
  });
});

describe("EX04: the recipient acts only on their own link", () => {
  it("EX04: a live token takes a change with no session, an unknown or expired one is 404 and changes nothing", async () => {
    const token = await recipientToken();
    const own = await call("PATCH", `/v1/recipient-links/${token}`, {
      body: { locale: "ar" },
    });
    expect(own.statusCode).toBe(200);
    expect(own.json().tracking_number).toBe(shared.individualOrder.tracking_number);
    expect(own.json().locale).toBe("ar");
    const unknown = await call(
      "PATCH",
      `/v1/recipient-links/${randomBytes(16).toString("base64url")}`,
      {
        body: { locale: "en" },
      },
    );
    expect(unknown.statusCode).toBe(404);
    const expired = randomBytes(16).toString("base64url");
    await q(
      "insert into core.recipient_links (order_id, token_hash, expires_at) values ($1, $2, now() - interval '1 minute')",
      [shared.individualOrder.id, createHash("sha256").update(expired).digest("hex")],
    );
    expect(
      (await call("PATCH", `/v1/recipient-links/${expired}`, { body: { locale: "en" } }))
        .statusCode,
    ).toBe(404);
    expect((await call("GET", `/v1/recipient-links/${token}`)).json().locale).toBe("ar");
  });
});

describe("EX08: a merchant reads its own imports only", () => {
  it("EX08: another merchant's import is a 404 like an unknown id; its own is 200 (the check can fail)", async () => {
    const other = await account("merchant");
    const own = await call("GET", `/v1/order-imports/${shared.merchantImport}`, {
      cookie: actors.merchant!.cookie,
    });
    expect(own.statusCode).toBe(200);
    const theirs = await call("GET", `/v1/order-imports/${shared.merchantImport}`, {
      cookie: other.cookie,
    });
    const unknown = await call("GET", `/v1/order-imports/${randomUUID()}`, {
      cookie: other.cookie,
    });
    const [x, y] = sameError(theirs, unknown);
    expect(x.status).toBe(404);
    expect(x).toEqual(y);
  });
});

describe("DR20: a driver's own phone only", () => {
  it("DR20: a driver removing another driver's phone gets a 404 like an unknown id, and the phone stays", async () => {
    const a = await driverActor();
    const b = await driverPhone();
    const other = await call("DELETE", `/v1/devices/${b.device}`, { cookie: a.cookie });
    const unknown = await call("DELETE", `/v1/devices/${randomUUID()}`, { cookie: a.cookie });
    const [x, y] = sameError(other, unknown);
    expect(x.status).toBe(404);
    expect(x).toEqual(y);
    expect(
      (await q("select removed_at from core.driver_devices where id = $1", [b.device])).rows[0]
        .removed_at,
    ).toBeNull();
  });
});

describe("EX13: an API key reads its own company only", () => {
  it.each(["live", "test"] as const)(
    "EX13 %s: B's key on A's order is a 404, same body as an unknown id; A's own key gets 200",
    async (mode) => {
      const a = await account("merchant");
      const b = await account("merchant");
      const keyOf = async (who: Actor) => {
        if (mode === "live") await approveContract(testDb, who.company!);
        const res = await call("POST", "/v1/me/api-keys", {
          body: { name: "Cle", mode },
          cookie: who.cookie,
        });
        expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
        return { authorization: `Bearer ${res.json().secret as string}` };
      };
      const own = await keyOf(a);
      const other = await keyOf(b);
      const made = await call("POST", "/v1/partner/orders", {
        body: partnerBody(),
        headers: own,
        key: randomUUID(),
      });
      expect(made.statusCode, JSON.stringify(made.json())).toBe(201);
      const read = (id: string, headers: Record<string, string>) =>
        call("GET", `/v1/partner/orders/${id}`, { headers });
      const theirs = await read(made.json().id, other);
      expect(theirs.statusCode).toBe(404);
      const [x, y] = sameError(theirs, await read(randomUUID(), other));
      expect(x).toEqual(y);
      expect((await read(made.json().id, own)).statusCode).toBe(200);
      const list = await call("GET", "/v1/partner/orders", { headers: other });
      expect(list.json().items).toEqual([]);
    },
  );
});

describe("EX17: a driver reads their own cash sessions only", () => {
  it("EX17: driver A on driver B's session gets a 404 like an unknown id; B's own is 200 (the check can fail)", async () => {
    const a = await driverActor();
    const b = await driverActor();
    const { session } = await cashSession(b.id, "open");
    const own = await call("GET", `/v1/cash-sessions/${session}`, { cookie: b.cookie });
    expect(own.statusCode).toBe(200);
    const theirs = await call("GET", `/v1/cash-sessions/${session}`, { cookie: a.cookie });
    const unknown = await call("GET", `/v1/cash-sessions/${randomUUID()}`, { cookie: a.cookie });
    const [x, y] = sameError(theirs, unknown);
    expect(x.status).toBe(404);
    expect(x).toEqual(y);
  });
});

// ---- the rows with no route yet (or a part with none) -------------------------------------------------------------------------------------

describe("rows with no route yet", () => {
  for (const row of ROWS) {
    if (row.operations.length === 0) it.todo(`${row.id} no route yet: ${row.blockedBy}`);
    if (row.missing)
      it.todo(`${row.id} ${row.missing.what} no route yet: ${row.missing.blockedBy}`);
  }
});
