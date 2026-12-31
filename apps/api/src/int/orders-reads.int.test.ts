import { randomUUID } from "node:crypto";
import pg from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { meOptions } from "../me/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { SessionStore } from "../auth/sessions.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-120a: what the order read carries (cancel option and fee, fragile, measured weight, proof level and time), over HTTP, against a real
// database and Redis. The definer behind the option is tested on its own in orders-reads-db.int.test.ts.

const ORIGIN = "https://gofast.example";
const PASSWORD = "correct horse battery";
const WEB = "https://app.gofast.example";

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
  codeFor(phone: string): string {
    const m = [...this.sent]
      .reverse()
      .find((s) => s.phone === phone)
      ?.text.match(/\d{6}/);
    if (!m) throw new Error("no code sent");
    return m[0];
  }
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const sms = new CaptureSms();
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [ZONES.alpha, ZONES.bravo],
  );
  app = await buildApp();
  target = app;
}, 240_000);
/** The API as main.ts builds it, with the real clocks (a clock is given with `now` only by a test that needs one). */
async function buildApp(now?: () => Date): Promise<NestFastifyApplication> {
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6), now };
  const config = { nodeEnv: "test" as const, allowedOrigins: [ORIGIN], staffSignIn: false };
  const auth = authOptions(config, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: WEB }),
    meOptions(deps),
    merchantsOptions(deps),
  );
  // The shared store of the real API (main.ts): the replay of an order lives in core.idempotency_keys, as in production.
  const idempotency = new DbIdempotencyStore(appDb, now ? () => now().getTime() : Date.now);
  return createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers, idempotency },
  );
}
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

/** The app the helpers call. */
let target: NestFastifyApplication;
let ip = "10.20.0.1";
type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  opts: { body?: unknown; cookie?: string; key?: string; headers?: Record<string, string> } = {},
): Promise<Res> =>
  target.inject({
    method,
    url,
    remoteAddress: ip,
    payload: opts.body as object | undefined,
    headers: {
      origin: ORIGIN, // GH-192: always (the writes that open a session need it without a cookie)
      ...(opts.cookie ? { cookie: `session=${opts.cookie}` } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
      ...opts.headers,
    },
  }) as unknown as Promise<Res>;

const sessionOf = (res: Res): string => {
  const m = [res.headers["set-cookie"]]
    .flat()
    .join(";")
    .match(/session=([^;]+)/);
  if (!m?.[1]) throw new Error("no session cookie");
  return m[1];
};
async function proof(phone: string, purpose: "signUp" | "order"): Promise<string> {
  expect((await call("POST", "/v1/phone-checks", { body: { phone, purpose } })).statusCode).toBe(
    202,
  );
  for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
  const ok = await call("POST", "/v1/phone-checks/verify", {
    body: { phone, purpose, code: sms.codeFor(phone) },
  });
  expect(ok.statusCode).toBe(200);
  return ok.json().phone_check_id as string;
}
let phoneSeq = 0;
/** A signed-in customer. `verified: false` clears phone_verified_at so the order asks for a proof. */
async function customer(
  verified = true,
  kind: "customer" | "merchant" = "customer",
): Promise<{ cookie: string; phone: string; id: string }> {
  phoneSeq += 1;
  const phone = `+2162055${String(1000 + phoneSeq)}`;
  const res = await call("POST", "/v1/accounts", {
    body: {
      kind,
      name: "Client Test",
      phone,
      phone_check_id: await proof(phone, "signUp"),
      password: PASSWORD,
      locale: "fr",
      terms_accepted: true,
    },
  });
  expect(res.statusCode).toBe(201);
  const id = (await q("select id from core.accounts where phone_e164 = $1", [phone])).rows[0]
    .id as string;
  if (!verified) await q("update core.accounts set phone_verified_at = null where id = $1", [id]);
  return { cookie: sessionOf(res), phone, id };
}

const quoteBody = (over: Record<string, unknown> = {}) => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: 1000 }, { weight_g: 3500 }],
  departure: { text: "12 Rue Secrète du Test", pin: { x: 10.05, y: 36.05 } },
  arrival: { text: "34 Avenue Confidentielle", pin: { x: 10.15, y: 36.05 } },
  ...over,
});
const newQuote = async (over: Record<string, unknown> = {}) => {
  const res = await call("POST", "/v1/quotes", { body: quoteBody(over) });
  expect(res.statusCode).toBe(201);
  return res.json();
};
/** A pickup window is always relative to the clock (R503, RV-08): no date is written as a literal. */
const hoursAhead = (h: number, now = Date.now()) => new Date(now + h * 3_600_000).toISOString();
/** Both ends come from ONE read of the clock: window(26, 26) is empty, never a millisecond long. */
const window = (fromH: number, toH: number) => {
  const now = Date.now();
  return { start_at: hoursAhead(fromH, now), end_at: hoursAhead(toH, now) };
};
/** The order body for a quote, as the form sends it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const orderBody = (quote: any, who: { phone: string }, over: Record<string, unknown> = {}) => ({
  quote_id: quote.id,
  accepted_total_millimes: quote.total_millimes,
  sender: {
    name: "Expéditeur Test",
    phone: who.phone,
    address: { text: "12 Rue Secrète du Test", pin: { x: 10.05, y: 36.05 } },
    slot: window(24, 26),
  },
  recipient: {
    name: "Destinataire Test",
    phone: "+21620999001",
    address: { text: "34 Avenue Confidentielle", pin: { x: 10.15, y: 36.05 } },
    instructions: "Sonner deux fois",
    sms_locale: "ar",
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
const place = (who: { cookie: string }, body: unknown, key: string = randomUUID()) =>
  call("POST", "/v1/orders", { body, cookie: who.cookie, key });

// ---- helpers of this file -----------------------------------------------------------------------------------------------------

async function staffSession(role: string): Promise<{ cookie: string }> {
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('staff', $1, 'Staff Test') returning id`,
      [role],
    )
  ).rows[0].id as string;
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return { cookie: await new SessionStore(redis).create(id, true, validFrom) };
}
let ipCount = 0;
/** An address of its own for a test: signing up and quoting are rate limited per IP. */
const freshIp = () => {
  ipCount += 1;
  return `10.${60 + Math.floor(ipCount / 250)}.${ipCount % 250}.1`;
};
let placedCount = 0;
const placed = async (
  who: { cookie: string; phone: string },
  over: Record<string, unknown> = {},
  quote: Record<string, unknown> = {},
) => {
  // each order from its own address: the quotes are rate limited per IP
  placedCount += 1;
  ip = `10.${40 + Math.floor(placedCount / 250)}.${placedCount % 250}.1`;
  const res = await place(who, orderBody(await newQuote(quote), who, over));
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  return res.json();
};
const merchant = () => customer(true, "merchant");
const setStatus = (id: string, status: string) =>
  q("update core.orders set status = $2 where id = $1", [id, status]);
const cancelRow = (id: string, fee: string, millimes: number | null) =>
  q(
    "update core.orders set status = 'canceled', canceled_at = now(), cancel_fee = $2, cancel_fee_millimes = $3 where id = $1",
    [id, fee, millimes],
  );
const arrive = (id: string, o: { driver?: string } = {}) =>
  q(
    `insert into core.missions (order_id, kind, status, arrived_at, driver_id, accepted_at) values ($1, 'pickup', 'accepted', now() - interval '5 minutes', $2, '2000-01-01T00:00:00Z')`,
    [id, o.driver ?? null],
  );
const getOrder = (who: { cookie: string }, id: string) =>
  call("GET", `/v1/orders/${id}`, { cookie: who.cookie });
const setting = async () =>
  Number(
    (await q("select cancel_fee_millimes from core.pricing_settings")).rows[0].cancel_fee_millimes,
  );
const setSetting = (millimes: number) =>
  q("update core.pricing_settings set cancel_fee_millimes = $1", [millimes]);
const optionOf = async (who: { cookie: string }, id: string) =>
  (await getOrder(who, id)).json().cancel_option;

describe("GH-120a R212: cancel_option, from the state, the arrival and the setting", () => {
  it("received and confirmed are free; assigned is free until the driver arrives, then withFee with the amount of the setting", async () => {
    ip = "10.30.1.1";
    const who = await customer();
    const order = await placed(who);
    expect(order.cancel_option).toEqual({
      option: "free",
      fee_millimes: null,
      travel_fees_millimes: 0,
    });
    expect(order.cancel).toBeNull();
    await setStatus(order.id, "confirmed");
    expect(await optionOf(who, order.id)).toEqual({
      option: "free",
      fee_millimes: null,
      travel_fees_millimes: 0,
    });
    await setStatus(order.id, "assigned");
    expect(await optionOf(who, order.id)).toEqual({
      option: "free",
      fee_millimes: null,
      travel_fees_millimes: 0,
    }); // no mission yet
    await arrive(order.id);
    const fee = await setting();
    expect(await optionOf(who, order.id)).toEqual({
      option: "withFee",
      fee_millimes: fee,
      travel_fees_millimes: 0,
    });
    // The fee follows the setting: it is read, never written in the code.
    await setSetting(fee + 2000);
    try {
      expect(await optionOf(who, order.id)).toEqual({
        option: "withFee",
        fee_millimes: fee + 2000,
        travel_fees_millimes: 0,
      });
    } finally {
      await setSetting(fee);
    }
  });

  it.each([
    ["pickup_failed", { option: "mayHaveFee", fee_millimes: null, travel_fees_millimes: 0 }],
    ["picked_up", { option: "claimOnly", fee_millimes: null, travel_fees_millimes: 0 }],
    ["in_transit", { option: "claimOnly", fee_millimes: null, travel_fees_millimes: 0 }],
    ["delivered", { option: "none", fee_millimes: null, travel_fees_millimes: 0 }],
    ["returned", { option: "none", fee_millimes: null, travel_fees_millimes: 0 }],
    ["lost", { option: "none", fee_millimes: null, travel_fees_millimes: 0 }],
  ])("%s answers %j", async (status, expected) => {
    ip = freshIp();
    const who = await customer();
    const order = await placed(who);
    await arrive(order.id); // an arrival does not change what these states answer
    await setStatus(order.id, status);
    expect(await optionOf(who, order.id)).toEqual(expected);
  });

  it("a canceled order says none, and keeps the amount stored when it was canceled whatever the setting does now", async () => {
    ip = "10.30.1.3";
    const who = await customer();
    const applied = await placed(who);
    const free = await placed(who);
    const later = await placed(who);
    await cancelRow(applied.id, "applies", 5000);
    await cancelRow(free.id, "none", null);
    await cancelRow(later.id, "backOfficeDecides", null);
    const before = await setting();
    await setSetting(9000);
    try {
      const [a, f, l] = await Promise.all(
        [applied, free, later].map(async (o) => (await getOrder(who, o.id)).json()),
      );
      expect(a.cancel).toMatchObject({ fee: "applies", fee_millimes: 5000 }); // the stored amount, not the setting of now
      expect(f.cancel).toMatchObject({ fee: "none", fee_millimes: null });
      expect(l.cancel).toMatchObject({ fee: "backOfficeDecides", fee_millimes: null });
      for (const o of [a, f, l])
        expect(o.cancel_option).toEqual({
          option: "none",
          fee_millimes: null,
          travel_fees_millimes: 0,
        });
    } finally {
      await setSetting(before);
    }
  });

  it("the list answers the same fields, and reads the setting once and calls the definer once for the whole page", async () => {
    ip = "10.30.1.4";
    const who = await customer();
    const orders = [await placed(who), await placed(who), await placed(who)];
    for (const o of orders) {
      await setStatus(o.id, "assigned");
      await arrive(o.id);
    }
    // The statements the API sends for this one request, seen at the driver (every pg client, mine included: nothing else runs meanwhile).
    const sent: string[] = [];
    const original = pg.Client.prototype.query;
    (pg.Client.prototype as { query: unknown }).query = function (
      this: unknown,
      config: unknown,
      ...rest: unknown[]
    ) {
      sent.push(typeof config === "string" ? config : String((config as { text?: string }).text));
      return (original as (...a: unknown[]) => unknown).call(this, config, ...rest);
    };
    let res: Res;
    try {
      res = await call("GET", "/v1/orders", { cookie: who.cookie });
    } finally {
      (pg.Client.prototype as { query: unknown }).query = original;
    }
    expect(res.statusCode).toBe(200);
    const withFee = res
      .json()
      .items.filter(
        (o: { cancel_option: { option: string } }) => o.cancel_option.option === "withFee",
      );
    expect(withFee).toHaveLength(3);
    for (const o of withFee) expect(o.cancel_option.fee_millimes).toBe(await setting());
    expect(
      sent.filter((t) => t.includes("pickup_arrivals")),
      "calls of pickup_arrivals for one page of three orders",
    ).toHaveLength(1);
    expect(
      sent.filter((t) => t.includes("pricing_settings")),
      "reads of pricing_settings for one page of three orders",
    ).toHaveLength(1);
  });
});

describe("GH-120a: the definer caps its array at the list maximum, and the list never hands it more", () => {
  it("a full page of assigned orders plus the one that tells there is a next page: 200, a full page, a cursor (the extra row is not sent to the definer)", async () => {
    ip = freshIp();
    const who = await merchant();
    const company = (
      await q("select company_id from core.company_members where account_id = $1", [who.id])
    ).rows[0].company_id as string;
    const address = (
      await q(
        "insert into core.addresses (owner_company_id, line) values ($1, 'Rue du lot') returning id",
        [company],
      )
    ).rows[0].id as string;
    const recipient = (
      await q(
        "insert into core.recipients (owner_company_id, name, phone_e164) values ($1, 'D', '+21620000077') returning id",
        [company],
      )
    ).rows[0].id as string;
    const max = 100; // the `limit` maximum of the contract (listOrders)
    await q(
      `insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status, pickup_slot_start, pickup_slot_end)
       select 'FG-L' || lpad(g::text, 3, '0') || '-0000', $1, $2, 'standard', 'cashPickup', 'sender', 5000, $3, $4, 'assigned', '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z' from generate_series(1, $5::int) g`,
      [company, who.id, address, recipient, max + 1],
    );
    await q(
      "insert into core.missions (order_id, kind, status, arrived_at, accepted_at) select id, 'pickup', 'accepted', now(), '2000-01-01T00:00:00Z' from core.orders where owner_company_id = $1",
      [company],
    );
    const res = await call("GET", `/v1/orders?limit=${max}`, { cookie: who.cookie });
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(max);
    expect(res.json().next_cursor).not.toBeNull();
    expect(
      res
        .json()
        .items.every(
          (o: { cancel_option: { option: string } }) => o.cancel_option.option === "withFee",
        ),
    ).toBe(true);
  });
});

describe("GH-120a: fragile, measured weight, proof level and time", () => {
  it("fragile follows the order; the weight is null until staff measure it; the proof time is null until a proof exists, then the latest one", async () => {
    ip = "10.30.2.1";
    const who = await customer();
    const plain = await placed(who);
    // No fragile fee is set yet ([PRIX]), so the quote refuses a fragile order: the flag is set on the row, as staff or a later PR will.
    const fragile = await placed(who);
    await q("update core.orders set fragile = true where id = $1", [fragile.id]);
    expect(plain.fragile).toBe(false);
    expect((await getOrder(who, fragile.id)).json().fragile).toBe(true);
    for (const p of plain.parcels)
      expect(p).toMatchObject({
        weight_measured_g: null,
        proof_at: null,
        proof_level: expect.stringMatching(/^codeOr/),
      });
    const [first] = plain.parcels;
    await q("update core.parcels set weight_measured_g = 1234 where id = $1", [first.id]);
    await q(
      "insert into core.proofs (parcel_id, kind, captured_at) values ($1, 'code', now() - interval '2 hours'), ($1, 'photo', now() - interval '1 hour')",
      [first.id],
    );
    const latest = (
      await q("select max(captured_at) as at from core.proofs where parcel_id = $1", [first.id])
    ).rows[0].at as Date;
    const read = (await getOrder(who, plain.id)).json();
    expect(read.parcels[0]).toMatchObject({
      id: first.id,
      weight_measured_g: 1234,
      proof_at: latest.toISOString(),
    });
    expect(read.parcels[1]).toMatchObject({ weight_measured_g: null, proof_at: null });
  });
});

/** Every key and string value of a JSON answer, at any depth. */
function walk(
  node: unknown,
  keys: string[] = [],
  values: string[] = [],
): { keys: string[]; values: string[] } {
  if (Array.isArray(node)) for (const n of node) walk(n, keys, values);
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      keys.push(k);
      walk(v, keys, values);
    }
  } else if (typeof node === "string") values.push(node);
  return { keys, values };
}

describe("GH-120a RV-18: the answer carries no driver, position, file or validator", () => {
  it("getOrder and listOrders hold none of them at any depth, with a mission that has a driver, a proof with a file and a position, and an event with an actor", async () => {
    ip = "10.30.3.1";
    const who = await customer();
    const order = await placed(who);
    const driver = (
      await q(
        "insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', 'Chauffeur Secret', '+21620999888') returning id",
      )
    ).rows[0].id as string;
    await setStatus(order.id, "assigned");
    await arrive(order.id, { driver });
    const parcel = order.parcels[0].id as string;
    await q(
      `insert into core.proofs (parcel_id, kind, file_id, location, validated_by, captured_at)
       values ($1, 'photo', 'file-SECRET-123', public.ST_SetSRID(public.ST_MakePoint(10.123456, 36.654321), 4326)::public.geography, $2, now())`,
      [parcel, driver],
    );
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, location)
       values ($1, 'order', $1, 'confirmed', 'assigned', $2, public.ST_SetSRID(public.ST_MakePoint(10.222222, 36.333333), 4326)::public.geography)`,
      [order.id, driver],
    );
    const answers = [
      (await getOrder(who, order.id)).json(),
      (await call("GET", "/v1/orders", { cookie: who.cookie })).json(),
    ];
    for (const answer of answers) {
      const { keys, values } = walk(answer);
      for (const forbidden of [
        "location",
        "file_id",
        "validated_by",
        "actor_id",
        "driver",
        "driver_id",
        "driver_name",
      ])
        expect(keys, `key ${forbidden}`).not.toContain(forbidden);
      const text = JSON.stringify(answer);
      for (const secret of [
        driver,
        "Chauffeur Secret",
        "+21620999888",
        "file-SECRET-123",
        "10.123456",
        "36.654321",
        "10.222222",
        "36.333333",
      ])
        expect(text, secret).not.toContain(secret);
      expect(values.some((v) => v === driver)).toBe(false);
    }
    // the proof time is there, since the proof exists
    expect((await getOrder(who, order.id)).json().parcels[0].proof_at).not.toBeNull();
  });
});

describe("GH-120a rights: own data, else 404; staff that read orders see the same option", () => {
  it("a customer and a merchant read their own order; another owner gets 404 and no field; the staff roles of the route see the arrival", async () => {
    ip = "10.30.4.1";
    const [own, merchantOwn, stranger] = [await customer(), await merchant(), await customer()];
    const order = await placed(own);
    const company = await placed(merchantOwn);
    for (const o of [order, company]) {
      await setStatus(o.id, "assigned");
      await arrive(o.id);
    }
    expect((await optionOf(own, order.id)).option).toBe("withFee");
    expect((await optionOf(merchantOwn, company.id)).option).toBe("withFee");
    const other = await getOrder(stranger, order.id);
    expect(other.statusCode).toBe(404);
    expect(JSON.stringify(other.json())).not.toContain("cancel_option");
    expect((await getOrder(stranger, company.id)).statusCode).toBe(404);
    for (const role of ["agent", "operations", "logistics", "customer_service", "admin"]) {
      const staff = await staffSession(role);
      expect((await optionOf(staff, order.id)).option, role).toBe("withFee");
      const list = await call("GET", `/v1/orders?tracking=${order.tracking_number}`, {
        cookie: staff.cookie,
      });
      expect(list.json().items[0].cancel_option.option, `${role} list`).toBe("withFee");
    }
    expect((await getOrder(await staffSession("accountant"), order.id)).statusCode).toBe(403);
  });
});

describe("R503 P01: parcel_status=delivery_failed, the orders whose parcel waits for a decision", () => {
  type Listed = { id: string; parcels: { status: string }[] };
  const list = async (who: { cookie: string }, query: string) => {
    const res = await call("GET", `/v1/orders?${query}`, { cookie: who.cookie });
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    return res.json() as { items: Listed[]; next_cursor: string | null };
  };
  const ids = async (who: { cookie: string }, query = "parcel_status=delivery_failed") =>
    (await list(who, query)).items.map((o) => o.id);
  /** The order in transit, one of its two parcels not delivered. */
  const fail = async (order: { id: string; parcels: { id: string }[] }) => {
    await setStatus(order.id, "in_transit");
    await q("update core.parcels set status = 'delivery_failed' where id = $1", [
      order.parcels[0]!.id,
    ]);
  };

  it("keeps the company's orders with a failed parcel, of any age, as the dashboard counts them; status and cursor apply", async () => {
    ip = freshIp();
    const [who, other] = [await merchant(), await merchant()];
    const [recent, old, fine] = [await placed(who), await placed(who), await placed(who)];
    await fail(recent);
    await fail(old);
    await setStatus(fine.id, "in_transit");
    // Far outside the screen's 30 days; the triggers keep `created_at`, so they are off for this write.
    await q("set session_replication_role = replica");
    await q("update core.orders set created_at = '2025-01-10T09:00:00Z' where id = $1", [old.id]);
    await q("set session_replication_role = origin");

    expect(await ids(who)).toEqual([recent.id, old.id]);
    expect(await ids(other)).toEqual([]);
    expect(await ids(who, "parcel_status=delivery_failed&status=in_transit")).toEqual([
      recent.id,
      old.id,
    ]);
    expect(await ids(who, "parcel_status=delivery_failed&status=delivered")).toEqual([]);

    const first = await list(who, "parcel_status=delivery_failed&limit=1");
    expect(first.items.map((o) => o.id)).toEqual([recent.id]);
    const second = await list(
      who,
      `parcel_status=delivery_failed&limit=1&cursor=${first.next_cursor}`,
    );
    expect(second.items.map((o) => o.id)).toEqual([old.id]);
    expect(second.next_cursor).toBeNull();

    const failed = (await list(who, "parcel_status=delivery_failed")).items.flatMap((o) =>
      o.parcels.filter((p) => p.status === "delivery_failed"),
    );
    const dashboard = await call("GET", "/v1/me/merchant-dashboard", { cookie: who.cookie });
    expect(dashboard.statusCode).toBe(200);
    expect(failed).toHaveLength(2);
    expect(dashboard.json().parcels.delivery_failed).toBe(failed.length);
  });

  it("a private customer sees their own only; staff see all; an unknown value is 400", async () => {
    ip = freshIp();
    const [own, stranger] = [await customer(), await customer()];
    const order = await placed(own);
    await fail(order);
    expect(await ids(own)).toEqual([order.id]);
    expect(await ids(stranger)).toEqual([]);
    const agent = await staffSession("agent");
    const every = (
      await q(
        "select distinct order_id from core.parcels where status = 'delivery_failed' order by 1",
      )
    ).rows.map((r) => r.order_id as string);
    expect((await ids(agent, "parcel_status=delivery_failed&limit=100")).sort()).toEqual(
      every.sort(),
    );
    const bad = await call("GET", "/v1/orders?parcel_status=returned", { cookie: own.cookie });
    expect(bad.statusCode).toBe(400);
  });
});

describe("faults of 31 Dec: Tunis days, delivery_failed and staff_summary on the list", () => {
  type Listed = {
    id: string;
    delivery_failed?: boolean;
    staff_summary?: { driver_name: string | null; hold_reasons: string[] };
  };
  const list = async (who: { cookie: string }, query: string) => {
    const res = await call("GET", `/v1/orders?${query}`, { cookie: who.cookie });
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    return res.json().items as Listed[];
  };

  it("`from` and `to` are Africa/Tunis days: 23:30Z on the 30th is on the 31st", async () => {
    ip = freshIp();
    const who = await customer();
    const order = await placed(who);
    await q("set session_replication_role = replica");
    await q("update core.orders set created_at = '2026-12-30T23:30:00Z' where id = $1", [order.id]);
    await q("set session_replication_role = origin");
    const ids = async (query: string) => (await list(who, query)).map((o) => o.id);
    expect(await ids("from=2026-12-31&to=2026-12-31")).toEqual([order.id]);
    expect(await ids("to=2026-12-30")).toEqual([]);
  });

  it("SUI-02: `delivery_failed` on the order, and include_delivery_failed beside the status filter", async () => {
    ip = freshIp();
    const who = await customer();
    const [failed, fine] = [await placed(who), await placed(who)];
    await setStatus(failed.id, "in_transit");
    await q("update core.parcels set status = 'delivery_failed' where id = $1", [
      failed.parcels[0].id,
    ]);
    await setStatus(fine.id, "received");
    const all = await list(who, "limit=10");
    expect(all.map((o) => [o.id, o.delivery_failed])).toEqual([
      [fine.id, false],
      [failed.id, true],
    ]);
    const ids = async (query: string) => (await list(who, query)).map((o) => o.id);
    expect(await ids("status=delivered")).toEqual([]);
    expect(await ids("status=delivered&include_delivery_failed=true")).toEqual([failed.id]);
    expect(await ids("status=delivered&include_delivery_failed=false")).toEqual([]);
    expect(await ids("status=received&include_delivery_failed=true")).toEqual([fine.id, failed.id]);
    expect((await getOrder(who, failed.id)).json().delivery_failed).toBe(true);
    expect(all[0]).not.toHaveProperty("staff_summary");
  });

  it("BO-03: staff_summary carries the driver of the active mission and, for who confirms, why the order waits", async () => {
    ip = freshIp();
    const who = await customer();
    const [held, assigned] = [await placed(who), await placed(who)];
    await q("update core.orders set hold_reasons = '{latePayment}' where id = any($1)", [
      [held.id, assigned.id],
    ]);
    await setStatus(held.id, "received");
    await setStatus(assigned.id, "assigned");
    const driver = (
      await q(
        `insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', 'Chauffeur Fictif', '+21655000111') returning id`,
      )
    ).rows[0].id as string;
    await arrive(assigned.id, { driver });
    const summary = async (role: string, id: string) =>
      (await list(await staffSession(role), "limit=100")).find((o) => o.id === id)!.staff_summary;
    expect(await summary("agent", held.id)).toEqual({
      driver_name: null,
      hold_reasons: ["latePayment"],
    });
    // not `received` any more: nothing holds it
    expect(await summary("agent", assigned.id)).toEqual({
      driver_name: "Chauffeur Fictif",
      hold_reasons: [],
    });
    // DR05: the reasons are for who confirms
    expect(await summary("logistics", held.id)).toEqual({ driver_name: null, hold_reasons: [] });
  });
});
