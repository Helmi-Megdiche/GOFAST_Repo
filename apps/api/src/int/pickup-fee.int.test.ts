/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account, asApp, codeOf, individual, seedOrder } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// BOR5 (R505, BO-09, DR09, DR10, T43): the fee of a pickup made impossible by the customer, over HTTP against a real database. The orders and the
// failed pickup missions are seeded by the superuser (fake names and phones); everything under test goes through the routes.

const ORIGIN = "https://gofast.example";
/** The API clock of the run (RV-08). */
const clock = { now: Date.parse("2027-03-10T09:00:00Z") };
const DAY = 86_400_000;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];

type Json = Record<string, any>;
type Who = { id: string; cookie: string };
async function person(role: string): Promise<Who> {
  const id = await account(testDb, role);
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return { id, cookie: await new SessionStore(redis).create(id, true, validFrom) };
}
const session = async (id: string): Promise<Who> => {
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return { id, cookie: await new SessionStore(redis).create(id, true, validFrom) };
};

let ops: Who;
let agent: Who;
let logistics: Who;
let serviceDesk: Who;
let accountant: Who;
let management: Who;
let admin: Who;
let driver: string;
let priv: Awaited<ReturnType<typeof individual>>;
let customer: Who;
let other: Who;
let merchant: { userA: string; companyA: string; addressA: string };

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const now = () => new Date(clock.now);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions({ ...deps, now }),
    ordersOptions({ ...deps, now, webUrl: ORIGIN, guest: auth.csrf }),
    invoicesOptions({ db: appDb }),
    dispatchOptions({ authSecret: "s".repeat(40), db: appDb, now }),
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
  ops = await person("operations");
  agent = await person("agent");
  logistics = await person("logistics");
  serviceDesk = await person("customer_service");
  accountant = await person("accountant");
  management = await person("management");
  admin = await person("admin");
  driver = await account(testDb, "driver");
  await q("update core.accounts set full_name = 'Chauffeur Test' where id = $1", [driver]);
  priv = await individual(testDb);
  customer = await session(priv.owner);
  other = await session((await individual(testDb)).owner);
  const userA = await account(testDb, "merchant");
  const companyA = (
    await q(
      `insert into core.companies (legal_name, tax_number) values ('Societe Fictive', 'TN-FAKE-94') returning id`,
    )
  ).rows[0].id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [companyA, userA],
  );
  const addressA = (
    await q(
      `insert into core.addresses (owner_company_id, line) values ($1, 'Rue Societe') returning id`,
      [companyA],
    )
  ).rows[0].id as string;
  merchant = { userA, companyA, addressA };
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        (node.$ref as string)
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
/** The answer's body against the contract's schema (RV-12): it can fail. */
const matchesContract = (path: string, method: string, body: unknown): boolean => {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses["200"]).content["application/json"].schema,
    components: spec.components,
  });
  const ok = validate(body);
  if (!ok) console.error(JSON.stringify(validate.errors, null, 1));
  return ok as boolean;
};

const call = (method: "GET" | "POST", url: string, who: Who, body?: unknown) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.35.0.9",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      cookie: `session=${who.cookie}`,
      origin: ORIGIN,
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
  }) as unknown as Promise<{ statusCode: number; json: () => Json }>;

/** One failed pickup of `order`: the mission, its photo and its reason, as LIV-04 writes them. */
async function failedMission(order: string, at = clock.now - 2 * DAY): Promise<string> {
  const mission = (
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, end_reason, offered_at, accepted_at, arrived_at, finished_at)
       values ($1, $2, 'pickup', 'finished', 'pickupFailed', $3, $3, $3, $3) returning id`,
      [order, driver, new Date(at).toISOString()],
    )
  ).rows[0].id as string;
  const file = (
    await q(
      `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
       values ($1, 'image/jpeg', 2000, $2, now()) returning id`,
      [`photo/${randomUUID()}`, "a".repeat(64)],
    )
  ).rows[0].id as string;
  const photo = (
    await q(
      `insert into core.mission_photos (mission_id, file_id, driver_id) values ($1, $2, $3) returning id`,
      [mission, file, driver],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.mission_failures (order_id, mission_id, driver_id, client_event_id, reason_code, reason_note, photo_id, occurred_at, received_at)
     values ($1, $2, $3, $4, 'other', 'porte fermée', $5, $6, $6)`,
    [order, mission, driver, randomUUID(), photo, new Date(at).toISOString()],
  );
  return mission;
}

type Seed = {
  owner?: Awaited<ReturnType<typeof individual>>;
  segment?: "b2b" | "b2c";
  paymentMode?: "cashPickup" | "account";
  total?: number;
};
/** An order in `pickup_failed` with its failed pickup. */
async function failedOrder(o: Seed = {}, at?: number) {
  const order = await seedOrder(testDb, merchant, o.owner ?? priv, {
    segment: o.segment ?? "b2c",
    total: o.total ?? 20000,
    paymentMode: o.paymentMode,
  });
  await q(
    "update core.orders set status = 'pickup_failed', pickup_slot_start = $2, pickup_slot_end = $3 where id = $1",
    [
      order.id,
      new Date(clock.now - 2 * DAY).toISOString(),
      new Date(clock.now - 2 * DAY + 3_600_000).toISOString(),
    ],
  );
  return { ...order, mission: await failedMission(order.id, at) };
}
const decide = (mission: string, decision: string, who: Who = ops) =>
  call("POST", `/v1/failed-pickups/${mission}/fee`, who, { decision });
const reschedule = async (order: string) => {
  const res = await call("POST", `/v1/orders/${order}/reschedule`, ops, {
    from: "pickup_failed",
    slot: {
      start_at: new Date(clock.now + DAY).toISOString(),
      end_at: new Date(clock.now + DAY + 3_600_000).toISOString(),
    },
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
};
const end = (order: string, status: string) =>
  q("update core.orders set status = $2 where id = $1", [order, status]);
const cancel = async (order: string, who: Who, fee: string) => {
  const res = await call("POST", `/v1/orders/${order}/cancel`, who, {
    accepted_fee: fee,
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
};
const invoiceOf = async (order: string) =>
  (
    await rows(
      "select id, issued_at, net_millimes, total_millimes, due_millimes from gestion.invoices where source_order_id = $1",
      [order],
    )
  )[0];
const linesOf = async (invoice: string) =>
  (
    await rows(
      "select kind, net_millimes, parcel_id, parcel_index from gestion.invoice_lines where invoice_id = $1 order by kind, net_millimes",
      [invoice],
    )
  ).map((l) => [l.kind, Number(l.net_millimes), l.parcel_id, l.parcel_index]);
const draftLines = async (order: string) =>
  (
    await rows(
      `select d.period, l.kind, l.net_millimes from gestion.invoice_draft_lines l join gestion.invoice_drafts d on d.id = l.draft_id
        where l.order_id = $1 order by l.position`,
      [order],
    )
  ).map((l) => [l.period, l.kind, Number(l.net_millimes)]);
const snapshot = async (order: string) => ({
  fees: await rows(
    "select mission_id, decision, amount_millimes from core.pickup_fees where order_id = $1 order by mission_id",
    [order],
  ),
  invoices: await rows("select id from gestion.invoices where source_order_id = $1", [order]),
  drafts: await draftLines(order),
  audits: await rows(
    "select id from gestion.audit_events where action = 'pickupFeeDecided' and entity_id = $1",
    [order],
  ),
});
const travelFees = async (order: string, who: Who) => {
  const res = await call("GET", `/v1/orders/${order}`, who);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  return res.json().cancel_option.travel_fees_millimes;
};

describe("T43 R505: charge or waive a failed pickup", () => {
  it("T43 R505 charge, reschedule, deliver: one invoice with a freight line and a travelFee line", async () => {
    const o = await failedOrder();
    const res = await decide(o.mission, "charge");
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(res.json()).toEqual({
      id: o.mission,
      order_id: o.id,
      fee: "charged",
      fee_millimes: 5000,
    });
    expect(matchesContract("/v1/failed-pickups/{id}/fee", "post", res.json())).toBe(true);
    expect(await invoiceOf(o.id)).toBeUndefined();
    const audit = await rows(
      "select actor_id, actor_role, details from gestion.audit_events where action = 'pickupFeeDecided' and entity = 'order' and entity_id = $1",
      [o.id],
    );
    expect(audit).toEqual([
      {
        actor_id: ops.id,
        actor_role: "operations",
        details: {
          mission_id: o.mission,
          before: "pending",
          after: "charged",
          amount_millimes: 5000,
        },
      },
    ]);
    await reschedule(o.id);
    await end(o.id, "delivered");
    const inv = (await invoiceOf(o.id))!;
    expect([
      Number(inv.net_millimes),
      Number(inv.total_millimes),
      Number(inv.due_millimes),
    ]).toEqual([25000, 25000, 25000]);
    expect(await linesOf(inv.id)).toEqual([
      ["freight", 20000, null, null],
      ["travelFee", 5000, null, null],
    ]);
    const read = await call("GET", `/v1/invoices/${inv.id}`, accountant);
    expect(read.statusCode).toBe(200);
    expect(read.json().lines.map((l: Json) => l.kind)).toEqual(["freight", "travelFee"]);
    expect(matchesContract("/v1/invoices/{id}", "get", read.json())).toBe(true);
  });

  it("T43 R505 charge then the customer cancels (back office decides): an invoice of the travel fee only", async () => {
    const o = await failedOrder();
    expect((await decide(o.mission, "charge")).statusCode).toBe(200);
    await cancel(o.id, customer, "backOfficeDecides");
    const inv = (await invoiceOf(o.id))!;
    expect(Number(inv.total_millimes)).toBe(5000);
    expect(await linesOf(inv.id)).toEqual([["travelFee", 5000, null, null]]);
  });

  it("T43 R505 the customer cancels then staff charge: the invoice is made at once, dated at the decision", async () => {
    const o = await failedOrder();
    await cancel(o.id, customer, "backOfficeDecides");
    expect(await invoiceOf(o.id)).toBeUndefined();
    clock.now += 3 * DAY;
    try {
      expect((await decide(o.mission, "charge")).statusCode).toBe(200);
      const inv = (await invoiceOf(o.id))!;
      expect(new Date(inv.issued_at).toISOString()).toBe(new Date(clock.now).toISOString());
      expect(await linesOf(inv.id)).toEqual([["travelFee", 5000, null, null]]);
    } finally {
      clock.now -= 3 * DAY;
    }
  });

  it("T43 R505 the customer cancels then staff waive: no invoice", async () => {
    const o = await failedOrder();
    await cancel(o.id, customer, "backOfficeDecides");
    const res = await decide(o.mission, "waive", agent);
    expect(res.json()).toEqual({ id: o.mission, order_id: o.id, fee: "waived", fee_millimes: 0 });
    expect(await invoiceOf(o.id)).toBeUndefined();
  });

  it("T43 R505 two failures, one charged and one pending: billed only at the last decision", async () => {
    const o = await failedOrder();
    const second = await failedMission(o.id, clock.now - DAY);
    expect((await decide(o.mission, "charge")).statusCode).toBe(200);
    await cancel(o.id, customer, "backOfficeDecides");
    expect(await invoiceOf(o.id)).toBeUndefined();
    expect((await decide(second, "charge", logistics)).statusCode).toBe(200);
    const inv = (await invoiceOf(o.id))!;
    expect(Number(inv.total_millimes)).toBe(10000);
    expect(await linesOf(inv.id)).toEqual([
      ["travelFee", 5000, null, null],
      ["travelFee", 5000, null, null],
    ]);
  });

  it("T43 R505 a free cancel after a reschedule with a pending fee: no invoice until the decision", async () => {
    const o = await failedOrder();
    await reschedule(o.id);
    await cancel(o.id, customer, "none");
    expect(await invoiceOf(o.id)).toBeUndefined();
    expect((await decide(o.mission, "charge", admin)).statusCode).toBe(200);
    expect(await linesOf((await invoiceOf(o.id))!.id)).toEqual([["travelFee", 5000, null, null]]);
  });

  it("T43 R505 cancel with the fee applying and a charged travel fee: two lines; the pending one is not billable", async () => {
    const o = await failedOrder();
    const second = await failedMission(o.id, clock.now - DAY);
    expect((await decide(o.mission, "charge")).statusCode).toBe(200);
    await cancel(o.id, ops, "backOfficeDecides");
    // the second order: the cancellation fee applies (written as cancel_order would leave it)
    const p = await failedOrder();
    expect((await decide(p.mission, "charge")).statusCode).toBe(200);
    const pending = await failedMission(p.id, clock.now - DAY);
    await q(
      "update core.orders set status = 'canceled', cancel_fee = 'applies', cancel_fee_millimes = 3000, canceled_at = now() where id = $1",
      [p.id],
    );
    const inv = (await invoiceOf(p.id))!;
    expect(Number(inv.total_millimes)).toBe(8000);
    expect(await linesOf(inv.id)).toEqual([
      ["cancelFee", 3000, null, null],
      ["travelFee", 5000, null, null],
    ]);
    const res = await decide(pending, "charge");
    expect([res.statusCode, res.json().error.fields]).toEqual([
      409,
      [{ name: "decision", reason: "notBillable" }],
    ]);
    expect((await decide(second, "waive")).statusCode).toBe(200);
    expect(await linesOf((await invoiceOf(o.id))!.id)).toEqual([["travelFee", 5000, null, null]]);
  });

  it("T43 R505 lost: no invoice, and the pending fee is not billable", async () => {
    const o = await failedOrder();
    expect((await decide(o.mission, "charge")).statusCode).toBe(200);
    const pending = await failedMission(o.id, clock.now - DAY);
    await end(o.id, "lost");
    expect(await invoiceOf(o.id)).toBeUndefined();
    const before = await snapshot(o.id);
    const res = await decide(pending, "charge");
    expect([res.statusCode, res.json().error.fields]).toEqual([
      409,
      [{ name: "decision", reason: "notBillable" }],
    ]);
    expect(await snapshot(o.id)).toEqual(before);
  });

  it("T43 R505 an order on account: the travel fee goes to the draft of the month of the decision", async () => {
    const o = await failedOrder({ segment: "b2b", paymentMode: "account" });
    await cancel(o.id, ops, "backOfficeDecides");
    expect(await draftLines(o.id)).toEqual([]);
    clock.now += 40 * DAY;
    try {
      expect((await decide(o.mission, "charge")).statusCode).toBe(200);
    } finally {
      clock.now -= 40 * DAY;
    }
    expect(await draftLines(o.id)).toEqual([["2027-04", "travelFee", 5000]]);
    expect(await invoiceOf(o.id)).toBeUndefined();
  });

  it("T43 R505 an order on account delivered after a charge: freight then travelFee in the draft", async () => {
    const o = await failedOrder({ segment: "b2b", paymentMode: "account" });
    expect((await decide(o.mission, "charge")).statusCode).toBe(200);
    await end(o.id, "delivered");
    expect((await draftLines(o.id)).map((l) => [l[1], l[2]])).toEqual([
      ["freight", 20000],
      ["travelFee", 5000],
    ]);
  });

  it("T43 R505 staff cancel with no fee waives every pending fee, keeps the charged ones and bills them at that cancel", async () => {
    const o = await failedOrder();
    expect((await decide(o.mission, "charge")).statusCode).toBe(200);
    const second = await failedMission(o.id, clock.now - DAY);
    await cancel(o.id, agent, "none");
    expect(
      await rows(
        "select decision, amount_millimes::int as a, decided_by from core.pickup_fees where mission_id = $1",
        [second],
      ),
    ).toEqual([{ decision: "waived", a: 0, decided_by: agent.id }]);
    expect(
      (
        await rows(
          "select details from gestion.audit_events where action = 'pickupFeeDecided' and entity_id = $1 and details ->> 'after' = 'waived'",
          [o.id],
        )
      ).length,
    ).toBe(1);
    expect(await linesOf((await invoiceOf(o.id))!.id)).toEqual([["travelFee", 5000, null, null]]);
  });

  it("T43 R505 the same decision again is a replay, the other is alreadyDecided, an ended order notBillable: nothing written", async () => {
    const o = await failedOrder();
    await cancel(o.id, customer, "backOfficeDecides");
    const first = await decide(o.mission, "charge");
    const before = await snapshot(o.id);
    const replay = await decide(o.mission, "charge", admin);
    expect([replay.statusCode, replay.json()]).toEqual([200, first.json()]);
    const conflict = await decide(o.mission, "waive");
    expect([conflict.statusCode, conflict.json().error.code, conflict.json().error.fields]).toEqual(
      [409, "STATE_CONFLICT", [{ name: "decision", reason: "alreadyDecided" }]],
    );
    expect(await snapshot(o.id)).toEqual(before);
    const d = await failedOrder();
    await end(d.id, "delivered");
    const late = await decide(d.mission, "waive");
    expect([late.statusCode, late.json().error.fields]).toEqual([
      409,
      [{ name: "decision", reason: "notBillable" }],
    ]);
    expect((await snapshot(d.id)).fees).toEqual([]);
  });

  it("T43 R505 unknown, malformed or a mission that did not fail: 404 or 400, nothing written", async () => {
    expect((await decide(randomUUID(), "charge")).statusCode).toBe(404);
    expect((await decide("x", "charge")).statusCode).toBe(400);
    const o = await failedOrder();
    expect((await decide(o.mission, "maybe")).statusCode).toBe(400);
    const open = (
      await q(
        `insert into core.missions (order_id, driver_id, kind, status) values ($1, $2, 'pickup', 'proposed') returning id`,
        [o.id, driver],
      )
    ).rows[0].id as string;
    expect((await decide(open, "charge")).statusCode).toBe(404);
    expect((await snapshot(o.id)).fees).toEqual([]);
  });

  it("T43 R505 DR09 DR10 every role: operations, agent, logistics and admin decide; customer_service reads only; the others get 403", async () => {
    for (const who of [ops, agent, logistics, admin]) {
      const o = await failedOrder();
      expect((await decide(o.mission, "charge", who)).statusCode).toBe(200);
    }
    const o = await failedOrder();
    for (const who of [
      serviceDesk,
      accountant,
      management,
      customer,
      await session(merchant.userA),
    ]) {
      expect((await decide(o.mission, "charge", who)).statusCode).toBe(403);
    }
    expect((await snapshot(o.id)).fees).toEqual([]);
    for (const who of [ops, agent, logistics, admin, serviceDesk])
      expect((await call("GET", "/v1/failed-pickups?fee=pending", who)).statusCode).toBe(200);
    for (const who of [accountant, management, customer])
      expect((await call("GET", "/v1/failed-pickups?fee=pending", who)).statusCode).toBe(403);
    // RV-19: the definers read the stored account, not the claim
    const claim = { user: customer.id, role: "operations" };
    expect(
      await codeOf(
        asApp(testDb, claim, `select core.decide_pickup_fee('${o.mission}', 'charge', now())`),
      ),
    ).toBe("42501");
    expect(
      await codeOf(
        asApp(testDb, claim, "select * from core.failed_pickups('pending', null, null, 10)"),
      ),
    ).toBe("42501");
  });

  it("T43 R505 the amount is the one of the settings when the order was created; 0 bills nothing", async () => {
    const o = await failedOrder();
    await q("update core.pricing_settings set travel_fee_millimes = 7000");
    try {
      expect((await decide(o.mission, "charge")).json().fee_millimes).toBe(5000);
      const n = await failedOrder();
      expect((await decide(n.mission, "charge")).json().fee_millimes).toBe(7000);
      const catalog = await call("GET", "/v1/services", customer);
      expect(catalog.json().extras).toContainEqual({ code: "failedPickup", fee_millimes: 7000 });
      await q("update core.pricing_settings set travel_fee_millimes = 0");
      const z = await failedOrder();
      expect((await decide(z.mission, "charge")).json()).toMatchObject({
        fee: "charged",
        fee_millimes: 0,
      });
      await cancel(z.id, customer, "backOfficeDecides");
      expect(await invoiceOf(z.id)).toBeUndefined();
    } finally {
      await q("update core.pricing_settings set travel_fee_millimes = 5000");
    }
  });

  it("T43 R505 travel_fees_millimes: charged plus pending, waived 0, for the owner and staff", async () => {
    const o = await failedOrder();
    const second = await failedMission(o.id, clock.now - DAY);
    expect([await travelFees(o.id, customer), await travelFees(o.id, ops)]).toEqual([10000, 10000]);
    await decide(o.mission, "charge");
    await decide(second, "waive");
    expect(await travelFees(o.id, customer)).toBe(5000);
    expect((await call("GET", `/v1/orders/${o.id}`, other)).statusCode).toBe(404);
    const none = await seedOrder(testDb, merchant, priv, { segment: "b2c" });
    await q(
      "update core.orders set pickup_slot_start = now(), pickup_slot_end = now() + interval '1 hour' where id = $1",
      [none.id],
    );
    expect(await travelFees(none.id, serviceDesk)).toBe(0);
    const list = await call("GET", "/v1/orders?limit=100", customer);
    const byId = new Map(
      list.json().items.map((i: Json) => [i.id, i.cancel_option.travel_fees_millimes]),
    );
    expect([byId.get(o.id), byId.get(none.id)]).toEqual([5000, 0]);
    // another customer gets nothing from the definer
    expect(
      await asApp(
        testDb,
        { user: other.id, role: "individual" },
        `select * from core.order_travel_fees(array['${o.id}']::uuid[])`,
      ),
    ).toEqual([]);
  });

  it("T43 R505 travel_fees_millimes: with the cancellation fee (the driver arrived again) only the charged fees count", async () => {
    const o = await failedOrder();
    await failedMission(o.id, clock.now - DAY);
    await decide(o.mission, "charge");
    await q("update core.orders set status = 'assigned' where id = $1", [o.id]);
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, accepted_at, arrived_at)
         select order_id, driver_id, 'pickup', 'arrived', now(), now() from core.missions where id = $1`,
      [o.mission],
    );
    const res = await call("GET", `/v1/orders/${o.id}`, customer);
    expect(res.json().cancel_option).toEqual({
      option: "withFee",
      fee_millimes: 5000,
      travel_fees_millimes: 5000,
    });
  });

  it("T43 R505 R105 a charged fee not billed yet blocks closing the account; a pending one does not, and can no longer be charged", async () => {
    const claim = (who: Who) => ({ user: who.id, role: "individual" });
    const close = async (who: Who) =>
      (await asApp(testDb, claim(who), "select core.close_account() as r"))[0]!.r;
    const oneSeed = await individual(testDb);
    const one = await session(oneSeed.owner);
    const o = await failedOrder({ owner: oneSeed });
    const second = await failedMission(o.id, clock.now - DAY);
    expect((await decide(o.mission, "charge")).statusCode).toBe(200);
    await cancel(o.id, one, "backOfficeDecides");
    expect(await close(one)).toBe("amountDue");
    expect((await decide(second, "waive")).statusCode).toBe(200);
    expect(await close(one)).toBe("amountDue"); // billed now, unpaid

    const twoSeed = await individual(testDb);
    const two = await session(twoSeed.owner);
    const p = await failedOrder({ owner: twoSeed });
    await cancel(p.id, two, "backOfficeDecides");
    expect(await close(two)).toBe("closed");
    const late = await decide(p.mission, "charge");
    expect([late.statusCode, late.json().error.fields[0].reason]).toEqual([409, "notBillable"]);
    expect(await invoiceOf(p.id)).toBeUndefined();
  });

  it("T43 R505 RV-21 the app login cannot write the fees; another customer reads none; no one updates or deletes a row", async () => {
    const o = await failedOrder();
    await decide(o.mission, "charge");
    const claim = { user: ops.id, role: "operations" };
    for (const sql of [
      `insert into core.pickup_fees (mission_id, order_id, decision, amount_millimes, decided_by, decided_at) values ('${o.mission}', '${o.id}', 'waived', 0, '${ops.id}', now())`,
      `update core.pickup_fees set amount_millimes = 0`,
      `delete from core.pickup_fees`,
      `update core.orders set travel_fee_millimes = 0`,
      `update core.pricing_settings set travel_fee_millimes = 0`,
    ])
      expect(await codeOf(asApp(testDb, claim, sql)), sql).toBe("42501");
    expect(
      await asApp(testDb, { user: other.id, role: "individual" }, "select * from core.pickup_fees"),
    ).toEqual([]);
    for (const sql of [
      "update core.pickup_fees set amount_millimes = 1",
      "delete from core.pickup_fees",
      "truncate core.pickup_fees",
    ])
      expect(await codeOf(q(sql)), sql).toBe("23001");
    // RV-23: the columns are not null or checked for NULL on purpose
    expect(await codeOf(q("update core.pricing_settings set travel_fee_millimes = null"))).toBe(
      "23502",
    );
    expect(await codeOf(q("update core.pricing_settings set travel_fee_millimes = -1"))).toBe(
      "23514",
    );
  });

  it("T43 R505 two concurrent decisions give one row and one invoice", async () => {
    const o = await failedOrder();
    await cancel(o.id, customer, "backOfficeDecides");
    const res = await Promise.all([decide(o.mission, "charge"), decide(o.mission, "waive", agent)]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await snapshot(o.id)).fees.length).toBe(1);
    expect((await snapshot(o.id)).invoices.length).toBeLessThanOrEqual(1);
  });

  it("T43 R505 the queue: newest failure first, pages by cursor, by fee state; a bad cursor is 400", async () => {
    // later than every other failure of this file, so they are the newest
    const a = await failedOrder({}, clock.now + 5 * DAY);
    const b = await failedOrder({}, clock.now + 6 * DAY);
    const c = await failedOrder({}, clock.now + 7 * DAY);
    const page1 = await call("GET", "/v1/failed-pickups?fee=pending&limit=2", serviceDesk);
    expect(page1.statusCode, JSON.stringify(page1.json())).toBe(200);
    expect(matchesContract("/v1/failed-pickups", "get", page1.json())).toBe(true);
    expect(page1.json().items.map((i: Json) => i.id)).toEqual([c.mission, b.mission]);
    expect(page1.json().items[0]).toMatchObject({
      order_id: c.id,
      tracking_number: c.tracking,
      order_status: "pickup_failed",
      driver_name: "Chauffeur Test",
      fee: "pending",
      fee_millimes: 5000,
      failure: { reason_code: "other", reason_note: "porte fermée" },
    });
    const page2 = await call(
      "GET",
      `/v1/failed-pickups?fee=pending&limit=2&cursor=${page1.json().next_cursor}`,
      serviceDesk,
    );
    expect(page2.json().items[0].id).toBe(a.mission);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Json = (
        await call(
          "GET",
          `/v1/failed-pickups?fee=pending&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
          ops,
        )
      ).json();
      seen.push(...page.items.map((i: Json) => i.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect([seen.slice(0, 3), new Set(seen).size]).toEqual([
      [c.mission, b.mission, a.mission],
      seen.length,
    ]);
    await decide(a.mission, "charge");
    await decide(b.mission, "waive");
    const state = async (fee: string) =>
      (await call("GET", `/v1/failed-pickups?fee=${fee}&limit=100`, ops))
        .json()
        .items.map((i: Json) => [i.id, i.fee, i.fee_millimes]);
    const pending = (await state("pending")).map((i: unknown[]) => i[0]);
    expect([pending.includes(a.mission), pending.includes(b.mission), pending[0]]).toEqual([
      false,
      false,
      c.mission,
    ]);
    expect(await state("charged")).toContainEqual([a.mission, "charged", 5000]);
    expect(await state("waived")).toContainEqual([b.mission, "waived", 5000]);
    for (const cursor of ["nope", Buffer.from("x|y").toString("base64url")])
      expect(
        (await call("GET", `/v1/failed-pickups?fee=pending&cursor=${cursor}`, ops)).statusCode,
      ).toBe(400);
    expect((await call("GET", "/v1/failed-pickups", ops)).statusCode).toBe(400);
  });
});
