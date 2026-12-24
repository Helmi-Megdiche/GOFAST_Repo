/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { reportsOptions } from "../reports/wiring.ts";
import { account } from "./cash-seed.ts";
import { codMerchant, type CodMerchant } from "./cod-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";
import { indicatorSeed, type Order, type Person } from "./indicators-seed.ts";

// QB1 (GES-08 first half, DR02): the figures of a month by delivery zone and by offer, over HTTP, against a real database and Redis (needs
// Docker). Every expected figure is worked out by hand from the rows below. Promises: 12 hours for Express, the end of the pickup day in Tunis
// for Standard (the default settings of 0086), the slot end for Scheduled. Tunis is UTC+1 all year. Fake data only.

const ORIGIN = "https://gofast.example";
const NOW = "2027-01-15T11:00:00.000Z";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let clock = new Date(NOW);
let management = "";
let accountant: { id: string; cookie: string };
const { q, one, signIn, individual, order, end, invoiceOf, creditNote } = indicatorSeed({
  db: () => testDb,
  redis: () => redis,
  accountant: () => accountant.id,
});

type Json = Record<string, any>;
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const validate = new Ajv2020({
  strict: false,
  validateSchema: false,
  validateFormats: false,
}).compile({
  ...spec.paths["/v1/indicators/breakdown"].get.responses["200"].content["application/json"].schema,
  components: spec.components,
});

const URL = "/v1/indicators/breakdown";
const get = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.27.0.6",
    headers: cookie ? { cookie: `session=${cookie}` } : {},
  });
const read = async (url: string): Promise<Json> => {
  const res = await get(url, management);
  expect(res.statusCode, `${url} ${res.body}`).toBe(200);
  return res.json() as Json;
};
const breakdown = async (month: string): Promise<Json> => {
  const body = await read(`${URL}?month=${month}`);
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  return body;
};

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const now = () => clock;
  const merged = mergeOptions(
    auth,
    reportsOptions({ db: appDb, now }),
    invoicesOptions({ db: appDb, now }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
  management = (await signIn("management")).cookie;
  accountant = await signIn("accountant");
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

const figures = (
  created: number,
  delivered: number,
  revenue: number,
  [on_time, late, failed, awaited]: number[] = [0, 0, 0, 0],
) => ({
  orders_created: created,
  orders_delivered: delivered,
  revenue_millimes: revenue,
  outcomes: { on_time, late, failed, awaited },
});
const NOTHING = figures(0, 0, 0);

const zoneIds: Record<string, string> = {};
const AR: Record<string, string> = {
  Ariana: "أ",
  Bardo: "ب",
  Carthage: "ج",
  Dar: "د",
  Ezzahra: "ه",
  Fouchana: "و",
  Depart: "ز",
};
const zone = (name: string | null, f: ReturnType<typeof figures>) => ({
  zone_id: name === null ? null : zoneIds[name],
  name: name === null ? null : `${name} Test`,
  name_ar: name === null ? null : `${AR[name]} اختبار`,
  name_en: name === null ? null : `${name} Test EN`,
  ...f,
});
const offer = (service: string, f: ReturnType<typeof figures>) => ({ service, ...f });

/** Sets the offer, the delivery zone (null = none) and the slot end. Every order is picked up in "Depart", which is never a delivery zone. */
async function place(o: Order, service: string, to: string | null, slotEnd: string | null = null) {
  await q(
    `update core.orders set service = $2, departure_zone_id = $3, arrival_zone_id = $4, delivery_slot_end = $5 where id = $1`,
    [o.id, service, zoneIds.Depart, to === null ? null : zoneIds[to], slotEnd],
  );
  return o;
}

const parcel = (o: Order, status: string) =>
  q("update core.parcels set status = $2 where order_id = $1", [o.id, status]);
const pickedUp = (o: Order, at: string) =>
  q(
    `insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at) values ($1, 'order', $1, 'picked_up', $2)`,
    [o.id, at],
  );
async function handedOver(o: Order, at: string) {
  await q(
    `insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at)
     select order_id, 'parcel', id, 'handed_over', $2 from core.parcels where order_id = $1`,
    [o.id, at],
  );
  await parcel(o, "handed_over");
}

describe("QB1: before anything happened", () => {
  it("QB1 GES-08: an empty month gives a total of zeros and no line, not kept by anyone", async () => {
    const res = await get(`${URL}?month=2026-02`, management);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(await breakdown("2026-02")).toEqual({
      month: "2026-02",
      generated_at: NOW,
      total: NOTHING,
      unassigned_credit_notes_millimes: 0,
      by_zone: [],
      by_service: [],
    });
  });

  it("QB1: a missing, badly written or not yet started month is 400", async () => {
    for (const month of ["", "?month=2026-13", "?month=0000-01", "?month=1999-12"]) {
      const res = await get(URL + month, management);
      expect(res.statusCode, month).toBe(400);
      expect(res.json().error.fields[0].name).toBe("month");
    }
    const res = await get(`${URL}?month=2027-02`, management);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "month", reason: "future" }],
    });
  });
});

describe("QB1: the figures of a month by delivery zone and by offer", () => {
  beforeAll(async () => {
    // Inserted out of alphabetical order, so only the sort by name can put them right.
    for (const name of ["Fouchana", "Depart", "Ezzahra", "Dar", "Carthage", "Bardo", "Ariana"])
      zoneIds[name] = (
        await one(
          "insert into core.zones (name, name_ar, name_en, governorate) values ($1, $2, $3, 'Tunis') returning id",
          [`${name} Test`, `${AR[name]} اختبار`, `${name} Test EN`],
        )
      ).id as string;

    const person: Person = await individual();
    const c1: CodMerchant = await codMerchant(testDb, { name: "Boutique Repartition 1" });
    const c2: CodMerchant = await codMerchant(testDb, { name: "Boutique Repartition 2" });
    const cash = async (createdAt: string, service: string, to: string | null, base: number) =>
      place(await order(person, createdAt, base), service, to);

    // ---- paid in cash: one invoice per order, issued when the order ends ----
    const k1 = await place(
      await order(person, "2026-11-30T23:00:00.000Z", 10_000, 1_900), // the first instant of December; the VAT is never revenue
      "express",
      "Ariana",
    );
    await pickedUp(k1, "2026-12-08T08:00:00Z");
    await handedOver(k1, "2026-12-08T09:00:00Z"); // on time
    await end(k1, "2026-12-10T10:00:00Z");
    const k2 = await cash("2026-11-30T22:59:59.999Z", "standard", "Bardo", 4_000); // created in November
    await pickedUp(k2, "2026-12-05T08:00:00Z");
    await handedOver(k2, "2026-12-31T22:59:59.999Z"); // late
    await end(k2, "2026-12-31T22:59:59.999Z", "partially_delivered"); // the last instant of December
    const k3 = await cash("2026-12-31T22:59:59.999Z", "scheduled", "Carthage", 3_000);
    await end(k3, "2026-12-31T23:00:00.000Z"); // January
    await cash("2026-12-31T23:00:00.000Z", "express", "Ariana", 1_000); // k4: January, still running
    const k5 = await cash("2026-12-05T10:00:00Z", "standard", null, 9_000);
    await pickedUp(k5, "2026-12-05T10:30:00Z"); // canceled: no outcome
    await end(k5, "2026-12-05T12:00:00Z", "canceled", 2_500); // only the fee is billed
    const k6 = await cash("2026-12-06T10:00:00Z", "express", "Bardo", 1_500);
    await pickedUp(k6, "2026-12-06T11:00:00Z");
    await parcel(k6, "returned"); // failed
    await end(k6, "2026-12-08T10:00:00Z", "returned"); // billed, not delivered
    const k7 = await cash("2026-11-10T10:00:00Z", "standard", "Carthage", 8_000);
    await end(k7, "2026-11-20T10:00:00Z");
    const n1 = await cash("2026-11-10T11:00:00Z", "standard", "Dar", 5_000);
    await end(n1, "2026-11-20T11:00:00Z");

    // ---- paid on account: a line in the company's draft of the month the order ends ----
    const a1 = await place(
      await order(c1, "2026-11-15T10:00:00Z", 20_000, 3_800),
      "standard",
      "Ariana",
    );
    await end(a1, "2026-11-25T10:00:00Z");
    const a2 = await place(await order(c1, "2026-12-07T10:00:00Z", 7_000), "scheduled", "Carthage");
    await end(a2, "2026-12-09T10:00:00Z"); // C1's December draft stays open
    const a3 = await place(await order(c2, "2026-12-12T10:00:00Z", 600), "express", "Bardo");
    await end(a3, "2026-12-14T10:00:00Z"); // C2's December draft is issued below

    // ---- promises of orders created in October (none ended, none billed) ----
    const promised = async (to: string | null, slotEnd: string) =>
      place(await order(person, "2026-10-01T10:00:00Z"), "scheduled", to, slotEnd);
    await promised("Carthage", "2026-11-30T23:00:00.000Z"); // closes November
    await promised("Bardo", "2026-12-31T22:59:59.999Z"); // December, awaited
    await handedOver(
      await promised("Bardo", "2026-12-31T23:00:00.000Z"), // closes December, on time
      "2026-12-31T23:00:00.000Z",
    );
    await promised("Bardo", "2026-12-31T23:00:00.001Z"); // January
    await promised("Carthage", "2026-12-20T10:00:00Z"); // December, awaited
    await parcel(await promised(null, "2026-12-20T10:00:00Z"), "lost"); // December, failed
    // Only canceled parcels: nothing to deliver, so no figure and no line in December.
    await parcel(await promised("Fouchana", "2026-12-20T10:00:00Z"), "canceled");
    await promised("Ariana", NOW); // passed at the read time: counted
    await promised("Dar", "2027-01-15T11:00:00.001Z"); // not passed yet: not counted

    // ---- May: only orders created, for the order of the lines on equal revenue ----
    for (const [service, to] of [
      ["standard", "Ezzahra"],
      ["standard", "Ezzahra"],
      ["express", "Dar"],
      ["scheduled", "Carthage"],
      ["standard", null],
    ] as const)
      await place(await order(person, "2026-05-10T10:00:00Z"), service, to);

    // ---- the monthly invoices ----
    const issueDraft = async (company: string, period: string, at: string) => {
      const draft = (
        await one("select id from gestion.invoice_drafts where company_id = $1 and period = $2", [
          company,
          period,
        ])
      ).id as string;
      clock = new Date(at);
      const res = await app.inject({
        method: "POST",
        url: `/v1/invoice-drafts/${draft}/issue`,
        remoteAddress: "10.27.0.6",
        headers: {
          cookie: `session=${accountant.cookie}`,
          origin: ORIGIN,
          "idempotency-key": crypto.randomUUID(),
        },
      });
      expect(res.statusCode, res.body).toBe(200);
      clock = new Date(NOW);
      return (
        await one("select id from gestion.invoices where company_id = $1 and period = $2", [
          company,
          period,
        ])
      ).id as string;
    };
    // Issued on 3 December and on 3 January: neither monthly invoice is the revenue of the month it is issued in.
    const monthly = await issueDraft(c1.company, "2026-11", "2026-12-03T10:00:00Z");
    await issueDraft(c2.company, "2026-12", "2027-01-03T10:00:00Z");

    // ---- credit notes ----
    const claim = (
      await one(
        "insert into core.tickets (order_id, opened_by, category) values ($1, $2, 'damage') returning id",
        [a1.id, c1.member],
      )
    ).id as string;
    await creditNote(await invoiceOf(k1), 1_200, "issued", "2026-12-15T10:00:00Z");
    await creditNote(await invoiceOf(k1), 900, "approved", "2026-12-15T10:00:00Z");
    await creditNote(await invoiceOf(k6), 700, "proposed", "2026-12-15T10:00:00Z");
    await creditNote(await invoiceOf(k7), 300, "issued", "2026-11-30T23:00:00.000Z"); // December
    await creditNote(await invoiceOf(k7), 500, "issued", "2026-11-30T22:59:59.999Z"); // November
    await creditNote(await invoiceOf(k7), 4_000, "issued", "2027-01-05T10:00:00Z"); // January
    await creditNote(await invoiceOf(n1), 3_000, "issued", "2026-12-16T10:00:00Z"); // a zone below 0
    await creditNote(monthly, 2_000, "issued", "2026-12-17T10:00:00Z", claim); // the claim tells the order (a1)
    await creditNote(monthly, 800, "issued", "2026-12-18T10:00:00Z"); // no claim: unassigned
    await creditNote(monthly, 50, "issued", "2026-12-31T22:59:59.999Z"); // December, unassigned
    await creditNote(monthly, 100, "issued", "2026-12-31T23:00:00.000Z"); // January, unassigned
  }, 180_000);

  it("QB1 GES-08: December by delivery zone and by offer", async () => {
    // Created: k1 k3 k5 k6 a2 a3. Delivered: k1 k2 a2 a3.
    // Revenue: invoices 10000 + 4000 + 2500 + 1500, drafts 7000 + 600, credit notes 1200 + 300 + 3000 + 2000 + 800 + 50.
    expect(await breakdown("2026-12")).toEqual({
      month: "2026-12",
      generated_at: NOW,
      total: figures(6, 4, 18_250, [2, 1, 2, 2]),
      unassigned_credit_notes_millimes: 850,
      by_zone: [
        zone("Ariana", figures(1, 1, 6_800, [1, 0, 0, 0])), // k1 10000 - 1200, a1 -2000
        zone("Carthage", figures(2, 1, 6_700, [0, 0, 0, 1])), // a2 7000, k7 -300
        zone("Bardo", figures(2, 2, 6_100, [1, 1, 1, 1])), // k2 4000 + k6 1500 + a3 600
        zone(null, figures(1, 0, 2_500, [0, 0, 1, 0])), // k5 fee; the lost order
        zone("Dar", figures(0, 0, -3_000)), // n1's credit note only
      ],
      by_service: [
        offer("express", figures(3, 2, 10_900, [1, 0, 1, 0])), // k1 + k6 + a3 - 1200
        offer("scheduled", figures(2, 1, 7_000, [1, 0, 1, 2])), // a2
        offer("standard", figures(1, 1, 1_200, [0, 1, 0, 0])), // k2 + k5 - 300 - 3000 - 2000
      ],
    });
  });

  it("QB1: the month before and the month after keep their own side of each midnight", async () => {
    // November: created k2 k7 n1 a1; invoices k7 8000, n1 5000; draft a1 20000 (issued since); credit note 500.
    expect(await breakdown("2026-11")).toMatchObject({
      total: figures(4, 3, 32_500, [0, 0, 0, 1]),
      unassigned_credit_notes_millimes: 0,
      by_zone: [
        zone("Ariana", figures(1, 1, 20_000)),
        zone("Carthage", figures(1, 1, 7_500, [0, 0, 0, 1])),
        zone("Dar", figures(1, 1, 5_000)),
        zone("Bardo", figures(1, 0, 0)),
      ],
      by_service: [
        offer("standard", figures(4, 3, 32_500)),
        offer("scheduled", figures(0, 0, 0, [0, 0, 0, 1])),
      ],
    });
    // January, the running month: created k4; delivered k3; invoice k3 3000; credit notes 4000 (k7) and 100 (unassigned).
    expect(await breakdown("2027-01")).toMatchObject({
      total: figures(1, 1, -1_100, [0, 0, 0, 2]),
      unassigned_credit_notes_millimes: 100,
      by_zone: [
        zone("Ariana", figures(1, 0, 0, [0, 0, 0, 1])),
        zone("Bardo", figures(0, 0, 0, [0, 0, 0, 1])),
        zone("Carthage", figures(0, 1, -1_000)),
      ],
      by_service: [
        offer("scheduled", figures(0, 1, 3_000, [0, 0, 0, 2])),
        offer("express", figures(1, 0, 0)),
        offer("standard", figures(0, 0, -4_000)),
      ],
    });
  });

  it("QB1: on equal revenue the lines go by orders created, then by name, no zone last", async () => {
    const b = await breakdown("2026-05");
    expect(b.by_zone).toEqual([
      zone("Ezzahra", figures(2, 0, 0)),
      zone("Carthage", figures(1, 0, 0)),
      zone("Dar", figures(1, 0, 0)),
      zone(null, figures(1, 0, 0)),
    ]);
    expect(b.by_service).toEqual([
      offer("standard", figures(3, 0, 0)),
      offer("express", figures(1, 0, 0)),
      offer("scheduled", figures(1, 0, 0)),
    ]);
  });

  it("QB1 GES-08: every month agrees with the indicators, the delays report and the results report", async () => {
    for (const [month, last] of [
      ["2026-02", "28"],
      ["2026-05", "31"],
      ["2026-10", "31"],
      ["2026-11", "30"],
      ["2026-12", "31"],
      ["2027-01", "15"], // the reports take no day after today
    ] as const) {
      const b = await breakdown(month);
      const i = await read(`/v1/indicators?month=${month}`);
      expect(b.total.orders_created, month).toBe(i.volumes.orders_created);
      expect(b.total.orders_delivered, month).toBe(i.volumes.orders_delivered);
      expect(b.total.revenue_millimes, month).toBe(i.revenue.total_millimes);

      for (const lines of [b.by_zone, b.by_service] as Json[][]) {
        const sum = (pick: (l: Json) => number) => lines.reduce((n, l) => n + pick(l), 0);
        expect(
          figures(
            sum((l) => l.orders_created),
            sum((l) => l.orders_delivered),
            sum((l) => l.revenue_millimes) - b.unassigned_credit_notes_millimes,
            ["on_time", "late", "failed", "awaited"].map((k) => sum((l) => l.outcomes[k])),
          ),
          month,
        ).toEqual(b.total);
      }

      const days = `from=${month}-01&to=${month}-${last}`;
      const delays = await read(`/v1/reports/delays?${days}`);
      const results = await read(`/v1/reports/results?${days}`);
      // Only the lines a report would have: the delays report leaves out the failed orders, both leave out a line with no order.
      const lines = (rows: Json[], key: string, counts: (r: Json) => number[]) =>
        Object.fromEntries(
          rows.map((r) => [String(r[key]), counts(r)] as const).filter(([, c]) => c.some(Boolean)),
        );
      const onTime = (r: Json) => [r.on_time, r.late, r.awaited];
      const ours = (r: Json) => onTime(r.outcomes);
      expect(lines(b.by_zone, "zone_id", ours), month).toEqual(
        lines(delays.by_zone, "zone_id", onTime),
      );
      expect(lines(b.by_service, "service", ours), month).toEqual(
        lines(delays.by_service, "service", onTime),
      );
      expect(
        lines(b.by_zone, "zone_id", (r) => [
          r.outcomes.on_time + r.outcomes.late,
          r.outcomes.failed,
          r.outcomes.awaited,
        ]),
        month,
      ).toEqual(
        lines(results.orders.by_zone, "zone_id", (r) => [r.delivered, r.failed, r.awaited]),
      );
    }
  });
});

describe("DR02: who reads the breakdown", () => {
  const READERS = ["management", "operations", "accountant", "admin"] as const;
  const REFUSED = [
    "agent",
    "logistics",
    "customer_service",
    "cashier",
    "hr",
    "driver",
    "individual",
    "merchant",
  ] as const;
  const call = sql`select gestion.indicators_breakdown('2026-12-01'::date, ${NOW}::timestamptz)`;

  it("DR02: management, operations, accountant and admin read it; every other role is 403, no session 401", async () => {
    for (const [role, status] of [
      ...READERS.map((r) => [r, 200] as const),
      ...REFUSED.map((r) => [r, 403] as const),
    ]) {
      const res = await get(`${URL}?month=2026-12`, (await signIn(role)).cookie);
      expect(res.statusCode, role).toBe(status);
    }
    expect((await get(`${URL}?month=2026-12`)).statusCode).toBe(401);
  });

  it("DR02: the database function refuses those roles itself", async () => {
    for (const role of REFUSED) {
      const id = await account(testDb, role);
      await expectDbError(
        appDb.withActor({ accountId: id, userId: id, role }, (tx) => tx.execute(call)),
        /forbidden/,
      );
    }
  });

  it("DR02: the database function refuses a reader whose account is closed", async () => {
    const id = await account(testDb, "management");
    const run = () =>
      appDb.withActor({ accountId: id, userId: id, role: "management" }, (tx) => tx.execute(call));
    expect((await run()).rows).toHaveLength(1);
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [id],
    );
    await expectDbError(run(), /forbidden/);
  });

  it("DR02: only the app may execute it, not PUBLIC, the worker or the read-only login", async () => {
    const r = await q(
      `select pg_get_userbyid(p.proowner) as owner, p.prosecdef,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                       where x.grantee = 0 and x.privilege_type = 'EXECUTE') as public
         from pg_proc p where p.pronamespace = 'gestion'::regnamespace and p.proname = 'indicators_breakdown'`,
    );
    expect(r.rows).toEqual([
      {
        owner: "fastgo_invoice_writer",
        prosecdef: true,
        app: true,
        ro: false,
        worker: false,
        public: false,
      },
    ]);
  });
});
