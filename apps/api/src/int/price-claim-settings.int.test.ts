/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertsOptions } from "../alerts/wiring.ts";
import { runStaffAlerts } from "../alerts/staff-alerts.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// ZA4 (DR34, A33, R205, R208, R801, R802, R804): the price and claim values as settings, asked by admin and approved by management; what
// exists keeps its own values; a request can be refused or withdrawn. Real API and database; all data is fake.

const ORIGIN = "https://gofast.example";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DEFAULTS = {
  quote_validity_minutes: 15,
  weight_tolerance_flat_g: 500,
  weight_tolerance_flat_up_to_g: 5000,
  weight_tolerance_percent: 10,
  claim_report_delay_hours: 48,
  claim_flat_cap_millimes: 100_000,
  claim_reopen_days: 30,
  claim_answer_hours: 48,
} as const;
type Name = keyof typeof DEFAULTS;
const BOUNDS: Record<Name, [string, number, number]> = {
  quote_validity_minutes: ["minutes", 5, 60],
  weight_tolerance_flat_g: ["grams", 0, 5000],
  weight_tolerance_flat_up_to_g: ["grams", 0, 999_900],
  weight_tolerance_percent: ["percent", 0, 100],
  claim_report_delay_hours: ["hours", 24, 720],
  claim_flat_cap_millimes: ["millimes", 0, 100_000_000],
  claim_reopen_days: ["days", 1, 365],
  claim_answer_hours: ["hours", 1, 720],
};

type Json = Record<string, any>;
type Who = { id: string; cookie: string; phone: string | null };

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
// RV-08: the claim services and the alert pass read this clock.
const clock = { now: Date.now() + HOUR };
const at = (ms = clock.now) => new Date(ms).toISOString();

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0] as Json;

const session = async (id: string, staff: boolean): Promise<Who> => {
  const { v, phone } = await one(
    "select extract(epoch from sessions_valid_from)::text as v, phone_e164 as phone from core.accounts where id = $1",
    [id],
  );
  return { id, phone, cookie: await new SessionStore(redis).create(id, staff, v as string) };
};
const person = async (role: string) => session(await account(testDb, role), true);
async function customer(): Promise<Who> {
  const id = await account(testDb, "individual");
  await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  return session(id, false);
}

let ip = 0;
const call = async (
  method: "GET" | "POST" | "PATCH",
  url: string,
  who?: Who,
  body?: unknown,
  key: string = randomUUID(),
): Promise<{ status: number; body: Json }> => {
  const res = await app.inject({
    method,
    url,
    remoteAddress: `10.94.${(ip += 1) % 250}.7`,
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      origin: ORIGIN,
      ...(who ? { cookie: `session=${who.cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": key } : {}),
    },
  });
  return { status: res.statusCode, body: res.json() as Json };
};
const ok = async (status: number, work: Promise<{ status: number; body: Json }>) => {
  const res = await work;
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
const refusal = (res: { status: number; body: Json }) => [
  res.status,
  res.body.error?.code,
  res.body.error?.fields?.map((f: Json) => `${f.name}:${f.reason}`),
];

let admin: Who;
let admin2: Who;
let mgmt: Who;
let ops: Who;
let sc: Who;
let cust: Who;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await q(
    `insert into core.zones (name, name_ar, name_en, governorate, area, active) values ('Alpha', 'ألفا', 'Alpha', 'Tunis',
       ST_Multi(ST_GeomFromText('POLYGON((10 36, 10.2 36, 10.2 36.1, 10 36.1, 10 36))', 4326))::geography, true)`,
  );
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const now = () => new Date(clock.now);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: ORIGIN, guest: auth.csrf }),
    claimsOptions({
      db: appDb,
      redis,
      now,
      attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
    }),
    merchantsOptions(deps),
    invoicesOptions({ db: appDb, now }),
    dispatchOptions({ authSecret: "s".repeat(40), db: appDb }),
    alertsOptions({ db: appDb, now }),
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
  [admin, admin2, mgmt, ops, sc] = [
    await person("admin"),
    await person("admin"),
    await person("management"),
    await person("operations"),
    await person("customer_service"),
  ];
  cust = await customer();
  await q("update core.pricing_settings set claims_per_hour = 1000");
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

// ---- the settings ------------------------------------------------------------------------------------------------------------------------
const ask = (setting: string, value: number | null, who = admin) =>
  call("POST", "/v1/setting-changes", who, { setting, value });
const step = (verb: string, id: string, who: Who, key?: string) =>
  call("POST", `/v1/setting-changes/${id}/${verb}`, who, undefined, key);
const approve = (id: string, who = mgmt) => step("approve", id, who);
const settingsList = async () => (await ok(200, call("GET", "/v1/settings", mgmt))).items as Json[];
const current = async (name: Name) => (await settingsList()).find((s) => s.setting === name)!;
const change = async (name: Name, value: number) => {
  if ((await current(name)).value === value) return;
  await ok(200, approve((await ok(201, ask(name, value))).id as string));
};
const restore = async () => {
  for (const name of Object.keys(DEFAULTS) as Name[]) await change(name, DEFAULTS[name]);
};

// ---- orders --------------------------------------------------------------------------------------------------------------------------------
const newQuote = () =>
  ok(
    201,
    call("POST", "/v1/quotes", cust, {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 1000 }, { weight_g: 2000 }],
      departure: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
      arrival: { text: "34 Avenue Fictive", pin: { x: 10.15, y: 36.05 } },
    }),
  );
const hoursAhead = (h: number) => new Date(Date.now() + h * HOUR).toISOString();
const placeOrder = (quote: Json) =>
  ok(
    201,
    call("POST", "/v1/orders", cust, {
      quote_id: quote.id,
      accepted_total_millimes: quote.total_millimes,
      sender: {
        name: "Expéditeur Test",
        phone: cust.phone,
        address: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
        slot: { start_at: hoursAhead(24), end_at: hoursAhead(26) },
      },
      recipient: {
        name: "Destinataire Test",
        phone: "+21620999001",
        address: { text: "34 Avenue Fictive", pin: { x: 10.15, y: 36.05 } },
        instructions: "",
        sms_locale: "fr",
        save: false,
      },
      parcel: {
        type: "small",
        parcels: [{ weight_g: 1000 }, { weight_g: 2000 }],
        content: "Documents",
        fragile: false,
        packaging: false,
      },
      service: { code: "standard" },
      payment_mode: "cashPickup",
      terms_accepted: true,
    }),
  );
const tolerances = async (order: string) =>
  ((await ok(200, call("GET", `/v1/orders/${order}`, cust))).parcels as Json[]).map(
    (p) => p.weight_tolerance_g,
  );
/** The order picked up, so its parcels can be weighed (the moves of the driver are not the subject). */
async function pickedUp(order: string): Promise<string> {
  await q("begin");
  await q("set local session_replication_role = replica");
  await q("update core.orders set status = 'picked_up' where id = $1", [order]);
  await q("update core.parcels set status = 'taken' where order_id = $1", [order]);
  await q("commit");
  return (
    await one("select id from core.parcels where order_id = $1 and weight_declared_g = 1000", [
      order,
    ])
  ).id as string;
}
const weigh = (parcel: string, weight_g: number) =>
  ok(200, call("POST", `/v1/parcels/${parcel}/weight`, ops, { from: "taken", weight_g }));
const parcelPage = (parcel: string) => ok(200, call("GET", `/v1/parcels/${parcel}`, ops));

/** A delivered order of `cust` written directly (no declared value unless given): the insert stamps the settings in force. */
let seq = 0;
async function deliveredOrder(total = 5000, value: number | null = null) {
  seq += 1;
  const code = `FG-Z${String(seq).padStart(3, "0")}-0000`;
  const address = (
    await one(
      "insert into core.addresses (owner_account_id, line, archived_at) values ($1, 'Rue Test', now()) returning id",
      [cust.id],
    )
  ).id as string;
  const recipient = (
    await one(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id, archived_at)
       values ($1, 'Destinataire Test', '+21620000077', $2, now()) returning id`,
      [cust.id, address],
    )
  ).id as string;
  const { id } = await one(
    `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, lines,
       null_lines, declared_value_millimes, pickup_address_id, recipient_id)
     values ($1, $2, $2, 'standard', 'cashPickup', 'sender', $3, $4::jsonb, '{vat,stamp}', $5, $6, $7) returning id`,
    [
      code,
      cust.id,
      total,
      JSON.stringify([
        { kind: "base", millimes: total },
        { kind: "vat", millimes: null },
        { kind: "stamp", millimes: null },
      ]),
      value,
      address,
      recipient,
    ],
  );
  await q("begin");
  await q("set local session_replication_role = replica");
  await q("update core.orders set status = 'delivered' where id = $1", [id]);
  await q("commit");
  return { id: id as string, code };
}
const invoiceOf = async (order: string) =>
  (await one("select gestion.issue_invoice($1, now()) as id", [order])).id as string;

// ---- claims ------------------------------------------------------------------------------------------------------------------------------
/** A claim with no delay (`delay`), so R801 is not in the way; opened at the clock. */
const openClaim = async (code: string) =>
  (
    await ok(
      201,
      call("POST", "/v1/tickets", cust, {
        order_code: code,
        category: "delay",
        message: "Le colis est en retard.",
      }),
    )
  ).ref as string;
const staffView = (ref: string) => ok(200, call("GET", `/v1/tickets/${ref}/staff-view`, sc));
const mine = (ref: string) => ok(200, call("GET", `/v1/tickets/${ref}`, cust));
const resolve = (ref: string) =>
  ok(200, call("PATCH", `/v1/tickets/${ref}`, sc, { state: "resolved" }));
const reopen = (ref: string) => call("POST", `/v1/tickets/${ref}/reopen`, cust);
const queue = async (view: string) =>
  ok(200, call("GET", `/v1/tickets/queue?view=${view}&limit=100`, sc));
const refs = async (view: string) => ((await queue(view)).items as Json[]).map((i) => i.ref);

describe("A33 DR34: the eight settings", () => {
  it("DR34 A33: each has its first value, unit and bounds, is never null, and changes by request and approval", async () => {
    const items = await settingsList();
    for (const [name, value] of Object.entries(DEFAULTS)) {
      const s = items.find((i) => i.setting === name)!;
      const [unit, minimum, maximum] = BOUNDS[name as Name];
      expect(s, name).toMatchObject({ value, unit, minimum, maximum, nullable: false });
      expect(refusal(await ask(name, null))[0], name).toBe(400);
      expect(refusal(await ask(name, maximum + 100))[0], name).toBe(400);
      if (minimum > 0) expect(refusal(await ask(name, minimum - 1))[0], name).toBe(400);
      await change(name as Name, maximum);
      expect((await current(name as Name)).value, name).toBe(maximum);
      await change(name as Name, value);
    }
    expect(refusal(await ask("weight_tolerance_flat_g", 450))[0]).toBe(400);
  });
});

describe("R205: the validity of a quote", () => {
  it("R205: a new quote takes the setting, the one before keeps its expiry, and the catalog announces the value in force", async () => {
    const before = await newQuote();
    const life = async (id: string) =>
      Number(
        (
          await one(
            "select extract(epoch from expires_at - quoted_at)::int as s from core.quotes where id = $1",
            [id],
          )
        ).s,
      );
    expect(await life(before.id as string)).toBe(15 * 60);
    await change("quote_validity_minutes", 30);
    await change("claim_report_delay_hours", 72);
    await change("claim_answer_hours", 12);
    expect((await ok(200, call("GET", "/v1/services", cust))).terms).toEqual({
      quote_validity_minutes: 30,
      claim_report_delay_hours: 72,
      claim_answer_hours: 12,
      promise_express_hours: 12,
      promise_standard_days: 1,
    });
    expect(await life((await newQuote()).id as string)).toBe(30 * 60);
    expect(await life(before.id as string)).toBe(15 * 60);
    // FE-02: the delays of the offers are the settings', not the code's.
    const delays =
      "update core.pricing_settings set promise_express_hours = $1, promise_standard_days = $2";
    await q(delays, [6, 3]);
    expect((await ok(200, call("GET", "/v1/services", cust))).terms).toMatchObject({
      promise_express_hours: 6,
      promise_standard_days: 3,
    });
    await q(delays, [12, 1]);
    await restore();
  });
});

describe("R208: the weight gap tolerated is the one of the order", () => {
  it("R208: a lower gap holds for a new order; an order from before keeps 500 g and 10 %, on its answers, its weighing and its page", async () => {
    const old = (await placeOrder(await newQuote())).id as string;
    expect(await tolerances(old)).toEqual([500, 500]);
    await change("weight_tolerance_flat_g", 200);
    await change("weight_tolerance_flat_up_to_g", 1500);
    await change("weight_tolerance_percent", 5);
    const fresh = (await placeOrder(await newQuote())).id as string;
    expect(await tolerances(fresh)).toEqual([200, 100]); // 1000 g flat, 2000 g at 5 %
    expect(await tolerances(old)).toEqual([500, 500]);

    const [oldParcel, freshParcel] = [await pickedUp(old), await pickedUp(fresh)];
    expect((await weigh(oldParcel, 1300)).over_tolerance).toBe(false);
    expect((await weigh(freshParcel, 1300)).over_tolerance).toBe(true);
    // the replay and the page judge by the same rule
    expect((await weigh(oldParcel, 1300)).over_tolerance).toBe(false);
    expect((await parcelPage(oldParcel)).weight_over_tolerance).toBe(false);
    expect((await parcelPage(freshParcel)).weight_over_tolerance).toBe(true);
    await restore();
  });
});

describe("R801: the report delay of the order", () => {
  /** A damage claim at `plusMs` after the delivery of the order plus `hours`. */
  async function report(
    code: string,
    deliveredAt: number,
    hours: number,
    plusMs: number,
    who = cust,
    more: Json = {},
  ) {
    clock.now = deliveredAt + hours * HOUR + plusMs;
    const found = new Date(deliveredAt - HOUR + HOUR).toISOString(); // Tunis (UTC+1) of one hour before
    return call("POST", "/v1/tickets", who, {
      ...more,
      order_code: code,
      category: "damage",
      found_on: found.slice(0, 10),
      found_time: found.slice(11, 16),
      message: "Le colis est abîmé.",
    });
  }
  async function deliveredAt(order: { id: string }, ms: number) {
    const parcel = await one(
      "insert into core.parcels (order_id, position, size, weight_declared_g, proof_level) values ($1, 1, 'small', 1000, 'codeOrPhotoWithPosition') returning id",
      [order.id],
    );
    await q(
      "insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at) values ($1, 'parcel', $2, 'delivered', $3)",
      [order.id, parcel.id, new Date(ms).toISOString()],
    );
  }

  it("R801: taken until the order's own delay to the millisecond, and refused after it, before and after a change", async () => {
    const start = clock.now;
    const delivery = Math.ceil((Date.now() + 3 * HOUR) / 60_000) * 60_000;
    const old = await deliveredOrder();
    await deliveredAt(old, delivery);
    await change("claim_report_delay_hours", 24);
    const fresh = await deliveredOrder();
    await deliveredAt(fresh, delivery);

    expect(refusal(await report(fresh.code, delivery, 24, 1))).toEqual([
      422,
      "RULE_REFUSED",
      ["found_on:reportedLate"],
    ]);
    const taken = await ok(201, report(fresh.code, delivery, 24, 0));
    expect((await mine(taken.ref as string)).report_delay_hours).toBe(24);

    expect(refusal(await report(old.code, delivery, 48, 1))[0]).toBe(422);
    const kept = await ok(201, report(old.code, delivery, 48, 0));
    expect((await mine(kept.ref as string)).report_delay_hours).toBe(48);
    const view = await staffView(kept.ref as string);
    expect([view.report_delay_hours, view.report_due_at]).toEqual([48, at(delivery + 48 * HOUR)]);
    clock.now = start;
    await restore();
  });

  it("R801 R804: staff need a reason only past the order's own delay, and the claim they open keeps the times of that day", async () => {
    const start = clock.now;
    const delivery = Math.ceil((Date.now() + 3 * HOUR) / 60_000) * 60_000;
    await change("claim_report_delay_hours", 24);
    await change("claim_answer_hours", 6);
    await change("claim_reopen_days", 3);
    const order = await deliveredOrder();
    await deliveredAt(order, delivery);
    await restore();

    // The order keeps 24 h although the setting is 48 h again.
    expect(refusal(await report(order.code, delivery, 24, 1, sc))[0]).toBe(422);
    const late = await ok(
      201,
      report(order.code, delivery, 24, 1, sc, { late_reason: "Appel tardif" }),
    );
    const view = await staffView(late.ref as string);
    expect([view.report_delay_hours, view.late_reason]).toEqual([24, "Appel tardif"]);
    // The claim takes the times of its own day, not of the order's.
    expect(
      await one("select claim_reopen_days, claim_answer_hours from core.tickets where ref = $1", [
        late.ref,
      ]),
    ).toEqual({ claim_reopen_days: 30, claim_answer_hours: 48 });
    clock.now = start;
  });
});

describe("R802: the flat cap of the order, over all its claims", () => {
  const credit = (inv: string, ref: string, total: number) =>
    call("POST", "/v1/credit-notes", sc, {
      invoice_id: inv,
      total_millimes: total,
      reason: "colis abime",
      ticket_ref: ref,
    });
  const capOf = async (ref: string) => {
    const c = (await staffView(ref)).credit as Json;
    return [c.cap_millimes, c.left_millimes];
  };

  it("R802: two claims of one order share the cap stamped on it, whatever the setting becomes", async () => {
    const old = await deliveredOrder(300_000);
    const oldInvoice = await invoiceOf(old.id);
    const first = await openClaim(old.code);
    await ok(201, credit(oldInvoice, first, 60_000));
    await change("claim_flat_cap_millimes", 20_000);
    const second = await openClaim(old.code);
    expect(await capOf(second)).toEqual([100_000, 40_000]);
    expect(refusal(await credit(oldInvoice, second, 40_001))[2]).toEqual([
      "total_millimes:exceedsClaimCap",
    ]);
    await ok(201, credit(oldInvoice, second, 40_000));

    const fresh = await deliveredOrder(300_000);
    const freshInvoice = await invoiceOf(fresh.id);
    const ref = await openClaim(fresh.code);
    expect(await capOf(ref)).toEqual([20_000, 20_000]);
    expect(refusal(await credit(freshInvoice, ref, 20_001))[2]).toEqual([
      "total_millimes:exceedsClaimCap",
    ]);
    await ok(201, credit(freshInvoice, ref, 20_000));
    await restore();
  });

  it("R802 R602: a cap above the invoice never lets a credit note pass the invoice", async () => {
    await change("claim_flat_cap_millimes", 100_000_000);
    const order = await deliveredOrder(5000);
    const invoice = await invoiceOf(order.id);
    const ref = await openClaim(order.code);
    expect(refusal(await credit(invoice, ref, 5001))[2]).toEqual(["total_millimes:exceedsInvoice"]);
    await ok(201, credit(invoice, ref, 5000));
    await restore();
  });
});

describe("R804: the reopening time of the claim, in every reader", () => {
  it("R804: each claim is archived from exactly its own days after its first closing", async () => {
    const start = clock.now;
    const order = await deliveredOrder(300_000);
    const invoice = await invoiceOf(order.id);
    const kept = await openClaim(order.code);
    await change("claim_reopen_days", 2);
    const short = await openClaim(order.code);
    const closed = clock.now;
    await resolve(kept);
    await resolve(short);

    clock.now = closed + 2 * DAY - 1;
    expect((await mine(short)).state).toBe("resolved");
    expect((await mine(short)).reopenable_until).toBe(at(closed + 2 * DAY));
    expect((await mine(kept)).reopenable_until).toBe(at(closed + 30 * DAY));
    expect(await refs("resolved")).toEqual(expect.arrayContaining([kept, short]));
    expect((await staffView(short)).can_act).toBe(true);

    clock.now = closed + 2 * DAY;
    expect((await mine(short)).state).toBe("archived");
    expect((await mine(kept)).state).toBe("resolved");
    expect(
      ((await ok(200, call("GET", "/v1/tickets", cust))).items as Json[]).find(
        (i) => i.ref === short,
      )!.state,
    ).toBe("archived");
    const view = await staffView(short);
    expect([view.state, view.can_act, view.reopenable_until]).toEqual(["archived", false, null]);
    expect(await refs("archived")).toContain(short);
    expect(await refs("archived")).not.toContain(kept);
    const counts = (await queue("resolved")).counts as Json;
    expect(counts.resolved).toBe((await refs("resolved")).length);
    expect(refusal(await reopen(short))[2]).toEqual(["status:archived"]);
    expect(
      refusal(await call("POST", `/v1/tickets/${short}/messages`, cust, { message: "Encore." }))[2],
    ).toEqual(["status:archived"]);
    expect(
      refusal(
        await call("POST", `/v1/tickets/${short}/messages`, sc, {
          message: "Note",
          internal: true,
        }),
      )[2],
    ).toEqual(["status:archived"]);
    expect(
      refusal(await call("PATCH", `/v1/tickets/${short}`, sc, { priority: "high" }))[2],
    ).toEqual(["status:archived"]);
    const note = (ref: string) =>
      call("POST", "/v1/credit-notes", sc, {
        invoice_id: invoice,
        total_millimes: 100,
        reason: "geste",
        ticket_ref: ref,
      });
    expect(refusal(await note(short))[2]).toEqual(["ticket_ref:archived"]);
    await ok(201, note(kept));

    // the claim from before the change still opens again, one millisecond before its 30 days
    clock.now = closed + 30 * DAY - 1;
    await ok(200, reopen(kept));
    clock.now = start;
    await restore();
  });
});

describe("R804: the answer time of the claim", () => {
  it("R804: due, due soon, the queue order and the alert follow each claim's own hours", async () => {
    await q("update core.tickets set waiting_since = null");
    const start = (clock.now += HOUR);
    const order = await deliveredOrder();
    const slow = await openClaim(order.code);
    await change("claim_answer_hours", 6);
    clock.now = start + 1000;
    const fast = await openClaim(order.code);
    expect((await mine(fast)).answer_hours).toBe(6);
    expect((await mine(slow)).answer_hours).toBe(48);
    expect((await staffView(fast)).answer_due_at).toBe(at(start + 1000 + 6 * HOUR));
    expect((await staffView(slow)).answer_due_at).toBe(at(start + 48 * HOUR));
    // opened after, due first: listed first
    expect((await refs("open")).filter((r) => r === fast || r === slow)).toEqual([fast, slow]);

    clock.now = start + 1000 + 2 * HOUR - 1;
    expect(await refs("due_soon")).not.toContain(fast);
    clock.now += 1;
    expect(await refs("due_soon")).toEqual(expect.arrayContaining([fast]));
    expect(await refs("due_soon")).not.toContain(slow);
    expect((await queue("open")).counts.due_soon).toBe((await refs("due_soon")).length);

    const alerted = async () =>
      (
        await q(
          "select details->>'ref' as ref from gestion.staff_alerts where kind = 'claimAnswerLate' and handled_at is null",
        )
      ).rows.map((r) => r.ref);
    const pass = () => runStaffAlerts(workerDb, () => new Date(clock.now));
    clock.now = start + 1000 + 6 * HOUR - 1;
    await pass();
    expect(await alerted()).not.toContain(fast);
    clock.now += 1;
    await pass();
    expect(await alerted()).toContain(fast);
    expect(await alerted()).not.toContain(slow);
    await restore();
  });
});

describe("DR34 R805: a request is refused or withdrawn", () => {
  const audit = (id: string) =>
    one(
      "select action, actor_id, actor_role, details from gestion.audit_events where entity = 'setting' and entity_id = $1 and action <> 'settingChangeRequested'",
      [id],
    );
  const pending = async (value = 20) =>
    (await ok(201, ask("quote_validity_minutes", value))).id as string;

  for (const [verb, status, action] of [
    ["refuse", "refused", "settingChangeRefused"],
    ["withdraw", "withdrawn", "settingChangeWithdrawn"],
  ] as const) {
    const actor = () => (verb === "refuse" ? mgmt : admin);
    it(`DR34 R805: ${verb} closes a pending request, moves no value, is audited and replays by key`, async () => {
      const id = await pending();
      const key = randomUUID();
      const done = await ok(200, step(verb, id, actor(), key));
      expect(done).toMatchObject({
        status,
        outdated: false,
        approved_by: null,
        approved_at: null,
        closed_by: actor().id,
      });
      expect(done.closed_at).toEqual(expect.any(String));
      expect(await ok(200, step(verb, id, actor(), key))).toEqual(done);
      expect((await current("quote_validity_minutes")).value).toBe(15);
      expect((await current("quote_validity_minutes")).changed_at).not.toBe(done.closed_at);
      expect(await audit(id)).toMatchObject({
        action,
        actor_id: actor().id,
        details: { setting: "quote_validity_minutes", before: 15, after: 20, contract_id: null },
      });
      const notPending = [409, "STATE_CONFLICT", ["status:notPending"]];
      expect(refusal(await step(verb, id, actor()))).toEqual(notPending);
      expect(refusal(await approve(id))).toEqual(notPending);
      const other = verb === "refuse" ? "withdraw" : "refuse";
      expect(refusal(await step(other, id, verb === "refuse" ? admin : mgmt))).toEqual(notPending);
    });

    it(`DR34: ${verb} after an approval is notPending, and an outdated request can still be closed`, async () => {
      const [first, second] = [await pending(20), await pending(25)];
      await ok(200, approve(first));
      expect(refusal(await step(verb, first, actor()))[2]).toEqual(["status:notPending"]);
      expect((await ok(200, step(verb, second, actor()))).status).toBe(status);
      expect((await current("quote_validity_minutes")).value).toBe(20);
      await restore();
    });
  }

  it("DR34: management refuses, only the admin who asked withdraws", async () => {
    const id = await pending();
    for (const who of [admin, ops, sc]) expect((await step("refuse", id, who)).status).toBe(403);
    for (const who of [mgmt, ops, admin2])
      expect(refusal(await step("withdraw", id, who)).slice(0, 2)).toEqual([403, "ACCESS_DENIED"]);
    expect(
      (await one("select status from gestion.setting_changes where id = $1", [id])).status,
    ).toBe("pending");
    expect((await step("refuse", randomUUID(), mgmt)).status).toBe(404);
    expect((await step("withdraw", randomUUID(), admin)).status).toBe(404);
    await ok(200, step("withdraw", id, admin));
  });

  it("DR34 CC3: of an approval and a refusal at the same moment, exactly one wins", async () => {
    const mgmt2 = await person("management");
    for (let round = 0; round < 5; round += 1) {
      const id = await pending();
      const results = await Promise.all([approve(id, mgmt), step("refuse", id, mgmt2)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const row = await one(
        "select status, approved_at is null as unapproved, closed_at is null as unclosed from gestion.setting_changes where id = $1",
        [id],
      );
      const approved = results[0]!.status === 200;
      expect(row).toEqual({
        status: approved ? "approved" : "refused",
        unapproved: !approved,
        unclosed: approved,
      });
      expect((await current("quote_validity_minutes")).value).toBe(approved ? 20 : 15);
      await restore();
    }
  });
});
