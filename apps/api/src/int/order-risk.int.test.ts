/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// RA6 (R209, BO-05, issue #106): the system leaves the order of a late payer, or of a customer whose orders are refused, to an agent.
// Every order here would be confirmed without that: verified phone, both addresses pinned, under the cap.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const DAY = 86_400_000;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true)`,
    [randomUUID()],
  );
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: "https://app.gofast.example", guest: auth.csrf }),
    merchantsOptions({ db: appDb, redis, imports: { redis, authSecret: SECRET } }),
    paymentsOptions({ db: appDb }),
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
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Json = Record<string, any>;
type Res = { statusCode: number; body: string; json: () => any };
let calls = 0;
const call = (method: "GET" | "POST", url: string, cookie?: string, body?: unknown) =>
  app.inject({
    method,
    url,
    remoteAddress: `10.43.${Math.floor(++calls / 200)}.${calls % 200}`, // no per-address limit between the tests
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      origin: ORIGIN,
      ...(cookie ? { cookie: `session=${cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;

type Who = { id: string; cookie: string; phone: string; company: string | null };
async function signIn(id: string, staffAccount: boolean): Promise<string> {
  const v = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, staffAccount, v);
}
async function staff(role: string): Promise<Who> {
  const id = await account(testDb, role);
  return { id, phone: "", company: null, cookie: await signIn(id, true) };
}
async function verified(id: string, company: string | null): Promise<Who> {
  await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  const phone = (await q("select phone_e164 from core.accounts where id = $1", [id])).rows[0]
    .phone_e164 as string;
  return { id, company, phone, cookie: await signIn(id, false) };
}
const customer = async () => verified(await account(testDb, "individual"), null);
/** A merchant with an approved contract whose terms are 0 days: an invoice is due the day it is issued. */
async function merchant(): Promise<Who> {
  const id = await account(testDb, "merchant");
  const company = (
    await q("insert into core.companies (legal_name) values ('Boutique Fictive') returning id")
  ).rows[0].id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, id],
  );
  const contract = (
    await q(
      "insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by) values ($1, 1000000000, 0, 'weekly', $2) returning id",
      [company, id],
    )
  ).rows[0].id as string;
  await q(
    "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
    [contract, id],
  );
  return verified(id, company);
}

const hoursAhead = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
async function orderBody(sender: { phone: string }, over: Json = {}, pinned = true): Promise<Json> {
  const zone = (await q("select id from core.zones limit 1")).rows[0].id as string;
  const departure = pinned
    ? { text: "12 Rue Test Risque", pin: { x: 10.05, y: 36.05 } }
    : { text: "12 Rue Test Risque", zone_id: zone };
  const arrival = { text: "34 Avenue Test Risque", pin: { x: 10.06, y: 36.05 } };
  const res = await call("POST", "/v1/quotes", undefined, {
    service: "standard",
    parcel_type: "small",
    parcels: [{ weight_g: 1000 }],
    departure,
    arrival,
  });
  expect(res.statusCode, res.body).toBe(201);
  const quote = res.json();
  return {
    quote_id: quote.id,
    accepted_total_millimes: quote.total_millimes,
    sender: {
      name: "Expéditeur Test",
      phone: sender.phone,
      address: departure,
      slot: { start_at: hoursAhead(24), end_at: hoursAhead(26) },
    },
    recipient: {
      name: "Destinataire Test",
      phone: "+21620999001",
      address: arrival,
      sms_locale: "fr",
    },
    parcel: {
      type: "small",
      parcels: [{ weight_g: 1000 }],
      content: "Documents",
      fragile: false,
      packaging: false,
    },
    service: { code: "standard" },
    payment_mode: "cashPickup",
    terms_accepted: true,
    ...over,
  };
}
async function place(who: Who, over: Json = {}, pinned = true): Promise<Json> {
  const res = await call("POST", "/v1/orders", who.cookie, await orderBody(who, over, pinned));
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}
const stored = async (id: string) =>
  (await q("select status, hold_reasons from core.orders where id = $1", [id])).rows[0] as {
    status: string;
    hold_reasons: string[];
  };
const CONFIRMED = { status: "confirmed", hold_reasons: [] };
const waits = (...reasons: string[]) => ({ status: "received", hold_reasons: reasons });
const nextOf = async (who: Who) => stored((await place(who)).id as string);

/** The history rows as `mission_delivery_failed` (0049) writes them, one per refused parcel. */
async function refused(
  orderId: string,
  opts: { at?: Date; reason?: string; parcels?: number; pickup?: boolean } = {},
): Promise<void> {
  const { at = new Date(Date.now() - DAY), reason = "recipientRefused", parcels = 1 } = opts;
  for (let i = 0; i < parcels; i += 1)
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at, received_at, reason_code)
         values ($1, $2, gen_random_uuid(), $3, $4, $5, $5, $6)`,
      opts.pickup
        ? [orderId, "order", "assigned", "pickup_failed", at, reason]
        : [orderId, "parcel", "in_transit", "delivery_failed", at, reason],
    );
}
/** A customer with `n` refused orders, each placed (and confirmed) before its refusal. */
async function refusedCustomer(n: number, who?: Who): Promise<Who> {
  const c = who ?? (await customer());
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) ids.push((await place(c)).id as string);
  for (const id of ids) await refused(id);
  return c;
}
async function setting(name: string, value: number | null): Promise<void> {
  const admin = await staff("admin");
  const approver = await staff("management");
  const asked = await call("POST", "/v1/setting-changes", admin.cookie, { setting: name, value });
  expect(asked.statusCode, asked.body).toBe(201);
  const done = await call(
    "POST",
    `/v1/setting-changes/${asked.json().id}/approve`,
    approver.cookie,
  );
  expect(done.statusCode, done.body).toBe(200);
}

describe("R209 BO-05: a late payer's order waits for an agent", () => {
  it("R209 BO-05: a merchant's overdue monthly invoice holds a cash order; one not due yet does not; once paid, the next is confirmed", async () => {
    const accountant = await staff("accountant");
    const bill = async (m: Who, ago: string): Promise<{ id: string; due: number }> => {
      await place(m, { payment_mode: "account" });
      await q("alter table core.orders disable trigger orders_touch");
      try {
        await q(
          "update core.orders set status = 'delivered', ended_at = now() - interval '62 days' where owner_company_id = $1",
          [m.company],
        );
      } finally {
        await q("alter table core.orders enable trigger orders_touch");
      }
      const draft = (
        await q("select id from gestion.invoice_drafts where company_id = $1", [m.company])
      ).rows[0].id as string;
      await appDb.withActor(
        { userId: accountant.id, accountId: accountant.id, role: "accountant" },
        (tx) =>
          tx.execute(
            sql`select gestion.issue_invoice_draft(${draft}::uuid, now() - ${ago}::interval)`,
          ),
      );
      const row = (
        await q("select id, due_millimes from gestion.invoices where company_id = $1", [m.company])
      ).rows[0];
      return { id: row.id as string, due: Number(row.due_millimes) };
    };

    const onTime = await merchant();
    await bill(onTime, "0 seconds"); // due today: not late
    expect(await nextOf(onTime)).toEqual(CONFIRMED);

    const late = await merchant();
    const invoice = await bill(late, "31 days");
    expect(await nextOf(late)).toEqual(waits("latePayment"));
    const paid = await call("POST", "/v1/payments", accountant.cookie, {
      invoice_id: invoice.id,
      amount_millimes: invoice.due,
      method: "transfer",
      reference: "VIR-FAKE-106",
      paid_on: new Date(Date.now() - DAY).toISOString().slice(0, 10),
    });
    expect(paid.statusCode, paid.body).toBe(201);
    expect(await nextOf(late)).toEqual(CONFIRMED);
  });
});

describe("R209 BO-05: repeated refusals", () => {
  it("R209 BO-05: 3 refused orders hold the next one, 2 do not; another customer's refusals do not count", async () => {
    const three = await refusedCustomer(3);
    expect(await nextOf(three)).toEqual(waits("repeatedRefusals"));
    const two = await refusedCustomer(2); // the refusals of `three` are there, and are not this customer's
    expect(await nextOf(two)).toEqual(CONFIRMED);
  });

  it("R209 BO-05: a company's refused orders count for its next order", async () => {
    const m = await refusedCustomer(3, await merchant());
    expect(await nextOf(m)).toEqual(waits("repeatedRefusals"));
  });

  it("R209 BO-05: a third refusal outside the window, or for another reason, or at pickup, does not count", async () => {
    const c = await refusedCustomer(2);
    const outside = await place(c);
    await refused(outside.id, { at: new Date(Date.now() - 30 * DAY - 3_600_000) });
    const other = await place(c);
    await refused(other.id, { reason: "recipientAbsent" });
    const pickup = await place(c);
    await refused(pickup.id, { pickup: true });
    expect(await nextOf(c)).toEqual(CONFIRMED);
  });

  it("R209 BO-05: one order with 3 refused parcels or tries counts once", async () => {
    const c = await customer();
    await refused((await place(c)).id, { parcels: 3 });
    expect(await nextOf(c)).toEqual(CONFIRMED);
  });

  it("R209 BO-05: no limit, the check is off; the count and the window change by request and approval", async () => {
    const c = await refusedCustomer(2);
    const old = await place(c);
    await refused(old.id, { at: new Date(Date.now() - 40 * DAY) });
    try {
      expect(await nextOf(c)).toEqual(CONFIRMED);
      await setting("auto_confirm_refusals_days", 60);
      expect(await nextOf(c)).toEqual(waits("repeatedRefusals"));
      await setting("auto_confirm_refusals_days", 30);
      await setting("auto_confirm_refusals_count", 2);
      expect(await nextOf(c)).toEqual(waits("repeatedRefusals"));
      await setting("auto_confirm_refusals_count", null);
      expect(await nextOf(c)).toEqual(CONFIRMED);
    } finally {
      await q(
        "update core.pricing_settings set auto_confirm_refusals_count = 3, auto_confirm_refusals_days = 30",
      );
    }
  });
});

describe("R209 BO-05: what each side sees of a held order", () => {
  it("R209 BO-05: staff read the reasons; the owner and the create response do not; an agent confirms as before", async () => {
    const agent = await staff("agent");
    const c = await refusedCustomer(3);
    const res = await call("POST", "/v1/orders", c.cookie, await orderBody(c));
    expect(res.statusCode).toBe(201);
    expect(res.body).not.toContain("hold_reasons");
    const id = res.json().id as string;

    const seen = await call("GET", `/v1/orders/${id}`, agent.cookie);
    expect(seen.json().staff.hold_reasons).toEqual(["repeatedRefusals"]);
    const own = await call("GET", `/v1/orders/${id}`, c.cookie);
    expect(own.statusCode).toBe(200);
    expect(own.json().staff).toBeNull();
    expect(own.body).not.toContain("hold_reasons");

    const done = await call("POST", `/v1/orders/${id}/confirm`, agent.cookie);
    expect(done.statusCode, done.body).toBe(200);
    expect((await stored(id)).status).toBe("confirmed");
  });

  it("R209 BO-05 DR05: only the roles that confirm an order read the reasons; the others read none", async () => {
    const c = await refusedCustomer(3);
    const id = (await place(c)).id as string;
    for (const [role, reasons] of [
      ["agent", ["repeatedRefusals"]],
      ["operations", ["repeatedRefusals"]],
      ["admin", ["repeatedRefusals"]],
      ["logistics", []],
      ["customer_service", []],
    ] as const) {
      const seen = await call("GET", `/v1/orders/${id}`, (await staff(role)).cookie);
      expect([role, seen.statusCode, seen.json().staff?.hold_reasons]).toEqual([
        role,
        200,
        reasons,
      ]);
    }
  });

  it("R209 BO-05 BO-04: a phone order is held as well (the same insert as the web, guest and file import orders)", async () => {
    const agent = await staff("agent");
    const c = await refusedCustomer(3);
    const res = await call(
      "POST",
      "/v1/orders",
      agent.cookie,
      await orderBody(c, { customer_id: c.id }),
    );
    expect(res.statusCode, res.body).toBe(201);
    expect(await stored(res.json().id)).toEqual(waits("repeatedRefusals"));
  });

  it("R209 BO-05: an order that waits for its address keeps the reasons too", async () => {
    const c = await refusedCustomer(3);
    const order = await place(c, {}, false);
    expect(await stored(order.id)).toEqual(waits("repeatedRefusals", "addressUnpinned"));
  });
});

describe("R209 BO-05: the two definers", () => {
  const as = (who: Who, role = "individual") =>
    ({ userId: who.id, accountId: who.id, role }) as any;
  const risk = (who: Who, id: string, at: Date) =>
    appDb.withActor(as(who), async (tx) => {
      const r = await tx.execute(
        sql`select late_payment, refusals from core.order_risk(${id}::uuid, ${at.toISOString()}::timestamptz)`,
      );
      return r.rows[0] as { late_payment: boolean; refusals: number };
    });
  const hold = (who: Who, id: string, reasons: string) =>
    appDb.withActor(as(who), (tx) =>
      tx.execute(sql`select core.hold_order(${id}::uuid, ${reasons}::text[])`),
    );
  const causeOf = async (work: Promise<unknown>) =>
    work.then(
      () => "no error",
      (e: any) => String(e.cause?.message ?? e.message),
    );

  it("R209 BO-05: a refusal dated after the order does not count", async () => {
    const c = await refusedCustomer(1);
    const order = await place(c, {}, false);
    expect((await risk(c, order.id, new Date())).refusals).toBe(1);
    expect((await risk(c, order.id, new Date(Date.now() - 2 * DAY))).refusals).toBe(0);
  });

  it("R209 BO-05: a refusal at exactly the start of the window counts; a second later it has left it", async () => {
    const c = await customer();
    const first = await place(c);
    const at = new Date("2026-03-01T10:00:00Z");
    await refused(first.id, { at });
    const end = at.getTime() + 30 * DAY;
    expect(await risk(c, first.id, new Date(end))).toEqual({ late_payment: false, refusals: 1 });
    expect(await risk(c, first.id, new Date(end + 1000))).toEqual({
      late_payment: false,
      refusals: 0,
    });
  });

  it("R209 BO-05 R605: a private customer's unpaid return fee is a late payment (R605 already refuses their next cash order)", async () => {
    const c = await customer();
    const first = await place(c);
    await q(
      `insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes)
         select p.id, p.order_id, $2, 5000 from core.parcels p where p.order_id = $1`,
      [first.id, c.id],
    );
    expect(await risk(c, first.id, new Date())).toEqual({ late_payment: true, refusals: 0 });
    const next = await call("POST", "/v1/orders", c.cookie, await orderBody(c));
    expect(next.statusCode).toBe(422);
    expect(next.json().error.fields).toEqual([{ name: "payment_mode", reason: "returnFeeDue" }]);
  });

  it("R209 BO-05: only the creator of the order gets an answer, and only a received order is held", async () => {
    const owner = await customer();
    const other = await customer();
    const order = await place(owner, {}, false);
    expect(await causeOf(risk(other, order.id, new Date()))).toMatch(/order not found/);
    expect(await causeOf(hold(other, order.id, "{latePayment}"))).toMatch(/order not found/);
    expect(await stored(order.id)).toEqual(waits("addressUnpinned"));
    expect(await causeOf(hold(owner, order.id, "{somethingElse}"))).toMatch(/orders_hold_reasons/);
    const done = await place(owner);
    expect(await causeOf(hold(owner, done.id, "{latePayment}"))).toMatch(/order state conflict/);
    expect(await stored(done.id)).toEqual(CONFIRMED);
  });
});

describe("PRO-03 CMD-02 R209: an order from a pinned pickup point", () => {
  it("is confirmed by the server alone; without the pickup pin it waits", async () => {
    const m = await merchant();
    const made = await call("POST", "/v1/me/pickup-points", m.cookie, {
      label: "Boutique",
      text: "12 Rue Test Risque",
      pin: { x: 10.05, y: 36.05 },
    });
    expect(made.statusCode, made.body).toBe(201);
    const [point] = (await call("GET", "/v1/me/pickup-points", m.cookie)).json() as Json[];
    const zone = (await q("select id from core.zones limit 1")).rows[0].id as string;
    const from = async (pin: Json | null) => {
      const address = { text: point!.text as string, ...(pin ? { pin } : { zone_id: zone }) };
      const quoted = await orderBody(m, {}, pin !== null);
      // `orderBody` pins the departure at the same place as the point: send the one read back
      const body = { ...quoted, sender: { ...quoted.sender, address } };
      const res = await call("POST", "/v1/orders", m.cookie, body);
      expect(res.statusCode, res.body).toBe(201);
      const id = res.json().id as string;
      const located = (
        await q(
          "select a.location is not null as located from core.orders o join core.addresses a on a.id = o.pickup_address_id where o.id = $1",
          [id],
        )
      ).rows[0].located as boolean;
      return [(await stored(id)).status, located];
    };
    expect(await from(point!.pin as Json)).toEqual(["confirmed", true]);
    expect(await from(null)).toEqual(["received", false]);
  });
});
