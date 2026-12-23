/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account, asApp, codeOf, individual, seedOrder } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// RA3 (BO-13, R212, R504, R505, DR34, CC3): the four fees as settings, asked by admin and approved by management. A fee a customer was
// shown or was charged never changes afterwards. Real API, real database. All data is fake.

const ORIGIN = "https://gofast.example";
const FEES = [
  "cancel_fee_millimes",
  "retry_fee_millimes",
  "return_fee_millimes",
  "travel_fee_millimes",
] as const;
const DEFAULTS = {
  cancel_fee_millimes: 5000,
  retry_fee_millimes: 0,
  return_fee_millimes: 5000,
  travel_fee_millimes: 5000,
};

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];
const one = async (text: string, values: unknown[] = []) => (await rows(text, values))[0]!;

type Json = Record<string, any>;
type Who = { id: string; cookie: string; phone: string | null };

const session = async (id: string, staff: boolean): Promise<Who> => {
  const { v, phone } = await one(
    "select extract(epoch from sessions_valid_from)::text as v, phone_e164 as phone from core.accounts where id = $1",
    [id],
  );
  return { id, phone, cookie: await new SessionStore(redis).create(id, staff, v as string) };
};
const person = async (role: string) => session(await account(testDb, role), true);

let ip = 0;
const call = async (
  method: "GET" | "POST",
  url: string,
  who?: Who,
  body?: unknown,
  key: string = randomUUID(),
): Promise<{ status: number; body: Json }> => {
  const res = await app.inject({
    method,
    url,
    remoteAddress: `10.87.0.${(ip += 1) % 250}`,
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

let admin: Who;
let mgmt: Who;
let ops: Who;
let merchant: { userA: string; companyA: string; addressA: string };
let priv: Awaited<ReturnType<typeof individual>>;
let driver: string;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis',
        ST_Multi(ST_GeomFromText('POLYGON((10 36, 10.2 36, 10.2 36.1, 10 36.1, 10 36))', 4326))::geography, true)`,
    [randomUUID()],
  );
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: ORIGIN, guest: auth.csrf }),
    merchantsOptions(deps),
    invoicesOptions({ db: appDb }),
    dispatchOptions({ authSecret: "s".repeat(40), db: appDb }),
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
  admin = await person("admin");
  mgmt = await person("management");
  ops = await person("operations");
  driver = await account(testDb, "driver");
  priv = await individual(testDb);
  const userA = await account(testDb, "merchant");
  const companyA = (
    await one("insert into core.companies (legal_name) values ('Societe Fictive') returning id")
  ).id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [companyA, userA],
  );
  const addressA = (
    await one(
      "insert into core.addresses (owner_company_id, line) values ($1, 'Rue Societe') returning id",
      [companyA],
    )
  ).id as string;
  merchant = { userA, companyA, addressA };
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

// ---- the settings --------------------------------------------------------------------------------------------------------------------
const ask = (setting: string, value: number | null, who = admin) =>
  call("POST", "/v1/setting-changes", who, { setting, value });
const approve = (id: string, who = mgmt) => call("POST", `/v1/setting-changes/${id}/approve`, who);
const setting = async (name: string) =>
  ((await ok(200, call("GET", "/v1/settings", mgmt))).items as Json[]).find(
    (s) => s.setting === name,
  )!;
/** Asked by admin, approved by management; nothing to do when the value is already in force. */
const change = async (name: (typeof FEES)[number], value: number) => {
  if ((await setting(name)).value === value) return;
  const made = await ok(201, ask(name, value));
  await ok(200, approve(made.id as string));
};
const restore = async () => {
  for (const name of FEES) await change(name, DEFAULTS[name]);
};

// ---- orders through the API ----------------------------------------------------------------------------------------------------------
async function customer(): Promise<Who> {
  const id = await account(testDb, "individual");
  await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  return session(id, false);
}
const newQuote = async (who: Who) =>
  ok(
    201,
    call("POST", "/v1/quotes", who, {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 1000 }, { weight_g: 2000 }],
      departure: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
      arrival: { text: "34 Avenue Fictive", pin: { x: 10.15, y: 36.05 } },
    }),
  );
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const placeOrder = async (who: Who, quote: Json) =>
  ok(
    201,
    call("POST", "/v1/orders", who, {
      quote_id: quote.id,
      accepted_total_millimes: quote.total_millimes,
      sender: {
        name: "Expéditeur Test",
        phone: who.phone,
        address: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
        slot: { start_at: hours(24), end_at: hours(26) },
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
const orderFees = async (id: string) => {
  const r = await one(
    "select retry_fee_millimes as retry, return_fee_millimes as ret, travel_fee_millimes as travel from core.orders where id = $1",
    [id],
  );
  return [Number(r.retry), Number(r.ret), Number(r.travel)];
};

// ---- an order on its way, its parcels, its end -------------------------------------------------------------------------------------------
const parcelsOf = async (order: string) =>
  (
    await rows("select id from core.parcels where order_id = $1 order by position, id", [order])
  ).map((r) => r.id as string);
const move = async (parcel: string, ...states: string[]) => {
  for (const s of states) await q("update core.parcels set status = $2 where id = $1", [parcel, s]);
};
const FAILED = ["delivery_failed", "in_transit"];
const onItsWay = async (
  parcels = 1,
  o: { segment?: "b2b" | "b2c"; paymentMode?: "account" } = {},
) => {
  const order = await seedOrder(testDb, merchant, priv, {
    segment: o.segment ?? "b2c",
    total: 20000,
    paymentMode: o.paymentMode,
    parcels: Array.from({ length: parcels }, () => ({})),
  });
  await q("update core.orders set status = 'in_transit' where id = $1", [order.id]);
  for (const p of order.parcels) await move(p, "in_transit");
  return order;
};
const finish = (order: string, status = "delivered") =>
  q("update core.orders set status = $2 where id = $1", [order, status]);
const handBack = (parcel: string, fault: "none" | "gofast" = "none") =>
  ok(
    200,
    call("POST", `/v1/parcels/${parcel}/hand-back`, ops, {
      from: "returning",
      fault,
      ...(fault === "gofast" ? { reason: "colis abîmé au dépôt" } : {}),
    }),
  );
const invoice = async (order: string) => {
  const found = (
    await rows(
      "select id, net_millimes, total_millimes, due_millimes from gestion.invoices where source_order_id = $1",
      [order],
    )
  )[0];
  if (!found) return null;
  const lines = await rows(
    "select kind, net_millimes, parcel_index from gestion.invoice_lines where invoice_id = $1 order by kind, parcel_index",
    [found.id],
  );
  return {
    id: found.id as string,
    total: Number(found.total_millimes),
    net: Number(found.net_millimes),
    lines: lines.map((l) => [l.kind, Number(l.net_millimes), l.parcel_index]),
  };
};
/** One failed pickup of `order`, as LIV-04 writes it. */
async function failedPickup(order: string): Promise<string> {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  await q(
    "update core.orders set status = 'pickup_failed', pickup_slot_start = $2, pickup_slot_end = $3 where id = $1",
    [order, at, new Date().toISOString()],
  );
  const mission = (
    await one(
      `insert into core.missions (order_id, driver_id, kind, status, end_reason, offered_at, accepted_at, arrived_at, finished_at)
       values ($1, $2, 'pickup', 'finished', 'pickupFailed', $3, $3, $3, $3) returning id`,
      [order, driver, at],
    )
  ).id as string;
  const file = (
    await one(
      `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
       values ($1, 'image/jpeg', 2000, $2, now()) returning id`,
      [`photo/${randomUUID()}`, "a".repeat(64)],
    )
  ).id as string;
  const photo = (
    await one(
      "insert into core.mission_photos (mission_id, file_id, driver_id) values ($1, $2, $3) returning id",
      [mission, file, driver],
    )
  ).id as string;
  await q(
    `insert into core.mission_failures (order_id, mission_id, driver_id, client_event_id, reason_code, reason_note, photo_id, occurred_at, received_at)
     values ($1, $2, $3, $4, 'other', 'porte fermée', $5, $6, $6)`,
    [order, mission, driver, randomUUID(), photo, at],
  );
  return mission;
}

// ---- the tests -----------------------------------------------------------------------------------------------------------------------
describe("CC3 DR34: a fee is asked by admin and approved by management", () => {
  it.each(FEES)(
    "CC3 DR34 %s: the author is refused with SAME_ACTOR, another management account approves, GET /v1/settings shows it, both are audited",
    async (name) => {
      const before = DEFAULTS[name];
      expect(await setting(name)).toMatchObject({
        unit: "millimes",
        value: before,
        nullable: false,
        minimum: 0,
        maximum: 100_000_000,
      });
      const author = await person("admin");
      const made = await ok(201, ask(name, 1234, author));
      await q("update core.accounts set role = 'management' where id = $1", [author.id]);
      const self = await approve(made.id as string, author);
      expect([self.status, self.body.error?.code]).toEqual([403, "SAME_ACTOR"]);
      expect((await setting(name)).value).toBe(before);
      await ok(200, approve(made.id as string));
      expect(await setting(name)).toMatchObject({ value: 1234, changed_by: mgmt.id });
      const events = await rows(
        "select actor_id from gestion.audit_events where entity = 'setting' and entity_id = $1 order by at",
        [made.id],
      );
      expect(events.map((e) => e.actor_id)).toEqual([author.id, mgmt.id]);
      await change(name, before);
    },
  );

  it.each(FEES)(
    "CC3 DR34 %s: negative, above the maximum and null are refused, nothing written",
    async (name) => {
      const count = async () =>
        (await one("select count(*)::int as n from gestion.setting_changes")).n;
      const before = await count();
      for (const value of [-1, 100_000_001, null]) {
        const res = await ask(name, value);
        expect([res.status, res.body.error?.code], String(value)).toEqual([
          400,
          "VALIDATION_FAILED",
        ]);
      }
      expect(await count()).toBe(before);
    },
  );
});

describe("T06 R212 #132: the cancel fee the customer saw", () => {
  it("T06 R212 #132: the fee changes after the read: 422 and nothing changes; the fee read again is stored and never moves afterwards", async () => {
    try {
      const who = await customer();
      const order = await placeOrder(who, await newQuote(who));
      await q("update core.orders set status = 'assigned' where id = $1", [order.id]);
      await q(
        "insert into core.missions (order_id, driver_id, kind, status, arrived_at, accepted_at) values ($1, $2, 'pickup', 'arrived', now(), now())",
        [order.id, driver],
      );
      const read = () => ok(200, call("GET", `/v1/orders/${order.id}`, who));
      expect((await read()).cancel_option).toMatchObject({ option: "withFee", fee_millimes: 5000 });
      await change("cancel_fee_millimes", 7000);
      const state = async () => ({
        order: await one("select * from core.orders where id = $1", [order.id]),
        missions: await rows("select * from core.missions where order_id = $1", [order.id]),
        events: await rows("select id from core.status_events where order_id = $1 order by id", [
          order.id,
        ]),
      });
      const before = await state();
      const cancel = (amount: number) =>
        call("POST", `/v1/orders/${order.id}/cancel`, who, {
          accepted_fee: "applies",
          accepted_fee_millimes: amount,
        });
      const refused = await cancel(5000);
      expect([refused.status, refused.body.error?.fields]).toEqual([
        422,
        [{ name: "accepted_fee_millimes", reason: "feeRequired" }],
      ]);
      expect(await state()).toEqual(before);
      expect((await read()).cancel_option.fee_millimes).toBe(7000);
      expect(await ok(200, cancel(7000))).toEqual({ status: "canceled", fee: "applies" });
      await change("cancel_fee_millimes", 9000);
      expect((await read()).cancel).toMatchObject({ fee: "applies", fee_millimes: 7000 });
      expect(await ok(200, cancel(9000))).toEqual({ status: "canceled", fee: "applies" });
      expect(
        (await one("select cancel_fee_millimes from core.orders where id = $1", [order.id]))
          .cancel_fee_millimes,
      ).toBe("7000");
      expect((await invoice(order.id))!.lines).toEqual([["cancelFee", 7000, null]]);
    } finally {
      await restore();
    }
  });
});

describe("R504 R505: the fees a quote announces are the fees of its order", () => {
  it("R504 R505: the order of a quote keeps its three fees after a change; a new quote shows the new ones; hand-back, travel decision and invoice use the order's own", async () => {
    try {
      await change("retry_fee_millimes", 1000);
      const who = await customer();
      const announced = {
        retry_fee_millimes: 1000,
        return_fee_millimes: 5000,
        travel_fee_millimes: 5000,
      };
      const quote = await newQuote(who);
      expect(quote.announced_fees).toEqual(announced);
      await change("retry_fee_millimes", 3000);
      await change("return_fee_millimes", 6000);
      await change("travel_fee_millimes", 7000);
      expect((await ok(200, call("GET", `/v1/quotes/${quote.id}`, who))).announced_fees).toEqual(
        announced,
      );
      expect((await newQuote(who)).announced_fees).toEqual({
        retry_fee_millimes: 3000,
        return_fee_millimes: 6000,
        travel_fee_millimes: 7000,
      });

      const order = await placeOrder(who, quote);
      expect(await orderFees(order.id)).toEqual([1000, 5000, 5000]);
      const mission = await failedPickup(order.id);
      expect(
        await ok(
          200,
          call("POST", `/v1/failed-pickups/${mission}/fee`, ops, { decision: "charge" }),
        ),
      ).toMatchObject({ fee_millimes: 5000 });
      await q("update core.orders set status = 'in_transit' where id = $1", [order.id]);
      const [back, delivered] = await parcelsOf(order.id);
      await move(back!, "in_transit", "delivery_failed", "returning");
      await move(delivered!, "in_transit", ...FAILED, "handed_over");
      await handBack(back!);
      const made = (await invoice(order.id))!;
      expect(made.lines.filter((l) => l[0] !== "freight")).toEqual(
        [
          ["retryFee", 1000, null],
          ["returnFee", 5000, 1],
          ["travelFee", 5000, null],
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      );
      expect(made.total).toBeGreaterThanOrEqual(quote.total_millimes + 11000);
    } finally {
      await restore();
    }
  });

  it("R504 R505: an order with no quote takes the settings at its creation, and keeps them", async () => {
    try {
      await change("retry_fee_millimes", 2000);
      await change("return_fee_millimes", 6000);
      await change("travel_fee_millimes", 7000);
      const order = await onItsWay();
      await restore();
      expect(await orderFees(order.id)).toEqual([2000, 6000, 7000]);
    } finally {
      await restore();
    }
  });

  it("R504 R505: an order whose quote does not exist is refused, and never takes today's settings", async () => {
    const { id } = await seedOrder(testDb, merchant, priv, { segment: "b2c" });
    expect(
      await codeOf(
        q(
          `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
             pickup_address_id, recipient_id, quote_id)
           select 'FG-NOQT-0107', owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id,
             recipient_id, gen_random_uuid() from core.orders where id = $1`,
          [id],
        ),
      ),
    ).toBe("23503");
  });

  it("R504 R505 RV-21: the app role cannot choose the fees of a quote or of an order", async () => {
    const who = await customer();
    const quote = await newQuote(who);
    const forged = randomUUID();
    await asApp(
      testDb,
      null,
      `insert into core.quotes (id, departure_key_hash, arrival_key_hash, service_code, parcel_type, parcels, packaging, fragile,
         departure_zone_id, arrival_zone_id, departure_pinned, arrival_pinned, lines, total_millimes, tax_basis, price_list_valid_from,
         quoted_at, expires_at, retry_fee_millimes, return_fee_millimes, travel_fee_millimes)
       select $1, departure_key_hash, arrival_key_hash, service_code, parcel_type, parcels, packaging, fragile,
         departure_zone_id, arrival_zone_id, departure_pinned, arrival_pinned, lines, total_millimes, tax_basis, price_list_valid_from,
         quoted_at, expires_at, 1, 2, 3 from core.quotes where id = $2`,
      [forged, quote.id],
    );
    expect(
      await one(
        "select retry_fee_millimes as a, return_fee_millimes as b, travel_fee_millimes as c from core.quotes where id = $1",
        [forged],
      ),
    ).toEqual({ a: "0", b: "5000", c: "5000" });
    for (const column of ["retry_fee_millimes", "return_fee_millimes", "travel_fee_millimes"])
      expect(
        await codeOf(
          asApp(
            testDb,
            { user: who.id, role: "individual" },
            `insert into core.orders (${column}) values (1)`,
          ),
        ),
        column,
      ).toBe("42501");
  });
});

describe("T43 R504: the fee of a new delivery attempt is billed once per order", () => {
  /** The retry fee of the orders seeded in `work`: frozen on each at its creation. */
  const at = async (fee: number, work: () => Promise<void>) => {
    await change("retry_fee_millimes", fee);
    try {
      await work();
    } finally {
      await restore();
    }
  };
  const retry = (made: Awaited<ReturnType<typeof invoice>>) =>
    made!.lines.filter((l) => l[0] === "retryFee");

  it("T43 R504: delivered at the first try: no line", () =>
    at(3000, async () => {
      const o = await onItsWay();
      await move(o.parcels[0]!, "handed_over");
      await finish(o.id);
      expect(await invoice(o.id)).toMatchObject({
        total: 20000,
        lines: [["freight", 20000, null]],
      });
    }));

  it("T43 R504: failed once then delivered: one retryFee line with the fee frozen on the order", () =>
    at(3000, async () => {
      const o = await onItsWay();
      await change("retry_fee_millimes", 8000);
      await move(o.parcels[0]!, ...FAILED, "handed_over");
      await finish(o.id);
      expect(await invoice(o.id)).toMatchObject({
        net: 23000,
        total: 23000,
        lines: [
          ["freight", 20000, null],
          ["retryFee", 3000, null],
        ],
      });
    }));

  it("T43 R504: failed twice then returned: one retryFee line and the return fee", () =>
    at(3000, async () => {
      const o = await onItsWay();
      await move(o.parcels[0]!, ...FAILED, "delivery_failed", "returning");
      await handBack(o.parcels[0]!);
      expect(await invoice(o.id)).toMatchObject({
        total: 28000,
        lines: [
          ["freight", 20000, null],
          ["retryFee", 3000, null],
          ["returnFee", 5000, 1],
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      });
    }));

  it("T43 R504: two parcels failed together and redelivered: ONE line", () =>
    at(3000, async () => {
      const o = await onItsWay(2);
      for (const p of o.parcels) await move(p, ...FAILED, "handed_over");
      await finish(o.id);
      expect(retry(await invoice(o.id))).toEqual([["retryFee", 3000, null]]);
    }));

  it("T43 R504: parcels with different numbers of new attempts: the greatest one, not the sum", () =>
    at(3000, async () => {
      const o = await onItsWay(2);
      await move(o.parcels[0]!, ...FAILED, ...FAILED, "handed_over");
      await move(o.parcels[1]!, ...FAILED, "handed_over");
      await finish(o.id);
      expect(retry(await invoice(o.id))).toEqual([["retryFee", 6000, null]]);
    }));

  it("T43 R504: a return at GOFAST's fault, and a lost parcel, count no attempt", () =>
    at(3000, async () => {
      const o = await onItsWay();
      await move(o.parcels[0]!, ...FAILED, "delivery_failed", "returning");
      await handBack(o.parcels[0]!, "gofast");
      expect(retry(await invoice(o.id))).toEqual([]);
      const l = await onItsWay(2);
      await move(l.parcels[0]!, ...FAILED, "lost");
      await move(l.parcels[1]!, "handed_over");
      await finish(l.id, "partially_delivered");
      expect(retry(await invoice(l.id))).toEqual([]);
    }));

  it("T43 R504: a canceled order has no retry line", () =>
    at(3000, async () => {
      const o = await onItsWay();
      await move(o.parcels[0]!, ...FAILED);
      await q(
        "update core.orders set status = 'canceled', cancel_fee = 'applies', cancel_fee_millimes = 5000, canceled_at = now() where id = $1",
        [o.id],
      );
      expect((await invoice(o.id))!.lines).toEqual([["cancelFee", 5000, null]]);
    }));

  it("T43 R504: an order on account: the line goes to the draft of the month", () =>
    at(3000, async () => {
      const o = await onItsWay(1, { segment: "b2b", paymentMode: "account" });
      await move(o.parcels[0]!, ...FAILED, "handed_over");
      await finish(o.id);
      const draft = await rows(
        "select kind, net_millimes, parcel_index from gestion.invoice_draft_lines where order_id = $1 order by kind",
        [o.id],
      );
      expect(draft.map((d) => [d.kind, Number(d.net_millimes), d.parcel_index])).toEqual([
        ["freight", 20000, null],
        ["retryFee", 3000, null],
      ]);
    }));

  it("T43 R504: a fee of 0 gives no line", () =>
    at(0, async () => {
      const o = await onItsWay();
      await move(o.parcels[0]!, ...FAILED, "handed_over");
      await finish(o.id);
      expect((await invoice(o.id))!.lines).toEqual([["freight", 20000, null]]);
    }));
});
