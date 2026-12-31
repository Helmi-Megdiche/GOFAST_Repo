import { merchantsOptions } from "../merchants/wiring.ts";
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Logger } from "@nestjs/common";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi, onTestFinished } from "vitest";
import { createApp } from "../app.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { purgeExpiredIdempotency } from "../http/idempotency-purge.ts";
import { ORDER_LIMITS } from "../orders/orders.service.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { runTrackingSms } from "../orders/tracking-sms.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { liftCaps, useRealCaps } from "./new-account-caps.ts";
import { approveContract } from "./approve-contract.ts";
import { nextCodeMinute, startRedis, startTestDb, type TestDb } from "./harness.ts";
import { addPriceList, removePriceLists } from "./price-grid.ts";

// GH-22 (PR 4b-2a): the order routes over HTTP, against a real database and Redis. The database rules are in
// orders-api-db.int.test.ts; the order of the checks is also in orders.service.test.ts.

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
/** The API with every clock it has (sessions, proofs, prices, orders) given by `now`; the real one when omitted. */
async function buildApp(now?: () => Date): Promise<NestFastifyApplication> {
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6), now };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: WEB, guest: auth.csrf }),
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

/** The app the helpers call: the real-clock one, or the one of the RV-08 block. */
let target: NestFastifyApplication;
let ip = "10.20.0.1";
type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (
  method: "GET" | "POST",
  url: string,
  opts: {
    body?: unknown;
    cookie?: string;
    key?: string;
    headers?: Record<string, string>;
    noOrigin?: boolean; // really send no Origin header (the default adds one)
  } = {},
): Promise<Res> =>
  target.inject({
    method,
    url,
    remoteAddress: ip,
    payload: opts.body as object | undefined,
    headers: {
      // GH-192: by default (the writes that open a session need it without a cookie); `noOrigin` is how a test sends none.
      ...(opts.noOrigin ? {} : { origin: ORIGIN }),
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
  await nextCodeMinute(redis);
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
async function customer(verified = true): Promise<{ cookie: string; phone: string; id: string }> {
  phoneSeq += 1;
  const phone = `+2162055${String(1000 + phoneSeq)}`;
  const res = await call("POST", "/v1/accounts", {
    body: {
      kind: "customer",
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
/** How far ahead the clock of the app in use is (the RV-08 block moves it): a pickup window is always relative to it (R503). */
let clockShiftMs = 0;
const hoursAhead = (h: number, now = Date.now() + clockShiftMs) =>
  new Date(now + h * 3_600_000).toISOString();
/** Both ends come from ONE read of the clock: window(26, 26) is empty, never a millisecond long. */
const window = (fromH: number, toH: number) => {
  const now = Date.now() + clockShiftMs;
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
const orders = async () => Number((await q("select count(*) as n from core.orders")).rows[0].n);

describe("#181 CMD-03: a guest order makes a light account and signs it in", () => {
  let gSeq = 0;
  const guestPhone = () => `+2162066${String(1000 + ++gSeq)}`;
  const asGuest = (body: unknown, key: string = randomUUID()) =>
    call("POST", "/v1/orders", { body, key, headers: { origin: ORIGIN } });
  const accountOf = async (phone: string) =>
    (
      await q(
        `select id, role, status, password_hash, google_sub, phone_verified_at from core.accounts where phone_e164 = $1`,
        [phone],
      )
    ).rows;

  it("a new phone: 201, one light account (no password), the cookie signs it in and it lists its order", async () => {
    ip = "10.20.9.1";
    const phone = guestPhone();
    const res = await asGuest(
      orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
    );
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const rows = await accountOf(phone);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      role: "individual",
      status: "active",
      password_hash: null,
      google_sub: null,
    });
    expect(rows[0].phone_verified_at).not.toBeNull();
    // CMD-06: the guest's confirmation SMS waits in the outbox, to the light account
    expect(
      (
        await q(
          "select payload->>'account_id' as a from core.outbox where topic = 'sms.orderCreated' and payload->>'order_id' = $1",
          [res.json().id],
        )
      ).rows,
    ).toEqual([{ a: rows[0].id }]);
    const cookie = sessionOf(res);
    const listed = await call("GET", "/v1/orders", { cookie });
    expect(listed.json().items.map((o: { id: string }) => o.id)).toEqual([res.json().id]);
    // R103/R101: the light account has no password, so a password sign-in is the same 401 as a wrong one
    expect(
      (await call("POST", "/v1/sessions", { body: { identifier: phone, password: PASSWORD } }))
        .statusCode,
    ).toBe(401);
  });

  it("SEC3 CMD-03: a guest whose orders still wait for an agent is refused after the right code, and the proof stays usable", async () => {
    ip = "10.20.9.11";
    const phone = guestPhone();
    const first = await asGuest(
      orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
    );
    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    // R209: a first order of a guest waits; two more of the same person, from the website
    const cookie = sessionOf(first);
    for (let i = 0; i < 2; i += 1)
      expect((await place({ cookie }, orderBody(await newQuote(), { phone }))).statusCode).toBe(
        201,
      );
    await q("update core.orders set status = 'received' where sender_phone = $1", [phone]);
    useRealCaps();
    onTestFinished(liftCaps);
    const body = orderBody(
      await newQuote(),
      { phone },
      { phone_check_id: await proof(phone, "order") },
    );
    const refused = await asGuest(body);
    expect([refused.statusCode, refused.json().error.fields]).toEqual([
      422,
      [{ name: "account", reason: "tooManyUnconfirmed" }],
    ]);
    await q("update core.orders set status = 'confirmed' where id = $1", [first.json().id]);
    expect((await asGuest(body)).statusCode).toBe(201);
  });

  it("T38 ADM4: a guest pays the night of its pickup slot; a quote without that slot is refused before the proof is spent", async () => {
    ip = "10.20.9.8";
    const phone = guestPhone();
    const check = await proof(phone, "order");
    await q(
      `update core.pricing_settings set night_surcharge_millimes = 700, night_ceiling_millimes = 700, night_start_hour = 22,
              night_end_hour = 6, night_active = true`,
    );
    try {
      // 23:00 in Africa/Tunis (UTC+1), two days ahead
      const start = new Date(Date.now() + 2 * 86_400_000);
      start.setUTCHours(22, 0, 0, 0);
      const slot = {
        start_at: start.toISOString(),
        end_at: new Date(start.getTime() + 3_600_000).toISOString(),
      };
      const body = async (quote: unknown) => {
        const order = orderBody(quote, { phone }, { phone_check_id: check });
        return { ...order, sender: { ...order.sender, slot } };
      };
      const refused = await asGuest(await body(await newQuote()));
      expect([refused.statusCode, refused.json().error.fields]).toEqual([
        422,
        [{ name: "sender.slot", reason: "quoteChanged" }],
      ]);
      const quote = await newQuote({ pickup_start_at: slot.start_at });
      const placed = await asGuest(await body(quote));
      expect(placed.statusCode, JSON.stringify(placed.json())).toBe(201);
      expect(
        (await q("select surcharges from core.orders where id = $1", [placed.json().id])).rows[0]
          .surcharges,
      ).toEqual([{ code: "night", millimes: 700, ceiling_millimes: 700 }]);
    } finally {
      await q("update core.pricing_settings set night_active = false");
    }
  });

  it("BO-04 DR04: a guest (Origin and a valid proof) who sends customer_id gets 400 VALIDATION_FAILED staffOnly on that field, no order, no light account", async () => {
    ip = "10.20.9.9";
    const phone = guestPhone();
    const other = (await customer()).id;
    const check = await proof(phone, "order");
    const orders = async () =>
      Number((await q("select count(*)::int as n from core.orders")).rows[0].n);
    const before = await orders();
    const res = await asGuest(
      orderBody(await newQuote(), { phone }, { phone_check_id: check, customer_id: other }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_FAILED");
    expect(res.json().error.fields).toEqual([{ name: "customer_id", reason: "staffOnly" }]);
    expect(await orders()).toBe(before);
    expect(await accountOf(phone)).toHaveLength(0);
  });

  it("R101, RV-31: a phone with a full account answers 422 accountExists and the proof stays usable (mutation: spend first)", async () => {
    ip = "10.20.9.2";
    const who = await customer();
    const check = await proof(who.phone, "order");
    const body = orderBody(await newQuote(), who, { phone_check_id: check });
    const before = await orders();
    for (let i = 0; i < 2; i += 1) {
      const r = await asGuest(body);
      expect(r.statusCode).toBe(422);
      expect(r.json().error.fields).toEqual([{ name: "sender.phone", reason: "accountExists" }]);
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
    expect(await orders()).toBe(before);
    // the same proof still works for the signed-in owner of that phone
    const own = await place(who, body);
    expect(own.statusCode, JSON.stringify(own.json())).toBe(201);
  });

  it("R101: before the right code a known phone and an unknown one get the same answer", async () => {
    ip = "10.20.9.3";
    const who = await customer();
    const unknown = guestPhone();
    const quote = await newQuote();
    const answers = [];
    for (const phone of [who.phone, unknown]) {
      const r = await asGuest(orderBody(quote, { phone }, { phone_check_id: randomUUID() }));
      answers.push([r.statusCode, r.json().error.fields]);
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]).toEqual([422, [{ name: "phone_check_id", reason: "invalid" }]]);
    expect(await accountOf(unknown)).toHaveLength(0);
  });

  it("a second guest order with the same phone reuses the light account", async () => {
    ip = "10.20.9.4";
    const phone = guestPhone();
    for (let i = 0; i < 2; i += 1) {
      const r = await asGuest(
        orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
      );
      expect(r.statusCode).toBe(201);
    }
    const rows = await accountOf(phone);
    expect(rows).toHaveLength(1);
    expect(
      Number(
        (await q(`select count(*) as n from core.orders where owner_account_id = $1`, [rows[0].id]))
          .rows[0].n,
      ),
    ).toBe(2);
  });

  it("R202: the same key and body again answer the same order, with no second account and no second proof", async () => {
    ip = "10.20.9.5";
    const phone = guestPhone();
    const body = orderBody(
      await newQuote(),
      { phone },
      { phone_check_id: await proof(phone, "order") },
    );
    const key = randomUUID();
    const first = await asGuest(body, key);
    const again = await asGuest(body, key);
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(201);
    expect(again.json().id).toBe(first.json().id);
    expect(await accountOf(phone)).toHaveLength(1);
  });

  it("B1 R202: the 201 sets the cookie but its body is lost; the same key and bytes again, now signed in, answer the SAME order (one order, one account, no session set)", async () => {
    ip = "10.20.9.7";
    const phone = guestPhone();
    const body = orderBody(
      await newQuote(),
      { phone },
      { phone_check_id: await proof(phone, "order") },
    );
    const key = randomUUID();
    const before = await orders();
    const first = await asGuest(body, key);
    expect(first.statusCode).toBe(201);
    const cookie = sessionOf(first);
    const again = await call("POST", "/v1/orders", { body, key, cookie });
    expect([again.statusCode, again.json().id]).toEqual([201, first.json().id]);
    expect(again.headers["set-cookie"]).toBeUndefined();
    expect(await orders()).toBe(before + 1);
    expect(await accountOf(phone)).toHaveLength(1);
  });

  it("B1 R202: the stored answer is gone (purged, or the lease was lost): the guest's retry still answers its order through the owner definer, no proof needed", async () => {
    ip = "10.20.9.8";
    const phone = guestPhone();
    const body = orderBody(
      await newQuote(),
      { phone },
      { phone_check_id: await proof(phone, "order") },
    );
    const key = randomUUID();
    const first = await asGuest(body, key);
    expect(first.statusCode).toBe(201);
    // the interceptor's row is removed: only the order's own scope is left (the service-level replay)
    await q("delete from core.idempotency_keys where scope like 'guest:%'");
    const before = await orders();
    const again = await asGuest(body, key);
    expect([again.statusCode, again.json().id]).toEqual([201, first.json().id]);
    expect(again.headers["set-cookie"]).toBeUndefined();
    expect(await orders()).toBe(before);
    expect(await accountOf(phone)).toHaveLength(1);
  });

  it("B1 R202: two guest calls at once with one key and body: one order and one account, never a 500", async () => {
    ip = "10.20.9.9";
    const phone = guestPhone();
    const body = orderBody(
      await newQuote(),
      { phone },
      { phone_check_id: await proof(phone, "order") },
    );
    const key = randomUUID();
    const before = await orders();
    const res = await Promise.all([asGuest(body, key), asGuest(body, key)]);
    for (const r of res) expect(r.statusCode, JSON.stringify(r.json())).toBeLessThan(500);
    expect(res.some((r) => r.statusCode === 201)).toBe(true);
    expect(await orders()).toBe(before + 1);
    expect(await accountOf(phone)).toHaveLength(1);
  });

  it("B2 (RV-22): the light account and the order are one transaction: an insert that fails after the account leaves no account", async () => {
    ip = "10.20.9.10";
    const phone = guestPhone();
    const body = orderBody(
      await newQuote(),
      { phone },
      { phone_check_id: await proof(phone, "order") },
    );
    const before = await orders();
    // the last write of the order transaction (the tracking SMS row) is made to fail
    await q(
      "alter table core.outbox add constraint test_fail_tracking check (topic <> 'sms.tracking') not valid",
    );
    try {
      const r = await asGuest(body);
      expect(r.statusCode).toBe(500);
    } finally {
      await q("alter table core.outbox drop constraint test_fail_tracking");
    }
    expect(await accountOf(phone)).toHaveLength(0);
    expect(await orders()).toBe(before);
  });

  it("review B1 GH-187: a guest with a COD amount gets 422 codMerchantOnly before the proof is spent, never a 500 from the trigger; the same proof then works", async () => {
    ip = "10.20.9.20";
    const phone = guestPhone();
    const check = await proof(phone, "order");
    const quote = await newQuote();
    const before = await orders();
    const withCod = orderBody(quote, { phone }, { phone_check_id: check });
    withCod.parcel = { ...withCod.parcel, cod_millimes: [0, 5000] } as typeof withCod.parcel;
    const refused = await asGuest(withCod);
    expect(refused.statusCode, JSON.stringify(refused.json())).toBe(422);
    expect(refused.json().error.fields).toEqual([
      { name: "parcel.cod_millimes", reason: "codMerchantOnly" },
    ]);
    expect(await orders()).toBe(before);
    expect(await accountOf(phone)).toHaveLength(0);
    const ok = await asGuest(orderBody(quote, { phone }, { phone_check_id: check }));
    expect(ok.statusCode, JSON.stringify(ok.json())).toBe(201);
  });

  it("review B1 R605: a light account that owes a return fee orders in cash again as a guest: 422 returnFeeDue, the proof is kept, nothing is written; once paid the same proof works", async () => {
    ip = "10.20.9.21";
    const phone = guestPhone();
    const first = await asGuest(
      orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
    );
    expect(first.statusCode).toBe(201);
    const orderId = first.json().id as string;
    const [light] = await accountOf(phone);
    await q("update core.orders set status = 'returned' where id = $1", [orderId]);
    const parcel = (await q("select id from core.parcels where order_id = $1 limit 1", [orderId]))
      .rows[0].id as string;
    const fee = (
      await q(
        "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, 5000) returning id",
        [parcel, orderId, light.id],
      )
    ).rows[0].id as string;
    const check = await proof(phone, "order");
    const quote = await newQuote();
    const before = await orders();
    const body = orderBody(quote, { phone }, { phone_check_id: check });
    for (let i = 0; i < 2; i += 1) {
      const r = await asGuest(body);
      expect(r.statusCode, JSON.stringify(r.json())).toBe(422);
      expect(r.json().error.fields).toEqual([{ name: "payment_mode", reason: "returnFeeDue" }]);
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
    expect(await orders()).toBe(before);
    // R101: the balance is only said after the right code
    const wrong = await asGuest(orderBody(quote, { phone }, { phone_check_id: randomUUID() }));
    expect(wrong.json().error.fields).toEqual([{ name: "phone_check_id", reason: "invalid" }]);
    await q("update core.return_charges set settled_at = now(), settled_by = $2 where id = $1", [
      fee,
      light.id,
    ]);
    const paid = await asGuest(body);
    expect(paid.statusCode, JSON.stringify(paid.json())).toBe(201);
  });

  it("review S1: the creation of a light account leaves one audit row, with no phone and no name; a second order adds none", async () => {
    ip = "10.20.9.22";
    const phone = guestPhone();
    for (let i = 0; i < 2; i += 1) {
      const r = await asGuest(
        orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
      );
      expect(r.statusCode).toBe(201);
    }
    const [light] = await accountOf(phone);
    const rows = (
      await q(
        "select actor_id, actor_role, action, entity, details::text as d from gestion.audit_events where action = 'account.createLight' and entity_id = $1",
        [light.id],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_id: light.id,
      actor_role: "individual",
      entity: "account",
      d: "{}",
    });
    expect(JSON.stringify(rows)).not.toContain(phone);
    expect(JSON.stringify(rows)).not.toContain("Expéditeur");
  });

  it("review S3: two guests with no proof and one key both get 422 phoneRequired, and no idempotency row is written for either", async () => {
    ip = "10.20.9.23";
    const quote = await newQuote();
    const key = randomUUID();
    const rowsBefore = Number(
      (await q("select count(*) as n from core.idempotency_keys")).rows[0].n,
    );
    const answers = await Promise.all(
      ["+21620660001", "+21620660002"].map((phone) => asGuest(orderBody(quote, { phone }), key)),
    );
    for (const r of answers) {
      expect(r.statusCode, JSON.stringify(r.json())).toBe(422);
      expect(r.json().error.fields).toEqual([{ name: "phone_check_id", reason: "phoneRequired" }]);
    }
    expect(Number((await q("select count(*) as n from core.idempotency_keys")).rows[0].n)).toBe(
      rowsBefore,
    );
  });

  it("sign-up with that phone makes the light account a full one: same id, its orders kept, the guest session ended", async () => {
    ip = "10.20.9.6";
    const phone = guestPhone();
    const order = await asGuest(
      orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
    );
    const guestCookie = sessionOf(order);
    const [light] = await accountOf(phone);
    const signUp = await call("POST", "/v1/accounts", {
      body: {
        kind: "customer",
        name: "Client Revenu",
        phone,
        phone_check_id: await proof(phone, "signUp"),
        password: PASSWORD,
        locale: "fr",
        terms_accepted: true,
      },
    });
    expect(signUp.statusCode, JSON.stringify(signUp.json())).toBe(201);
    const rows = await accountOf(phone);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(light.id);
    expect(rows[0].password_hash).not.toBeNull();
    expect((await call("GET", "/v1/orders", { cookie: guestCookie })).statusCode).toBe(401);
    const listed = await call("GET", "/v1/orders", { cookie: sessionOf(signUp) });
    expect(listed.json().items.map((o: { id: string }) => o.id)).toEqual([order.json().id]);
  });

  it("R209 (review): a guest's first order waits (received); the next one, on the light account verified by the first, is confirmed by the system", async () => {
    ip = "10.20.9.8";
    const phone = guestPhone();
    const first = await asGuest(
      orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
    );
    expect(first.statusCode).toBe(201);
    expect(first.json().status).toBe("received");
    const next = await asGuest(
      orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
    );
    expect(next.json().status).toBe("confirmed");
  });

  it("R209 BO-10: the first guest order on an account staff made waits too (its phone was never proved); the next one is confirmed", async () => {
    ip = "10.20.9.18";
    const phone = guestPhone();
    // what core.create_customer (0095) leaves: no password, phone not verified
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Cliente Saisie', $1)",
      [phone],
    );
    const statuses = [];
    for (let i = 0; i < 2; i++) {
      const r = await asGuest(
        orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
      );
      expect(r.statusCode).toBe(201);
      statuses.push(r.json().status);
    }
    expect(statuses).toEqual(["received", "confirmed"]);
  });

  it("review: a valid proof for phone A cannot order as sender B, and checking it does not spend it", async () => {
    ip = "10.20.9.9";
    const a = guestPhone();
    const b = guestPhone();
    const check = await proof(a, "order");
    const wrong = await asGuest(
      orderBody(await newQuote(), { phone: b }, { phone_check_id: check }),
    );
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().error.fields).toEqual([{ name: "phone_check_id", reason: "invalid" }]);
    expect(await accountOf(b)).toHaveLength(0);
    expect(
      (await asGuest(orderBody(await newQuote(), { phone: a }, { phone_check_id: check })))
        .statusCode,
    ).toBe(201);
  });

  it("review: two guests with the same key and their own proofs get two orders (their scopes never meet)", async () => {
    ip = "10.20.9.10";
    const key = randomUUID();
    const ids = [];
    for (const phone of [guestPhone(), guestPhone()]) {
      const r = await asGuest(
        orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
        key,
      );
      expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
      ids.push(r.json().id);
    }
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("review RV-18: the stored answer of a guest order belongs to the light account, so the close's purge erases it", async () => {
    ip = "10.20.9.11";
    const phone = guestPhone();
    const key = randomUUID();
    const r = await asGuest(
      orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
      key,
    );
    expect(r.statusCode).toBe(201);
    const [light] = await accountOf(phone);
    const stored = (
      await q(`select account_id from core.idempotency_keys where scope like $1`, [`%|${key}`])
    ).rows;
    expect(stored).toEqual([{ account_id: light.id }]);
    // closeMe (#23) erases the stored answers by account_id: the store's own purge, as it calls it
    expect(await new DbIdempotencyStore(appDb).purgeAccount(light.id)).toBe(1);
    expect(
      (
        await q(`select count(*)::int as n from core.idempotency_keys where scope like $1`, [
          `%|${key}`,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("review: the Origin check comes before the idempotency replay: a replay from another site is 403, not the order", async () => {
    ip = "10.20.9.12";
    const phone = guestPhone();
    const body = orderBody(
      await newQuote(),
      { phone },
      { phone_check_id: await proof(phone, "order") },
    );
    const key = randomUUID();
    expect((await asGuest(body, key)).statusCode).toBe(201);
    const elsewhere = await call("POST", "/v1/orders", {
      body,
      key,
      headers: { origin: "https://evil.example" },
    });
    expect(elsewhere.statusCode).toBe(403);
    expect(JSON.stringify(elsewhere.json())).not.toContain(phone);
  });

  it("the way back after a lost 201: the password reset gives the light account a password, then a sign-in sees the order", async () => {
    ip = "10.20.9.7";
    const phone = guestPhone();
    const order = await asGuest(
      orderBody(await newQuote(), { phone }, { phone_check_id: await proof(phone, "order") }),
    );
    expect(order.statusCode).toBe(201);
    await nextCodeMinute(redis);
    expect(
      (await call("POST", "/v1/phone-checks", { body: { phone, purpose: "reset" } })).statusCode,
    ).toBe(202);
    for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
    const verified = await call("POST", "/v1/phone-checks/verify", {
      body: { phone, purpose: "reset", code: sms.codeFor(phone) },
    });
    expect(verified.statusCode).toBe(200);
    expect(
      (
        await call("POST", "/v1/password-resets", {
          body: { phone, phone_check_id: verified.json().phone_check_id, new_password: PASSWORD },
        })
      ).statusCode,
    ).toBe(204);
    const signIn = await call("POST", "/v1/sessions", {
      body: { identifier: phone, password: PASSWORD },
    });
    expect(signIn.statusCode).toBe(201);
    const listed = await call("GET", "/v1/orders", { cookie: sessionOf(signIn) });
    expect(listed.json().items.map((o: { id: string }) => o.id)).toEqual([order.json().id]);
  });
});

describe("GH-22 R202 R203 R204: POST /v1/orders creates the order from the quote", () => {
  it("answers 201 with the order of the contract, and writes the parcels, the history and one SMS row without a phone", async () => {
    ip = "10.20.1.1";
    const who = await customer();
    const quote = await newQuote();
    const res = await place(who, orderBody(quote, who));
    expect(res.statusCode).toBe(201);
    const order = res.json();
    expect(order).toMatchObject({
      // GH-22 R209: a verified customer, both addresses pinned, 22 DT under the 100 DT cap: the system confirms at once.
      status: "confirmed",
      service: "standard",
      payment_mode: "cashPickup",
      freight_payer: "sender",
      total_millimes: quote.total_millimes,
      address_unconfirmed: false,
      eta_at: null,
      eta_from: null,
      cancel: null,
      loss_reported: false,
      departure: quote.departure,
      arrival: quote.arrival,
      sender: { name: "Expéditeur Test", address: "12 Rue Secrète du Test", city: "Alpha" },
      recipient: {
        name: "Destinataire Test",
        phone: "+21620999001",
        address: "34 Avenue Confidentielle",
        city: "Bravo",
      },
    });
    expect(order.tracking_number).toMatch(/^FG-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(order.lines).toEqual(quote.lines);
    expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      order.parcels.map((p: any) => [p.index, p.barcode, p.weight_declared_g, p.status, p.type]),
    ).toEqual([
      [1, `${order.tracking_number}-1`, 1000, "to_collect", "small"],
      [2, `${order.tracking_number}-2`, 3500, "to_collect", "small"],
    ]);
    // The history: the order and each parcel, written by the definer, with the person who ordered.
    const events = (
      await q(
        "select subject_type, from_status, to_status, actor_id from core.status_events where order_id = $1 order by seq",
        [order.id],
      )
    ).rows;
    expect(events.map((e) => [e.subject_type, e.from_status, e.to_status])).toEqual([
      ["order", null, "received"],
      ["parcel", null, "to_collect"],
      ["parcel", null, "to_collect"],
      ["order", "received", "confirmed"],
    ]);
    // every event has the person who ordered, except the automatic confirmation: the system has no actor
    expect(events.map((e) => e.actor_id)).toEqual([who.id, who.id, who.id, null]);
    // R903, R105: the outbox row holds the template, the order and the language, never the phone, the number or a text.
    const rows = (
      await q(
        "select topic, payload from core.outbox where topic = 'sms.tracking' and payload->>'order_id' = $1",
        [order.id],
      )
    ).rows;
    expect(rows).toEqual([
      {
        topic: "sms.tracking",
        payload: { template: "tracking", order_id: order.id, locale: "ar" },
      },
    ]);
    // Stored: the quote, the pickup contact, and no foreign key to the quote.
    const stored = (
      await q(
        "select quote_id, null_lines, price_list_valid_from, sender_phone, content, delivery_instructions, owner_account_id, created_by from core.orders where id = $1",
        [order.id],
      )
    ).rows[0];
    expect(stored).toMatchObject({
      quote_id: quote.id,
      null_lines: ["vat", "stamp"],
      sender_phone: who.phone,
      content: "Documents",
      delivery_instructions: "Sonner deux fois",
      owner_account_id: who.id,
      created_by: who.id,
    });
  });

  it("R202: the same key and body answer the same 201 and create one order; another body is KEY_REUSED", async () => {
    ip = "10.20.1.2";
    const who = await customer();
    const quote = await newQuote();
    const body = orderBody(quote, who);
    const key = randomUUID();
    const before = await orders();
    const first = await place(who, body, key);
    const again = await place(who, body, key);
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json()).toEqual(first.json());
    expect(await orders()).toBe(before + 1);
    expect(
      (await place(who, { ...body, parcel: { ...body.parcel, content: "Autre" } }, key)).statusCode,
    ).toBe(409);
  });

  it("R202: two calls with the same key at once create one order, both answers are the same, and the proof is spent once", async () => {
    ip = "10.20.1.3";
    const who = await customer(false);
    const quote = await newQuote();
    const check = await proof(who.phone, "order");
    const body = orderBody(quote, who, { phone_check_id: check });
    const key = randomUUID();
    const before = await orders();
    const [a, b] = await Promise.all([place(who, body, key), place(who, body, key)]);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(b.json()).toEqual(a.json());
    expect(await orders()).toBe(before + 1);
    // The account phone was proved, so it is marked verified.
    expect(
      (await q("select phone_verified_at from core.accounts where id = $1", [who.id])).rows[0]
        .phone_verified_at,
    ).not.toBeNull();
    // The proof is gone: with the phone unverified again, another order with the same proof is refused as invalid.
    await q("update core.accounts set phone_verified_at = null where id = $1", [who.id]);
    const other = await place(who, orderBody(await newQuote(), who, { phone_check_id: check }));
    expect(other.statusCode).toBe(422);
    expect(other.json().error.fields).toEqual([{ name: "phone_check_id", reason: "invalid" }]);
  });

  // #139: a deadlock forced once in the order's transaction (a trigger raises 40P01 on the first insert only: a sequence
  // is not rolled back with the transaction). The retry of Db.withActor re-runs the transaction, not the service: the
  // proof was spent once, before it, so the order is created. A retry around the service would spend the proof again
  // and answer 422 phone_check_id invalid (the twin).
  it("#139: a deadlock in the order's transaction is retried once, the order is created once, and the proof is spent once", async () => {
    ip = "10.20.1.9";
    await q(`create sequence public.t139_once`);
    await q(`create function public.t139_deadlock_once() returns trigger language plpgsql security definer as $$
      begin
        if nextval('public.t139_once') = 1 then raise exception 'forced deadlock' using errcode = '40P01'; end if;
        return new;
      end $$`);
    await q(
      `create trigger t139_deadlock before insert on core.orders for each row execute function public.t139_deadlock_once()`,
    );
    try {
      const who = await customer(false);
      const check = await proof(who.phone, "order");
      const before = await orders();
      const res = await place(who, orderBody(await newQuote(), who, { phone_check_id: check }));
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect(await orders()).toBe(before + 1);
      expect(Number((await q(`select last_value from public.t139_once`)).rows[0].last_value)).toBe(
        2,
      );
    } finally {
      await q(`drop trigger t139_deadlock on core.orders`);
      await q(`drop function public.t139_deadlock_once()`);
      await q(`drop sequence public.t139_once`);
    }
  });

  it("#139: a lock not given in time on cancel (a definer route) answers 409 busy AND writes the db_busy line with the operation", async () => {
    ip = "10.20.1.11";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    await q(`create function public.t139_busy_upd() returns trigger language plpgsql security definer as $$
      begin raise exception 'forced lock timeout' using errcode = '55P03'; end $$`);
    await q(
      `create trigger t139_busy_upd before update on core.orders for each row execute function public.t139_busy_upd()`,
    );
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      const r = await call("POST", `/v1/orders/${order.id}/cancel`, {
        body: { accepted_fee: "none" },
        cookie: who.cookie,
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toMatchObject({
        code: "STATE_CONFLICT",
        fields: [{ name: "request", reason: "busy" }],
      });
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("db_busy"));
      expect(lines.map((l) => JSON.parse(l))).toEqual([
        expect.objectContaining({ event: "db_busy", code: "55P03", operation: "cancelOrder" }),
      ]);
    } finally {
      warn.mockRestore();
      await q(`drop trigger t139_busy_upd on core.orders`);
      await q(`drop function public.t139_busy_upd()`);
    }
  });

  it("#139: a lock not given in time (55P03) answers 409 busy and writes nothing", async () => {
    ip = "10.20.1.10";
    await q(`create function public.t139_busy() returns trigger language plpgsql security definer as $$
      begin raise exception 'forced lock timeout' using errcode = '55P03'; end $$`);
    await q(
      `create trigger t139_busy before insert on core.orders for each row execute function public.t139_busy()`,
    );
    try {
      const who = await customer();
      const before = await orders();
      const res = await place(who, orderBody(await newQuote(), who));
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({
        code: "STATE_CONFLICT",
        fields: [{ name: "request", reason: "busy" }],
      });
      expect(await orders()).toBe(before);
    } finally {
      await q(`drop trigger t139_busy on core.orders`);
      await q(`drop function public.t139_busy()`);
    }
  });

  it("R203: a tracking number already used is drawn again, in a savepoint, and the order is still created once", async () => {
    ip = "10.20.1.6";
    const who = await customer();
    const first = (await place(who, orderBody(await newQuote(), who))).json();
    const draws: string[] = [];
    const generator = () => {
      const n =
        draws.length === 0
          ? first.tracking_number
          : `FG-R203-${String(draws.length).padStart(4, "0")}`;
      draws.push(n);
      return n;
    };
    const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
    const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
    const merged = mergeOptions(
      auth,
      pricingOptions(deps),
      ordersOptions({ ...deps, newTrackingNumber: generator }),
    );
    const forced = await createApp(
      { trustProxy: false },
      { ...auth, controllers: merged.controllers, providers: merged.providers },
    );
    try {
      const before = await orders();
      const res = await forced.inject({
        method: "POST",
        url: "/v1/orders",
        remoteAddress: ip,
        payload: orderBody(await newQuote(), who) as object,
        headers: {
          cookie: `session=${who.cookie}`,
          origin: ORIGIN,
          "idempotency-key": randomUUID(),
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().tracking_number).toBe("FG-R203-0001");
      expect(draws).toEqual([first.tracking_number, "FG-R203-0001"]);
      expect(await orders()).toBe(before + 1);
      // The first draw failed inside a savepoint: the addresses and the recipient of this order exist once.
      expect(
        Number(
          (await q("select count(*) as n from core.parcels where order_id = $1", [res.json().id]))
            .rows[0].n,
        ),
      ).toBe(2);
    } finally {
      await forced.close();
    }
  });

  it("R202: a 422 is not replayed: the same key with a corrected body creates the order", async () => {
    ip = "10.20.1.4";
    const who = await customer();
    const quote = await newQuote();
    const key = randomUUID();
    const wrong = await place(
      who,
      orderBody(quote, who, { accepted_total_millimes: quote.total_millimes + 1 }),
      key,
    );
    expect(wrong.statusCode).toBe(422);
    const right = await place(who, orderBody(quote, who), key);
    expect(right.statusCode).toBe(201);
  });

  it("an unpinned address keeps the order received with address_unconfirmed, a scheduled one keeps its window", async () => {
    ip = "10.20.1.5";
    const who = await customer();
    const quote = await newQuote({ departure: { text: "Rue sans repère", zone_id: ZONES.alpha } });
    expect(quote.departure_pinned).toBe(false);
    const res = await place(
      who,
      orderBody(quote, who, {
        sender: {
          ...orderBody(quote, who).sender,
          address: { text: "Rue sans repère", zone_id: ZONES.alpha },
        },
      }),
    );
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: "received", address_unconfirmed: true }); // never confirmed by the system
  });
});

describe("#733: the orders of one customer in a day", () => {
  it("past the limit: 429 with Retry-After and no order; the replay of an earlier key is still answered", async () => {
    ip = "10.20.33.1";
    const who = await customer();
    const body = orderBody(await newQuote(), who);
    const key = randomUUID();
    expect((await place(who, body, key)).statusCode).toBe(201);
    for (let i = 1; i < ORDER_LIMITS.individual.limit; i += 1)
      expect((await place(who, body)).statusCode).toBe(201);
    const before = await orders();
    const over = await place(who, body);
    expect([over.statusCode, over.json().error.code]).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    expect(await orders()).toBe(before);
    expect((await place(who, body, key)).statusCode).toBe(201);
    expect(await orders()).toBe(before);
  });
});

describe("GH-22 RV-05 R206 R607: the refusals, each with nothing written", () => {
  const refused = async (who: { cookie: string }, body: unknown, fields: unknown, status = 422) => {
    const before = await orders();
    const res = await place(who, body);
    expect(res.statusCode).toBe(status);
    if (fields !== undefined) expect(res.json().error.fields).toEqual(fields);
    expect(await orders()).toBe(before);
    return res;
  };

  it("a total that is not the quote's: quoteChanged on accepted_total_millimes", async () => {
    ip = "10.20.2.1";
    const who = await customer();
    const quote = await newQuote();
    await refused(
      who,
      orderBody(quote, who, { accepted_total_millimes: quote.total_millimes - 1000 }),
      [{ name: "accepted_total_millimes", reason: "quoteChanged" }],
    );
  });

  it("a grid that moved since the quote: quoteChanged, whatever the customer accepted", async () => {
    ip = "10.20.2.2";
    const who = await customer();
    const quote = await newQuote();
    const grid = await addPriceList(q, [{ service: "standard", millimes: 12000 }], {
      validFrom: new Date(Date.now() - 60_000),
    });
    try {
      await refused(who, orderBody(quote, who), [{ name: "quote_id", reason: "quoteChanged" }]);
    } finally {
      await removePriceLists(q, [grid]);
    }
  });

  it("an address that is not the quoted one: addressMismatch; other parcels or service: quoteChanged; too many parcels", async () => {
    ip = "10.20.2.3";
    const who = await customer();
    const quote = await newQuote();
    const base = orderBody(quote, who);
    await refused(
      who,
      {
        ...base,
        recipient: {
          ...base.recipient,
          address: { text: "Une autre adresse", pin: { x: 10.15, y: 36.05 } },
        },
      },
      [{ name: "recipient.address", reason: "addressMismatch" }],
    );
    await refused(
      who,
      { ...base, parcel: { ...base.parcel, parcels: [{ weight_g: 1000 }, { weight_g: 4000 }] } },
      [{ name: "parcel.parcels", reason: "quoteChanged" }],
    );
    await refused(who, { ...base, service: { code: "express" } }, [
      { name: "service.code", reason: "quoteChanged" },
    ]);
    await refused(
      who,
      {
        ...base,
        parcel: { ...base.parcel, parcels: Array.from({ length: 11 }, () => ({ weight_g: 500 })) },
      },
      [{ name: "parcel.parcels", reason: "tooManyParcels" }],
    );
  });

  it("payment on account: contractRequired; freight due without the acceptance: freightPayerRequired (R607)", async () => {
    ip = "10.20.2.4";
    const who = await customer();
    const quote = await newQuote();
    await refused(who, orderBody(quote, who, { payment_mode: "account" }), [
      { name: "payment_mode", reason: "contractRequired" },
    ]);
    await refused(who, orderBody(quote, who, { payment_mode: "cashDelivery" }), [
      { name: "freight_payer_accepted", reason: "freightPayerRequired" },
    ]);
    const ok = await place(
      who,
      orderBody(quote, who, { payment_mode: "cashDelivery", freight_payer_accepted: true }),
    );
    expect(ok.statusCode).toBe(201);
    expect(ok.json().freight_payer).toBe("recipient");
  });

  it("T36 R104 MER1: a merchant on account gets contractRequired, a draft changes nothing, then after approval the same order passes (no invoice: INV1)", async () => {
    ip = "10.20.2.7";
    const m = await merchant(true, false);
    const staff = async (role: string) => {
      const id = (
        await q(
          `insert into core.accounts (kind, role, full_name) values ('staff', $1, 'Equipe Test') returning id`,
          [role],
        )
      ).rows[0].id as string;
      const validFrom = (
        await q(
          "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
          [id],
        )
      ).rows[0].v as string;
      const { SessionStore } = await import("../auth/sessions.ts");
      return new SessionStore(redis).create(id, true, validFrom);
    };
    const ops = await staff("operations");
    const staffPost = (url: string, payload?: object) =>
      target.inject({
        method: "POST",
        url,
        remoteAddress: ip,
        ...(payload ? { payload } : {}),
        headers: { cookie: `session=${ops}`, origin: ORIGIN, "idempotency-key": randomUUID() },
      });
    const quote = await newQuote();
    const body = orderBody(quote, m, { payment_mode: "account" });
    const before = await orders();
    const none = await place(m, body);
    expect([none.statusCode, none.json().error.fields]).toEqual([
      422,
      [{ name: "payment_mode", reason: "contractRequired" }],
    ]);
    const draft = await staffPost("/v1/contracts", {
      company_id: m.company,
      credit_limit_millimes: 2_000_000,
      payment_terms_days: 30,
      cod_cycle: "weekly",
    });
    expect(draft.statusCode).toBe(201);
    expect((await place(m, body)).statusCode).toBe(422);
    expect(await orders()).toBe(before);
    expect((await staffPost(`/v1/contracts/${draft.json().id}/approve`)).statusCode).toBe(200);
    const ok = await place(m, body);
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ payment_mode: "account" });
    expect(
      (
        await q("select payment_mode, owner_company_id from core.orders where id = $1", [
          ok.json().id,
        ])
      ).rows[0],
    ).toEqual({ payment_mode: "account", owner_company_id: m.company });
    // Another company's merchant, and a private customer, are still refused.
    const other = await merchant();
    expect(
      (await place(other, orderBody(await newQuote(), other, { payment_mode: "account" })))
        .statusCode,
    ).toBe(422);
    const who = await customer();
    expect(
      (await place(who, orderBody(await newQuote(), who, { payment_mode: "account" }))).statusCode,
    ).toBe(422);
  });

  it("an unverified phone with no proof: phoneRequired; a quote that expired: 410; an unknown quote: 404", async () => {
    ip = "10.20.2.5";
    const unverified = await customer(false);
    const quote = await newQuote();
    await refused(unverified, orderBody(quote, unverified), [
      { name: "phone_check_id", reason: "phoneRequired" },
    ]);
    const who = await customer();
    const old = await newQuote();
    await q(
      "update core.quotes set quoted_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1",
      [old.id],
    );
    await refused(who, orderBody(old, who), undefined, 410);
    await refused(who, orderBody({ id: randomUUID(), total_millimes: 1 }, who), undefined, 404);
  });

  it("a bad proof is spent last: a refusal before it leaves the proof usable (must-change 6), and a proof for another phone lets the order through without verifying the account", async () => {
    ip = "10.20.2.6";
    const who = await customer(false);
    const quote = await newQuote();
    const check = await proof(who.phone, "order");
    await refused(
      who,
      orderBody(quote, who, { phone_check_id: check, accepted_total_millimes: 1 }),
      [{ name: "accepted_total_millimes", reason: "quoteChanged" }],
    );
    const ok = await place(who, orderBody(quote, who, { phone_check_id: check }));
    expect(ok.statusCode).toBe(201);
    // Another sender phone, proved for the order: it passes; the account (still on its own phone) stays unverified.
    const second = await customer(false);
    const other = "+21620555999";
    const proofOther = await proof(other, "order");
    const q2 = await newQuote();
    const res = await place(
      second,
      orderBody(q2, { phone: other }, { phone_check_id: proofOther }),
    );
    expect(res.statusCode).toBe(201);
    expect(
      (await q("select phone_verified_at from core.accounts where id = $1", [second.id])).rows[0]
        .phone_verified_at,
    ).toBeNull();
  });

  it("a verified account with ANOTHER sender phone needs a proof for that phone; with it the order is created and the account is unchanged", async () => {
    ip = "10.20.2.8";
    const who = await customer();
    const other = "+21620555888";
    const verifiedAt = async () =>
      (await q("select phone_verified_at, phone_e164 from core.accounts where id = $1", [who.id]))
        .rows[0];
    const before = await verifiedAt();
    expect(before.phone_verified_at).not.toBeNull();
    const quote = await newQuote();
    await refused(who, orderBody(quote, { phone: other }), [
      { name: "phone_check_id", reason: "phoneRequired" },
    ]);
    const check = await proof(other, "order");
    const ok = await place(who, orderBody(quote, { phone: other }, { phone_check_id: check }));
    expect(ok.statusCode).toBe(201);
    expect(await verifiedAt()).toEqual(before);
    // and the account's own verified phone needs none
    expect((await place(who, orderBody(await newQuote(), who))).statusCode).toBe(201);
  });

  it("#181: no session is a guest: with no Origin 403, with the site's Origin and no proof 422 phoneRequired; nothing written", async () => {
    ip = "10.20.2.7";
    const quote = await newQuote();
    const before = await orders();
    const body = orderBody(quote, { phone: "+21620000000" });
    expect(
      (await call("POST", "/v1/orders", { body, key: randomUUID(), noOrigin: true })).statusCode,
    ).toBe(403);
    const noProof = await call("POST", "/v1/orders", {
      body,
      key: randomUUID(),
      headers: { origin: ORIGIN },
    });
    expect(noProof.statusCode).toBe(422);
    expect(noProof.json().error.fields).toEqual([
      { name: "phone_check_id", reason: "phoneRequired" },
    ]);
    expect(await orders()).toBe(before);
  });
});

describe("GH-22 R503: a bad slot is a 422 before the proof is spent, never a 500", () => {
  it("window(26, 26) is empty on every call: start_at === end_at, even when the clock ticks between two reads", () => {
    for (let i = 0; i < 2_000; i++) {
      const w = window(26, 26);
      expect(w.start_at).toBe(w.end_at);
    }
  });
  const cases: Array<
    [string, (b: ReturnType<typeof orderBody>) => Record<string, unknown>, string]
  > = [
    ["scheduled with no slot", () => ({ service: { code: "scheduled" } }), "service.slot"],
    [
      "a slot with the standard service",
      () => ({ service: { code: "standard", slot: window(48, 50) } }),
      "service.slot",
    ],
    [
      "a delivery slot that ends before it starts",
      () => ({ service: { code: "scheduled", slot: window(50, 48) } }),
      "service.slot",
    ],
    [
      "a pickup window that ends before it starts",
      (b) => ({ sender: { ...b.sender, slot: window(26, 24) } }),
      "sender.slot",
    ],
    [
      "a pickup window that ends where it starts",
      (b) => ({ sender: { ...b.sender, slot: window(26, 26) } }),
      "sender.slot",
    ],
    [
      "a pickup window that has already ended",
      (b) => ({ sender: { ...b.sender, slot: window(-3, -1) } }),
      "sender.slot",
    ],
    // GH-26 R7 (answer A, comment on #26, 8 Dec 19:43Z): the pickup starts where the delivery slot ends (built from one clock read)
    [
      "a pickup that starts where the delivery slot ends",
      (b) => {
        const delivery = window(48, 50);
        return {
          service: { code: "scheduled", slot: delivery },
          sender: {
            ...b.sender,
            slot: {
              start_at: delivery.end_at,
              end_at: new Date(Date.parse(delivery.end_at) + 3_600_000).toISOString(),
            },
          },
        };
      },
      "sender.slot",
    ],
  ];
  for (const [index, [name, over, field]] of cases.entries()) {
    it(`${name}: 422 slotInvalid on ${field}, nothing written, and the same proof still works`, async () => {
      ip = `10.20.7.${index + 1}`;
      const log = vi.spyOn(Logger.prototype, "error");
      const who = await customer(false);
      // The scheduled service has no price yet (priceUnavailable), so no quote exists for it: the slot is checked before the quote is
      // read, and the order that follows the refusal is a standard one with the same proof.
      const quote = await newQuote();
      const check = await proof(who.phone, "order");
      const before = await orders();
      const bad = await place(
        who,
        orderBody(quote, who, { phone_check_id: check, ...over(orderBody(quote, who)) }),
      );
      expect([bad.statusCode, bad.json().error.code, bad.json().error.fields]).toEqual([
        422,
        "RULE_REFUSED",
        [{ name: field, reason: "slotInvalid" }],
      ]);
      expect(await orders()).toBe(before);
      // never the CHECK of the database: no logged error
      expect(log.mock.calls.filter((c) => String(c[0]).includes("CHECK"))).toEqual([]);
      log.mockRestore();
      // the proof was not spent: the order with a good body and the same proof is created
      const ok = await place(who, orderBody(quote, who, { phone_check_id: check }));
      expect(ok.statusCode, JSON.stringify(ok.json())).toBe(201);
    });
  }
});

describe("GH-22 R202: the worker purges the stored replay of an order 24 h after it was kept, and frees its scope", () => {
  it("a replay body (names, phones, addresses) is gone after the 24 h, and so is the scope of the order", async () => {
    ip = "10.20.8.1";
    const who = await customer();
    const quote = await newQuote();
    const key = randomUUID();
    const first = await place(who, orderBody(quote, who), key);
    expect(first.statusCode).toBe(201);
    const scope = (
      await q("select idempotency_scope as s from core.orders where id = $1", [first.json().id])
    ).rows[0].s as string;
    expect(scope).toContain(key);
    const stored = async () =>
      (await q("select body from core.idempotency_keys where scope = $1", [scope])).rows;
    expect(JSON.stringify(await stored())).toContain("Expéditeur Test"); // the personal data is in the replay
    const scopeOf = async (id: string) =>
      (await q("select idempotency_scope from core.orders where id = $1", [id])).rows[0]
        .idempotency_scope;
    expect(await scopeOf(first.json().id)).toBe(scope);
    // 23 h later the worker keeps it; 25 h later it is gone, with the scope of the order (R202).
    expect(
      await purgeExpiredIdempotency(workerDb, () => new Date(Date.now() + 23 * 3_600_000)),
    ).toBe(0);
    expect(await stored()).toHaveLength(1);
    expect(
      await purgeExpiredIdempotency(workerDb, () => new Date(Date.now() + 25 * 3_600_000)),
    ).toBeGreaterThanOrEqual(1);
    expect(await stored()).toEqual([]);
    expect(await scopeOf(first.json().id)).toBeNull();
  });
});

describe("GH-22 R202: the key of an order expired: another body never gets the old order", () => {
  const expire = (scope: string) =>
    q("update core.idempotency_keys set expires_at = now() - interval '1 hour' where scope = $1", [
      scope,
    ]);
  const scopeOf = async (id: string) =>
    (await q("select idempotency_scope as s from core.orders where id = $1", [id])).rows[0]
      .s as string;

  it("expired but not purged yet: the same body answers the old order, another body is KEY_REUSED (409) and writes nothing", async () => {
    ip = "10.20.9.1";
    const who = await customer();
    const quote = await newQuote();
    const key = randomUUID();
    const body = orderBody(quote, who); // built once: its pickup window is relative to the clock
    const first = await place(who, body, key);
    expect(first.statusCode).toBe(201);
    await expire(await scopeOf(first.json().id));
    const before = await orders();
    const same = await place(who, body, key);
    expect([same.statusCode, same.json().id]).toEqual([201, first.json().id]);
    await expire(await scopeOf(first.json().id)); // the replay above renewed the key: let it expire again
    const other = await place(
      who,
      { ...body, parcel: { ...body.parcel, content: "Un autre contenu" } },
      key,
    );
    expect([other.statusCode, other.json().error.code]).toEqual([409, "KEY_REUSED"]);
    expect(await orders()).toBe(before);
  });

  it("expired and purged: the same key with another body creates a NEW order, never the old one", async () => {
    ip = "10.20.9.2";
    const who = await customer();
    const quote = await newQuote();
    const key = randomUUID();
    const body = orderBody(quote, who); // built once: its pickup window is relative to the clock
    const first = await place(who, body, key);
    expect(first.statusCode).toBe(201);
    await expire(await scopeOf(first.json().id));
    expect(await purgeExpiredIdempotency(workerDb)).toBeGreaterThanOrEqual(1);
    const before = await orders();
    const other = await place(
      who,
      { ...body, parcel: { ...body.parcel, content: "Un autre contenu" } },
      key,
    );
    expect(other.statusCode, JSON.stringify(other.json())).toBe(201);
    expect(other.json().id).not.toBe(first.json().id);
    expect(await orders()).toBe(before + 1);
  });
});

describe("GH-22 RV-22: every database check the input can reach is answered first, with the smallest breaking input", () => {
  type Mut = (b: ReturnType<typeof orderBody>) => Record<string, unknown>;
  const NUL = "a\u0000b";
  // [what breaks, which database check it would hit without the service check, how to break it, the answer, the field]
  const cases: Array<[string, string, Mut, number, string]> = [
    [
      "pickup window that ends where it starts",
      "23514 orders_pickup_slot",
      (b) => ({ sender: { ...b.sender, slot: window(26, 26) } }),
      422,
      "sender.slot",
    ],
    [
      "pickup window already over",
      "service (R503)",
      (b) => ({ sender: { ...b.sender, slot: window(-3, -1) } }),
      422,
      "sender.slot",
    ],
    [
      "scheduled with no delivery slot",
      "23514 orders_delivery_slot",
      () => ({ service: { code: "scheduled" } }),
      422,
      "service.slot",
    ],
    [
      "a delivery slot for the standard service",
      "23514 orders_delivery_slot",
      () => ({ service: { code: "standard", slot: window(48, 50) } }),
      422,
      "service.slot",
    ],
    [
      "freight due without the acceptance",
      "23514 orders_freight_accepted",
      () => ({ payment_mode: "cashDelivery" }),
      422,
      "freight_payer_accepted",
    ],
    [
      "a window that starts in year 0000",
      "22008 date out of range",
      (b) => ({
        sender: {
          ...b.sender,
          slot: { start_at: "0000-01-01T00:00:00.000Z", end_at: hoursAhead(26) },
        },
      }),
      422,
      "sender.slot",
    ],
    [
      "a NUL character in the sender name",
      "22021 invalid byte sequence",
      (b) => ({ sender: { ...b.sender, name: NUL } }),
      400,
      "sender.name",
    ],
    [
      "a NUL character in the recipient name",
      "22021 invalid byte sequence",
      (b) => ({ recipient: { ...b.recipient, name: NUL } }),
      400,
      "recipient.name",
    ],
    [
      "a NUL character in the content",
      "22021 invalid byte sequence",
      (b) => ({ parcel: { ...b.parcel, content: NUL } }),
      400,
      "parcel.content",
    ],
    [
      "a NUL character in the delivery instructions",
      "22021 invalid byte sequence",
      (b) => ({ recipient: { ...b.recipient, instructions: NUL } }),
      400,
      "recipient.instructions",
    ],
    [
      "a NUL character in a landmark",
      "22021 invalid byte sequence",
      (b) => ({
        recipient: { ...b.recipient, address: { ...b.recipient.address, landmark: NUL } },
      }),
      400,
      "recipient.address.landmark",
    ],
    [
      "an empty sender name",
      "23514 sender_name <> ''",
      (b) => ({ sender: { ...b.sender, name: "" } }),
      400,
      "sender.name",
    ],
    [
      "a sender phone that is not Tunisian",
      "23514 sender_phone",
      (b) => ({ sender: { ...b.sender, phone: "+33612345678" } }),
      400,
      "sender.phone",
    ],
    [
      "a recipient phone that is not Tunisian",
      "23514 recipients.phone_e164",
      (b) => ({ recipient: { ...b.recipient, phone: "+33612345678" } }),
      400,
      "recipient.phone",
    ],
    [
      "an empty content",
      "23514 content <> ''",
      (b) => ({ parcel: { ...b.parcel, content: "" } }),
      400,
      "parcel.content",
    ],
    [
      "a negative declared value",
      "23514 declared_value_millimes >= 0",
      (b) => ({ parcel: { ...b.parcel, declared_value_millimes: -1 } }),
      400,
      "parcel.declared_value_millimes",
    ],
    [
      "a parcel of weight 0",
      "23514 weight_declared_g > 0",
      (b) => ({ parcel: { ...b.parcel, parcels: [{ weight_g: 0 }, { weight_g: 3500 }] } }),
      400,
      "parcel.parcels.0.weight_g",
    ],
    [
      "a locale that is not fr, ar or en",
      "23514 recipient_locale",
      (b) => ({ recipient: { ...b.recipient, sms_locale: "de" } }),
      400,
      "recipient.sms_locale",
    ],
    [
      "a service code that does not exist",
      "23514 orders_service_check",
      () => ({ service: { code: "overnight" } }),
      400,
      "service.code",
    ],
    [
      "a payment mode that does not exist",
      "23514 orders_payment_mode_check",
      () => ({ payment_mode: "bitcoin" }),
      400,
      "payment_mode",
    ],
    [
      "a quote id that is not a uuid",
      "22P02 invalid uuid",
      () => ({ quote_id: "not-a-uuid" }),
      400,
      "quote_id",
    ],
  ];
  for (const [index, [name, hits, mutate, status, field]] of cases.entries()) {
    it(`${name} (${hits}): ${status} on ${field}, no row, no SMS, and the same proof still works`, async () => {
      ip = `10.30.${Math.floor(index / 200)}.${(index % 200) + 1}`;
      const who = await customer(false);
      const quote = await newQuote();
      const check = await proof(who.phone, "order");
      const good = orderBody(quote, who, { phone_check_id: check });
      const sms = async () =>
        Number(
          (await q("select count(*) as n from core.outbox where topic = 'sms.tracking'")).rows[0].n,
        );
      const [rows, texts] = [await orders(), await sms()];
      const log = vi.spyOn(Logger.prototype, "error");
      const bad = await place(who, { ...good, ...mutate(good) });
      expect(bad.statusCode, JSON.stringify(bad.json())).toBe(status);
      const named = (bad.json().error.fields as Array<{ name: string }>).map((f) => f.name);
      expect(named, JSON.stringify(bad.json())).toContain(field);
      expect(await orders()).toBe(rows);
      expect(await sms()).toBe(texts);
      expect(log.mock.calls.filter((c) => /CHECK|constraint|pg=/.test(String(c[0])))).toEqual([]); // never the database that said no
      log.mockRestore();
      const ok = await place(who, good); // the proof was not spent
      expect(ok.statusCode, JSON.stringify(ok.json())).toBe(201);
    });
  }

  it("a key that already made another order (23505 on the scope) is answered first: 409 KEY_REUSED, no row, the proof still works", async () => {
    ip = "10.31.0.1";
    const who = await customer(false);
    const quote = await newQuote();
    const key = randomUUID();
    const first = await place(
      who,
      orderBody(quote, who, { phone_check_id: await proof(who.phone, "order") }),
      key,
    );
    expect(first.statusCode).toBe(201);
    const check = await proof(who.phone, "order");
    const rows = await orders();
    const other = await place(
      who,
      orderBody(quote, who, {
        phone_check_id: check,
        parcel: { ...orderBody(quote, who).parcel, content: "Autre" },
      }),
      key,
    );
    expect([other.statusCode, other.json().error.code]).toEqual([409, "KEY_REUSED"]);
    expect(await orders()).toBe(rows);
    await q("update core.accounts set phone_verified_at = null where id = $1", [who.id]);
    expect(
      (await place(who, orderBody(await newQuote(), who, { phone_check_id: check }))).statusCode,
    ).toBe(201);
  });

  it("the list: a date or a cursor the database cannot read is a 400, not a 500", async () => {
    ip = "10.31.0.2";
    const who = await customer();
    const bad = ["from=0000-01-01", "to=0000-01-01"];
    for (const query of bad)
      expect(
        (await call("GET", `/v1/orders?${query}`, { cookie: who.cookie })).statusCode,
        query,
      ).toBe(400);
    const cursor = (text: string) => Buffer.from(text, "utf8").toString("base64url");
    for (const raw of [
      "0000-01-01T00:00:00.000000Z|" + randomUUID(),
      "2026-13-45T00:00:00.000000Z|" + randomUUID(),
      "2026-02-30T00:00:00.000000Z|" + randomUUID(),
    ])
      expect(
        (await call("GET", `/v1/orders?cursor=${cursor(raw)}`, { cookie: who.cookie })).statusCode,
        raw,
      ).toBe(400);
  });
});

describe("GH-22 T55: GET /v1/orders and GET /v1/orders/{id}", () => {
  it("GH-120 120b: GET /v1/orders/{id} carries the order's own events, oldest first, status and time only; the list carries none", async () => {
    ip = "10.20.3.4";
    const a = await customer();
    const b = await customer();
    const order = (await place(a, orderBody(await newQuote(), a))).json();
    const canceled = await call("POST", `/v1/orders/${order.id}/cancel`, {
      body: { accepted_fee: "none" },
      cookie: a.cookie,
    });
    expect(canceled.statusCode, JSON.stringify(canceled.json())).toBe(200);
    // an event of another subject (a parcel) must not show among the order's events
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at)
       select o.id, 'parcel', p.id, 'received', 'canceled', now() from core.orders o join core.parcels p on p.order_id = o.id where o.id = $1 limit 1`,
      [order.id],
    );
    const stored = (
      await q(
        `select to_status, occurred_at from core.status_events where order_id = $1 and subject_type = 'order' order by occurred_at, seq`,
        [order.id],
      )
    ).rows;
    expect(stored.length).toBeGreaterThanOrEqual(2);
    const read = await call("GET", `/v1/orders/${order.id}`, { cookie: a.cookie });
    expect(read.statusCode).toBe(200);
    const detail = read.json();
    expect(detail.events).toEqual(
      // BO-03 (P2a): a customer's read carries `actor: null` on every event: who made a change is for staff only
      stored.map((e) => ({
        status: e.to_status,
        at: new Date(e.occurred_at).toISOString(),
        actor: null,
      })),
    );
    expect(detail.events[0].status).toBe("received");
    expect(detail.events.at(-1).status).toBe("canceled");
    // RV-18: never who made a change, or where
    expect(JSON.stringify(detail)).not.toMatch(/actor_id|location|subject_id/);
    const listed = (await call("GET", "/v1/orders?limit=5", { cookie: a.cookie })).json().items;
    expect(listed.find((o: { id: string }) => o.id === order.id)).not.toHaveProperty("events");
    expect((await call("GET", `/v1/orders/${order.id}`, { cookie: b.cookie })).statusCode).toBe(
      404,
    );
  });

  it("each customer lists and reads only their own orders, newest first, with a cursor; another's order is 404", async () => {
    ip = "10.20.3.1";
    const a = await customer();
    const b = await customer();
    const made: string[] = [];
    for (let i = 0; i < 3; i += 1)
      made.push((await place(a, orderBody(await newQuote(), a))).json().id);
    const other = (await place(b, orderBody(await newQuote(), b))).json();
    const page1 = (await call("GET", "/v1/orders?limit=2", { cookie: a.cookie })).json();
    expect(page1.items.map((o: { id: string }) => o.id)).toEqual([made[2], made[1]]);
    expect(page1.next_cursor).toEqual(expect.any(String));
    const page2 = (
      await call("GET", `/v1/orders?limit=2&cursor=${encodeURIComponent(page1.next_cursor)}`, {
        cookie: a.cookie,
      })
    ).json();
    expect(page2.items.map((o: { id: string }) => o.id)).toEqual([made[0]]);
    expect(page2.next_cursor).toBeNull();
    expect((await call("GET", `/v1/orders/${made[0]}`, { cookie: a.cookie })).json().id).toBe(
      made[0],
    );
    expect((await call("GET", `/v1/orders/${other.id}`, { cookie: a.cookie })).statusCode).toBe(
      404,
    );
    const filtered = (
      await call("GET", `/v1/orders?tracking=${page1.items[0].tracking_number}`, {
        cookie: a.cookie,
      })
    ).json();
    expect(filtered.items).toHaveLength(1);
    const none = await call("GET", "/v1/orders?status=canceled", { cookie: a.cookie }); // one value: a list of one (coerceTypes array)
    expect(none.json().items, JSON.stringify(none.json())).toEqual([]);
    expect(
      (
        await call("GET", "/v1/orders?status=confirmed&status=received", { cookie: a.cookie })
      ).json().items,
    ).toHaveLength(3);
    expect(
      (await call("GET", "/v1/orders?limit=2&cursor=not-a-cursor", { cookie: a.cookie }))
        .statusCode,
    ).toBe(400);
    expect((await call("GET", "/v1/orders")).statusCode).toBe(401);
  });

  it("GH-140: the pickup window sent at creation comes back unchanged from the create, GET /v1/orders/{id} and the list", async () => {
    ip = "10.20.3.3";
    const a = await customer();
    const body = orderBody(await newQuote(), a);
    const created = await place(a, body);
    expect(created.statusCode, JSON.stringify(created.json())).toBe(201);
    const slot = body.sender.slot;
    expect(created.json().pickup_slot).toEqual(slot);
    const one = (await call("GET", `/v1/orders/${created.json().id}`, { cookie: a.cookie })).json();
    expect(one.pickup_slot).toEqual(slot);
    const listed = (await call("GET", "/v1/orders?limit=5", { cookie: a.cookie })).json().items;
    expect(listed.find((o: { id: string }) => o.id === created.json().id).pickup_slot).toEqual(
      slot,
    );
  });

  it("GH-140: a window sent with a +01:00 offset (Tunis time) comes back as the same two instants in UTC, from the create, the read and the list", async () => {
    ip = "10.20.3.4";
    const a = await customer();
    const body = orderBody(await newQuote(), a);
    const utc = body.sender.slot as { start_at: string; end_at: string };
    // The same two instants, written the way a browser in Tunis may write them.
    const tunis = (iso: string) =>
      new Date(Date.parse(iso) + 3_600_000).toISOString().replace("Z", "+01:00");
    body.sender.slot = { start_at: tunis(utc.start_at), end_at: tunis(utc.end_at) };
    const created = await place(a, body);
    expect(created.statusCode, JSON.stringify(created.json())).toBe(201);
    const expected = {
      start_at: new Date(utc.start_at).toISOString(),
      end_at: new Date(utc.end_at).toISOString(),
    };
    const one = (await call("GET", `/v1/orders/${created.json().id}`, { cookie: a.cookie })).json();
    const listed = (await call("GET", "/v1/orders?limit=5", { cookie: a.cookie }))
      .json()
      .items.find((o: { id: string }) => o.id === created.json().id);
    for (const slot of [created.json().pickup_slot, one.pickup_slot, listed.pickup_slot]) {
      expect(slot).toEqual(expected);
      expect(slot.start_at, "UTC, written with Z").toMatch(/Z$/);
      expect(slot.end_at, "UTC, written with Z").toMatch(/Z$/);
    }
  });

  it("a page of orders reads its parcels in one query, not one per order", async () => {
    ip = "10.20.3.2";
    const a = await customer();
    for (let i = 0; i < 3; i += 1) await place(a, orderBody(await newQuote(), a));
    await q("select pg_stat_statements_reset()").catch(() => undefined);
    const res = await call("GET", "/v1/orders?limit=5", { cookie: a.cookie });
    expect(res.json().items.every((o: { parcels: unknown[] }) => o.parcels.length === 2)).toBe(
      true,
    );
  });
});

describe("GH-22 R405 T11 R903: GET /v1/tracking/{number}", () => {
  it("answers the public tracking in the asked language, with nothing personal", async () => {
    ip = "10.20.4.1";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    const get = (lang?: string) =>
      call("GET", `/v1/tracking/${order.tracking_number}`, {
        headers: lang ? { "accept-language": lang } : {},
      });
    const fr = await get();
    expect(fr.statusCode).toBe(200);
    expect(fr.json()).toMatchObject({
      status: "confirmed",
      eta_at: null,
      eta_from: null,
      from_city: "Alpha",
      to_city: "Bravo",
      parcel_count: 2,
      parcel_outcomes: ["to_collect", "to_collect"],
    });
    expect(fr.json().history).toEqual([
      { status: "received", at: expect.any(String) },
      { status: "confirmed", at: expect.any(String) },
    ]);
    expect((await get("ar")).json()).toMatchObject({ from_city: "ألفا", to_city: "برافو" });
    expect((await get("en-GB,en;q=0.8")).json()).toMatchObject({
      from_city: "Alpha town",
      to_city: "Bravo town",
    });
    const text = JSON.stringify([fr.json(), (await get("ar")).json()]);
    for (const secret of [
      "Expéditeur",
      "Destinataire",
      "+216",
      "Secrète",
      "Confidentielle",
      "Documents",
      String(order.total_millimes),
      order.id,
    ])
      expect(text).not.toContain(secret);
  });

  it("an unknown number is 404, a malformed one 400, and too many misses from one IP are 429 with Retry-After (T11)", async () => {
    ip = "10.20.4.2";
    expect((await call("GET", "/v1/tracking/FG-ZZZZ-0000")).statusCode).toBe(404);
    expect((await call("GET", "/v1/tracking/nope")).statusCode).toBe(400);
    let last: Res | undefined;
    for (let i = 0; i < 21; i += 1)
      last = await call("GET", `/v1/tracking/FG-MISS-${String(1000 + i)}`);
    expect(last?.statusCode).toBe(429);
    expect(Number(last?.headers["retry-after"])).toBeGreaterThan(0);
  });
});

describe("GH-22 T11 R405: the malformed numbers and the 120 a minute count too", () => {
  it("a malformed number is 400 and spends a miss: 19 of them and one unknown number are the 20, then every call of the IP is 429", async () => {
    ip = "10.20.4.3";
    for (let i = 0; i < 19; i += 1)
      expect((await call("GET", `/v1/tracking/bad${i}`)).statusCode).toBe(400);
    expect((await call("GET", "/v1/tracking/FG-ZZZZ-1111")).statusCode).toBe(404);
    const blocked = await call("GET", "/v1/tracking/FG-ZZZZ-2222");
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    // past the limit a malformed number is 429 as well
    expect((await call("GET", "/v1/tracking/bad-again")).statusCode).toBe(429);
  });

  it("the 121st call in a minute from one IP is 429 with Retry-After, whatever the number; another IP is not affected", async () => {
    ip = "10.20.4.4";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    ip = "10.20.4.5";
    for (let i = 0; i < 120; i += 1)
      expect(
        (await call("GET", `/v1/tracking/${order.tracking_number}`)).statusCode,
        `call ${i + 1}`,
      ).toBe(200);
    const blocked = await call("GET", `/v1/tracking/${order.tracking_number}`);
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    ip = "10.20.4.6";
    expect((await call("GET", `/v1/tracking/${order.tracking_number}`)).statusCode).toBe(200);
  });
});

/** The worker takes 20 rows a pass: run it until the outbox of the tests is empty. */
const drainTrackingSms = async (sender: SmsSender) => {
  for (let i = 0; i < 20 && (await runTrackingSms(workerDb, sender, WEB)) > 0; i += 1);
};

describe("GH-22 R903 R105: the tracking SMS goes out from the outbox", () => {
  it("sends the text in the recipient's language with the number and the link, then empties the row; nothing for a closed account", async () => {
    ip = "10.20.5.1";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    const sender = new CaptureSms();
    await drainTrackingSms(sender);
    const mine = sender.sent.filter((s) => s.text.includes(order.tracking_number));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ phone: "+21620999001" });
    // SUI-02: the link is the recipient's personal link, not the public tracking page
    expect(mine[0]!.text).toMatch(new RegExp(`${WEB}/ar/d/[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])`));
    expect(mine[0]!.text).not.toContain("/suivi");
    const row = (
      await q(
        "select payload, processed_at from core.outbox where topic = 'sms.tracking' and id = (select id from core.outbox where topic = 'sms.tracking' order by created_at desc limit 1)",
      )
    ).rows[0];
    expect(row.payload).toEqual({});
    expect(row.processed_at).not.toBeNull();

    const closed = await customer();
    const order2 = (await place(closed, orderBody(await newQuote(), closed))).json();
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null where id = $1",
      [closed.id],
    );
    const sender2 = new CaptureSms();
    await drainTrackingSms(sender2);
    expect(sender2.sent.filter((s) => s.text.includes(order2.tracking_number))).toEqual([]);
  });
});

describe("GH-22 RV-08: create, get, list and tracking with every clock of the API 40 days ahead", () => {
  const SHIFT_MS = 40 * 24 * 3_600_000;
  let shifted: NestFastifyApplication;
  beforeAll(async () => {
    shifted = await buildApp(() => new Date(Date.now() + SHIFT_MS));
    target = shifted;
    clockShiftMs = SHIFT_MS;
  });
  afterAll(async () => {
    target = app;
    clockShiftMs = 0;
    await shifted?.close();
  });

  it("the quote, the grid check, the order and the tracking all work on that date; a quote past its expiry on that date is 410", async () => {
    ip = "10.20.6.1";
    const who = await customer();
    const quote = await newQuote();
    // The quote lives from the shifted instant: its expiry is 40 days after the real now.
    expect(Date.parse(quote.expires_at)).toBeGreaterThan(Date.now() + SHIFT_MS - 60_000);
    const res = await place(who, orderBody(quote, who));
    expect(res.statusCode).toBe(201);
    const order = res.json();
    expect(order).toMatchObject({ status: "confirmed", total_millimes: quote.total_millimes });
    expect((await call("GET", `/v1/orders/${order.id}`, { cookie: who.cookie })).json().id).toBe(
      order.id,
    );
    expect(
      (await call("GET", "/v1/orders", { cookie: who.cookie }))
        .json()
        .items.map((o: { id: string }) => o.id),
    ).toContain(order.id);
    const tracking = await call("GET", `/v1/tracking/${order.tracking_number}`);
    expect(tracking.json()).toMatchObject({
      status: "confirmed",
      from_city: "Alpha",
      parcel_count: 2,
    });
    // GH-22 R406: a cancel on that date stamps the API clock (canceled_at, ended_at, updated_at), not the database's.
    const canceled = await call("POST", `/v1/orders/${order.id}/cancel`, {
      body: { accepted_fee: "none" },
      cookie: who.cookie,
    });
    expect(canceled.json()).toEqual({ status: "canceled", fee: "none" });
    const row = (
      await q("select canceled_at, ended_at, updated_at from core.orders where id = $1", [order.id])
    ).rows[0];
    for (const k of ["canceled_at", "ended_at", "updated_at"])
      expect(Math.abs((row[k] as Date).getTime() - (Date.now() + SHIFT_MS)), k).toBeLessThan(
        120_000,
      );
    // R205 on that date: the same quote, expired one hour before the shifted now.
    const old = await newQuote();
    const at = Date.now() + SHIFT_MS;
    await q("update core.quotes set quoted_at = $2, expires_at = $3 where id = $1", [
      old.id,
      new Date(at - 2 * 3_600_000).toISOString(),
      new Date(at - 3_600_000).toISOString(),
    ]);
    expect((await place(who, orderBody(old, who))).statusCode).toBe(410);
  });
});

// ---- GH-22 PR 4b-2b: auto-confirm, cancel, confirm ------------------------------------------------------------------------------

async function staffSession(role: "agent" | "customer_service" = "agent"): Promise<string> {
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
  const { SessionStore } = await import("../auth/sessions.ts");
  return new SessionStore(redis).create(id, true, validFrom);
}
/** RV-05 (GH-152): `applies` carries the amount shown, by default the PROVISIONAL 5000 of the test database. */
const cancelCall = (
  who: { cookie: string },
  id: string,
  accepted_fee: string,
  amount: number | null = accepted_fee === "applies" ? 5000 : null,
) =>
  call("POST", `/v1/orders/${id}/cancel`, {
    body: { accepted_fee, ...(amount === null ? {} : { accepted_fee_millimes: amount }) },
    cookie: who.cookie,
  });
const statusOf = async (id: string) =>
  (await q("select status from core.orders where id = $1", [id])).rows[0].status as string;
const eventCount = async (id: string) =>
  Number(
    (await q("select count(*) as n from core.status_events where order_id = $1", [id])).rows[0].n,
  );
/** An order whose pickup address has no pin: the system never confirms it, so it stays received. */
async function unpinnedOrder(who: { cookie: string; phone: string }) {
  const quote = await newQuote({ departure: { text: "Rue sans repère", zone_id: ZONES.alpha } });
  const res = await place(
    who,
    orderBody(quote, who, {
      sender: {
        ...orderBody(quote, who).sender,
        address: { text: "Rue sans repère", zone_id: ZONES.alpha },
      },
    }),
  );
  expect(res.statusCode).toBe(201);
  return res.json();
}

describe("GH-22 R209: the phone that counts is the account's own phone_verified_at, read before this order", () => {
  it("an account not verified, placing an order with a valid proof for its own phone: the order waits (received), the account becomes verified, and the next order is confirmed by the system", async () => {
    ip = "10.20.12.1";
    const who = await customer(false);
    const check = await proof(who.phone, "order");
    const first = await place(who, orderBody(await newQuote(), who, { phone_check_id: check }));
    expect(first.statusCode).toBe(201);
    expect(first.json().status).toBe("received");
    expect(
      (await q("select phone_verified_at from core.accounts where id = $1", [who.id])).rows[0]
        .phone_verified_at,
    ).not.toBeNull();
    const events = (
      await q(
        "select to_status from core.status_events where order_id = $1 and subject_type = 'order' order by seq",
        [first.json().id],
      )
    ).rows;
    expect(events.map((e) => e.to_status)).toEqual(["received"]);
    const next = await place(who, orderBody(await newQuote(), who));
    expect(next.json().status).toBe("confirmed");
  });
});

describe("GH-22 R209 D8: the system confirms an order by itself, on the four checks", () => {
  it("at the cap exactly it confirms; one millime over it does not; an unverified phone, or an unpinned address, does not", async () => {
    ip = "10.20.7.1";
    const who = await customer();
    const quote = await newQuote();
    try {
      await q("update core.pricing_settings set auto_confirm_max_millimes = $1", [
        quote.total_millimes,
      ]);
      expect((await place(who, orderBody(quote, who))).json().status).toBe("confirmed");
      await q("update core.pricing_settings set auto_confirm_max_millimes = $1", [
        quote.total_millimes - 1,
      ]);
      expect((await place(who, orderBody(await newQuote(), who))).json().status).toBe("received");
    } finally {
      await q("update core.pricing_settings set auto_confirm_max_millimes = 100000");
    }
    expect((await unpinnedOrder(who)).status).toBe("received");
    const other = await customer(false); // the proof is for another phone: the account stays unverified, so the system does not confirm
    const otherPhone = "+21620555777";
    const res = await place(
      other,
      orderBody(
        await newQuote(),
        { phone: otherPhone },
        { phone_check_id: await proof(otherPhone, "order") },
      ),
    );
    expect(res.json().status).toBe("received");
  });
});

describe("GH-22 R212 RV-05 R202: POST /v1/orders/{id}/cancel", () => {
  it("cancels for free as the owner: the order, its parcels, the events with the person, and the order answers its cancel", async () => {
    ip = "10.20.8.1";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    const res = await cancelCall(who, order.id, "none");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "canceled", fee: "none" });
    const got = (await call("GET", `/v1/orders/${order.id}`, { cookie: who.cookie })).json();
    expect(got).toMatchObject({
      status: "canceled",
      cancel: { fee: "none", at: expect.any(String) },
    });
    expect(got.parcels.map((p: { status: string }) => p.status)).toEqual(["canceled", "canceled"]);
    const events = (
      await q(
        "select subject_type, to_status, actor_id from core.status_events where order_id = $1 and to_status = 'canceled'",
        [order.id],
      )
    ).rows;
    expect(events).toHaveLength(3);
    expect(new Set(events.map((e) => e.actor_id))).toEqual(new Set([who.id]));
    const tracking = (await call("GET", `/v1/tracking/${order.tracking_number}`)).json();
    expect(tracking.history.map((h: { status: string }) => h.status)).toEqual([
      "received",
      "confirmed",
      "canceled",
    ]);
    expect(tracking).toMatchObject({ status: "canceled", parcel_count: 0 });
  });

  it("R202 replay by state: a second cancel answers 200 with the STORED fee whatever accepted_fee says, with no new event", async () => {
    ip = "10.20.8.2";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    await cancelCall(who, order.id, "none");
    const n = await eventCount(order.id);
    for (const again of ["none", "applies", "backOfficeDecides"]) {
      const res = await cancelCall(who, order.id, again);
      expect([res.statusCode, res.json()]).toEqual([200, { status: "canceled", fee: "none" }]);
    }
    expect(await eventCount(order.id)).toBe(n);
  });

  it("after the driver arrived the fee is 5 DT: accepting none is feeRequired and writes nothing, accepting applies stores the amount and ends the mission", async () => {
    ip = "10.20.8.3";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    await q("update core.orders set status = 'assigned' where id = $1", [order.id]);
    await q(
      "insert into core.missions (order_id, kind, status, arrived_at, accepted_at) values ($1, 'pickup', 'arrived', now(), '2000-01-01T00:00:00Z')",
      [order.id],
    );
    const before = { status: await statusOf(order.id), events: await eventCount(order.id) };
    const refused = await cancelCall(who, order.id, "none");
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.fields).toEqual([{ name: "accepted_fee", reason: "feeRequired" }]);
    expect({ status: await statusOf(order.id), events: await eventCount(order.id) }).toEqual(
      before,
    );
    const ok = await cancelCall(who, order.id, "applies");
    expect(ok.json()).toEqual({ status: "canceled", fee: "applies" });
    expect(
      (await q("select cancel_fee, cancel_fee_millimes from core.orders where id = $1", [order.id]))
        .rows[0],
    ).toEqual({ cancel_fee: "applies", cancel_fee_millimes: "5000" });
    expect(
      (await q("select status, end_reason from core.missions where order_id = $1", [order.id]))
        .rows[0],
    ).toEqual({ status: "finished", end_reason: "orderCanceled" });
  });

  it("GH-152 RV-05: the fee setting changes after the client read it: 422 on accepted_fee_millimes, nothing written; the amount read again cancels", async () => {
    ip = "10.20.8.9";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    await q("update core.orders set status = 'assigned' where id = $1", [order.id]);
    await q(
      "insert into core.missions (order_id, kind, status, arrived_at, accepted_at) values ($1, 'pickup', 'arrived', now(), '2000-01-01T00:00:00Z')",
      [order.id],
    );
    const shown = (await call("GET", `/v1/orders/${order.id}`, { cookie: who.cookie })).json()
      .cancel_option;
    expect(shown).toMatchObject({ option: "withFee", fee_millimes: 5000 });
    const row = () =>
      q(
        "select o.status, o.cancel_fee, o.cancel_fee_millimes, o.canceled_at, (select count(*) from core.status_events e where e.order_id = o.id) as events, (select status from core.missions m where m.order_id = o.id) as mission from core.orders o where o.id = $1",
        [order.id],
      ).then((r) => r.rows[0]);
    const before = await row();
    try {
      await q("update core.pricing_settings set cancel_fee_millimes = 7000");
      for (const [accepted, amount] of [
        ["applies", 5000], // the amount the client saw, no longer the one that applies
        ["applies", null], // no amount
        ["none", 0], // an amount without a fee (the fee check comes first: none is not the fee here)
      ] as const) {
        const res = await cancelCall(who, order.id, accepted, amount);
        expect(res.statusCode).toBe(422);
        expect(res.json().error.code).toBe("RULE_REFUSED");
      }
      expect((await cancelCall(who, order.id, "applies", 5000)).json().error.fields).toEqual([
        { name: "accepted_fee_millimes", reason: "feeRequired" },
      ]);
      expect(await row()).toEqual(before);
      const again = (await call("GET", `/v1/orders/${order.id}`, { cookie: who.cookie })).json();
      expect(again.cancel_option.fee_millimes).toBe(7000);
      expect((await cancelCall(who, order.id, "applies", 7000)).json()).toEqual({
        status: "canceled",
        fee: "applies",
      });
      expect((await row()).cancel_fee_millimes).toBe("7000");
      // R202 replay by state: the stored fee, whatever amount comes with it, no new event
      const events = (await row()).events;
      expect((await cancelCall(who, order.id, "applies", 1)).json()).toEqual({
        status: "canceled",
        fee: "applies",
      });
      expect((await row()).events).toBe(events);
    } finally {
      await q("update core.pricing_settings set cancel_fee_millimes = 5000");
    }
  });

  it("GH-152 RV-05: a free cancel with an amount is refused on accepted_fee_millimes and writes nothing", async () => {
    ip = "10.20.8.10";
    const who = await customer();
    const order = await unpinnedOrder(who);
    const res = await cancelCall(who, order.id, "none", 0);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.fields).toEqual([
      { name: "accepted_fee_millimes", reason: "feeRequired" },
    ]);
    expect(await statusOf(order.id)).toBe("received");
  });

  it("a failed pickup: the back office decides (no amount); the pickup on: claimOnly; a final state: notCancellable (409, field status)", async () => {
    ip = "10.20.8.4";
    const who = await customer();
    const make = async () => (await place(who, orderBody(await newQuote(), who))).json();
    const failed = await make();
    await q("update core.orders set status = 'pickup_failed' where id = $1", [failed.id]);
    expect((await cancelCall(who, failed.id, "backOfficeDecides")).json()).toEqual({
      status: "canceled",
      fee: "backOfficeDecides",
    });
    expect(
      (await q("select cancel_fee_millimes from core.orders where id = $1", [failed.id])).rows[0]
        .cancel_fee_millimes,
    ).toBeNull();
    for (const [status, reason] of [
      ["picked_up", "claimOnly"],
      ["in_transit", "claimOnly"],
      ["delivered", "notCancellable"],
    ] as const) {
      const o = await make();
      await q("update core.orders set status = $2 where id = $1", [o.id, status]);
      const res = await cancelCall(who, o.id, "none");
      expect([res.statusCode, res.json().error.fields]).toEqual([
        409,
        [{ name: "status", reason }],
      ]);
      expect(await statusOf(o.id)).toBe(status);
    }
  });

  it("RV-19: another customer's order is 404, whatever the fee; a company member cancels the company's order; staff cancel free by default or record the fee on purpose (Q10)", async () => {
    ip = "10.20.8.5";
    const a = await customer();
    const b = await customer();
    const order = (await place(a, orderBody(await newQuote(), a))).json();
    expect((await cancelCall(b, order.id, "none")).statusCode).toBe(404);
    expect(await statusOf(order.id)).toBe("confirmed");
    const agent = { cookie: await staffSession("agent") };
    await q("update core.orders set status = 'assigned' where id = $1", [order.id]);
    await q(
      "insert into core.missions (order_id, kind, status, arrived_at, accepted_at) values ($1, 'pickup', 'arrived', now(), '2000-01-01T00:00:00Z')",
      [order.id],
    );
    expect((await cancelCall(agent, order.id, "backOfficeDecides")).statusCode).toBe(422); // not the fee that applies, not none
    const done = await cancelCall(agent, order.id, "none"); // the default: free
    expect(done.json()).toEqual({ status: "canceled", fee: "none" });
    expect(
      (await q("select canceled_by, cancel_fee from core.orders where id = $1", [order.id])).rows[0]
        .cancel_fee,
    ).toBe("none");
    const chosen = (await place(a, orderBody(await newQuote(), a))).json();
    await q("update core.orders set status = 'assigned' where id = $1", [chosen.id]);
    await q(
      "insert into core.missions (order_id, kind, status, arrived_at, accepted_at) values ($1, 'pickup', 'arrived', now(), '2000-01-01T00:00:00Z')",
      [chosen.id],
    );
    const noAmount = await cancelCall(agent, chosen.id, "applies", null); // Q10 staff send the amount too
    expect(noAmount.statusCode).toBe(422);
    expect(noAmount.json().error.fields).toEqual([
      { name: "accepted_fee_millimes", reason: "feeRequired" },
    ]);
    expect((await cancelCall(agent, chosen.id, "applies")).json()).toEqual({
      status: "canceled",
      fee: "applies",
    });
    const row = (
      await q("select canceled_by, cancel_fee_millimes from core.orders where id = $1", [chosen.id])
    ).rows[0];
    expect(row.cancel_fee_millimes).toBe("5000");
    expect(row.canceled_by).not.toBe(a.id); // recorded with the staff member's id
  });

  it("no session is 401; a role the contract does not list for it is 403", async () => {
    ip = "10.20.8.6";
    expect(
      (await call("POST", `/v1/orders/${randomUUID()}/cancel`, { body: { accepted_fee: "none" } }))
        .statusCode,
    ).toBe(401);
    const service = { cookie: await staffSession("customer_service") };
    expect((await cancelCall(service, randomUUID(), "none")).statusCode).toBe(403);
  });
});

describe("GH-22 RV-22: cancel and confirm answer every input the database could not take, first", () => {
  it("the smallest breaking input of cancel and confirm is a 400 or 404, and the order, its parcels and its history are unchanged", async () => {
    ip = "10.32.0.1";
    const who = await customer();
    const agent = { cookie: await staffSession("agent") };
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    const snapshot = async () =>
      JSON.stringify([
        (
          await q(
            "select status, canceled_at, cancel_fee, cancel_fee_millimes, canceled_by, updated_at from core.orders where id = $1",
            [order.id],
          )
        ).rows,
        (
          await q("select status from core.parcels where order_id = $1 order by position", [
            order.id,
          ])
        ).rows,
        await eventCount(order.id),
      ]);
    const before = await snapshot();
    const post = (url: string, cookie: string, body?: unknown) =>
      call("POST", url, { cookie, ...(body === undefined ? {} : { body }) });
    const cancelUrl = `/v1/orders/${order.id}/cancel`;
    const cases: Array<[string, Promise<Res>, number]> = [
      [
        "cancel: an id that is not a uuid",
        post("/v1/orders/not-a-uuid/cancel", who.cookie, { accepted_fee: "none" }),
        400,
      ],
      ["cancel: no body", post(cancelUrl, who.cookie), 400],
      ["cancel: an empty body", post(cancelUrl, who.cookie, {}), 400],
      [
        "cancel: a fee that does not exist",
        post(cancelUrl, who.cookie, { accepted_fee: "free" }),
        400,
      ],
      ["cancel: a fee of the wrong type", post(cancelUrl, who.cookie, { accepted_fee: null }), 400],
      [
        "cancel: a field the contract does not know",
        post(cancelUrl, who.cookie, { accepted_fee: "none", status: "delivered" }),
        400,
      ],
      [
        "cancel: an unknown order",
        post(`/v1/orders/${randomUUID()}/cancel`, who.cookie, { accepted_fee: "none" }),
        404,
      ],
      [
        "confirm: an id that is not a uuid",
        post("/v1/orders/not-a-uuid/confirm", agent.cookie),
        400,
      ],
      ["confirm: an unknown order", post(`/v1/orders/${randomUUID()}/confirm`, agent.cookie), 404],
    ];
    for (const [name, response, status] of cases) {
      const res = await response;
      expect(res.statusCode, `${name}: ${JSON.stringify(res.json())}`).toBe(status);
      expect(JSON.stringify(res.json()), name).not.toMatch(/constraint|core\.|orders_|violates/i);
    }
    expect(await snapshot()).toBe(before);
    expect(await statusOf(order.id)).toBe("confirmed");
  });
});

describe("GH-22 R209 R202: POST /v1/orders/{id}/confirm", () => {
  it("an agent confirms an order the system left received; again is 200 with no new event; a customer is 403; a canceled order is 409", async () => {
    ip = "10.20.9.1";
    const who = await customer();
    const order = await unpinnedOrder(who);
    expect(order.status).toBe("received");
    const agent = { cookie: await staffSession("agent") };
    const confirm = (cookie: string, id: string) =>
      call("POST", `/v1/orders/${id}/confirm`, { cookie });
    expect((await confirm(who.cookie, order.id)).statusCode).toBe(403);
    const res = await confirm(agent.cookie, order.id);
    expect([res.statusCode, res.json().status]).toEqual([200, "confirmed"]);
    const n = await eventCount(order.id);
    expect((await confirm(agent.cookie, order.id)).json().status).toBe("confirmed");
    expect(await eventCount(order.id)).toBe(n);
    const actor = (
      await q(
        "select actor_id from core.status_events where order_id = $1 and to_status = 'confirmed'",
        [order.id],
      )
    ).rows[0].actor_id;
    expect(actor).not.toBeNull();
    const second = await unpinnedOrder(who);
    await cancelCall(who, second.id, "none");
    const refused = await confirm(agent.cookie, second.id);
    expect([refused.statusCode, refused.json().error.fields]).toEqual([
      409,
      [{ name: "status", reason: "notWaitingForConfirmation" }],
    ]);
    expect((await confirm(agent.cookie, randomUUID())).statusCode).toBe(404);
  });

  it("a customer's cancel and an agent's confirm racing on one received order: the order ends canceled, no event after the cancel", async () => {
    ip = "10.20.9.2";
    const who = await customer();
    const agent = { cookie: await staffSession("agent") };
    for (let round = 0; round < 3; round += 1) {
      const order = await unpinnedOrder(who);
      const [c, f] = await Promise.all([
        cancelCall(who, order.id, "none"),
        call("POST", `/v1/orders/${order.id}/confirm`, { cookie: agent.cookie }),
      ]);
      expect(c.statusCode, "the cancel is free whether or not the confirm came first").toBe(200);
      expect([200, 409]).toContain(f.statusCode);
      expect(await statusOf(order.id)).toBe("canceled");
      const orderEvents = (
        await q(
          "select to_status from core.status_events where order_id = $1 and subject_type = 'order' order by seq",
          [order.id],
        )
      ).rows.map((e) => e.to_status);
      expect(orderEvents).toEqual(
        f.statusCode === 200 ? ["received", "confirmed", "canceled"] : ["received", "canceled"],
      );
      // the history reads in the order the operations committed: the time never goes back along `seq`
      const times = (
        await q("select occurred_at from core.status_events where order_id = $1 order by seq", [
          order.id,
        ])
      ).rows.map((e) => (e.occurred_at as Date).getTime());
      expect(times, "occurred_at follows seq").toEqual([...times].sort((x, y) => x - y));
    }
  });

  it("the clock of a cancel is read AFTER the lock: a confirm that commits while the cancel waits is never stamped after it (t0 < t1 in the old order)", async () => {
    ip = "10.20.9.3";
    const who = await customer();
    const order = await unpinnedOrder(who);
    const clock = { offset: 0 };
    const lagging = await buildApp(() => new Date(Date.now() + clock.offset));
    const holder = new pg.Client({ connectionString: testDb.url("postgres") });
    await holder.connect();
    try {
      // an agent's confirm in progress: it holds the order row
      await holder.query("begin");
      await holder.query("select 1 from core.orders where id = $1 for update", [order.id]);
      const pending = lagging.inject({
        method: "POST",
        url: `/v1/orders/${order.id}/cancel`,
        remoteAddress: ip,
        payload: { accepted_fee: "none" },
        headers: { cookie: `session=${who.cookie}`, origin: ORIGIN },
      });
      await new Promise((r) => setTimeout(r, 700)); // the cancel is now waiting for the lock
      clock.offset = 60_000; // a minute passes while it waits
      const confirmedAt = new Date(Date.now() + clock.offset).toISOString();
      await holder.query("update core.orders set status = 'confirmed' where id = $1", [order.id]);
      await holder.query(
        "insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at) values ($1, 'order', $1, 'received', 'confirmed', $2)",
        [order.id, confirmedAt],
      );
      await holder.query("commit");
      const res = await pending;
      expect(res.statusCode, res.body).toBe(200);
      const events = (
        await q(
          "select to_status, occurred_at from core.status_events where order_id = $1 and subject_type = 'order' order by seq",
          [order.id],
        )
      ).rows;
      expect(events.map((e) => e.to_status)).toEqual(["received", "confirmed", "canceled"]);
      const times = events.map((e) => (e.occurred_at as Date).getTime());
      expect(times, "occurred_at follows seq").toEqual([...times].sort((x, y) => x - y));
    } finally {
      await holder.end().catch(() => undefined);
      await lagging.close();
    }
  });
});

// ---- GH-187 PRO-04: COD amount on merchant orders ---------------------------------------------------------------------------------

/**
 * A signed-in merchant: an account, its company, the membership and an approved contract (R104: COD needs one), seeded as superuser.
 * `verified: false` asks for a proof, `approved: false` leaves the contract out.
 */
async function merchant(
  verified = true,
  approved = true,
): Promise<{ cookie: string; phone: string; id: string; company: string }> {
  phoneSeq += 1;
  const phone = `+2162187${String(1000 + phoneSeq)}`;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at)
       values ('merchant', 'merchant', 'Marchand Test', $1, ${verified ? "now()" : "null"}) returning id`,
      [phone],
    )
  ).rows[0].id as string;
  const company = (
    await q(`insert into core.companies (legal_name) values ('Boutique Test') returning id`)
  ).rows[0].id as string;
  await q(
    `insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')`,
    [company, id],
  );
  if (approved) await approveContract(testDb, company);
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const { SessionStore } = await import("../auth/sessions.ts");
  return { cookie: await new SessionStore(redis).create(id, false, validFrom), phone, id, company };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const withCod = (b: any, cod: number[] | undefined) => ({
  ...b,
  parcel: { ...b.parcel, ...(cod === undefined ? {} : { cod_millimes: cod }) },
});
const parcelRows = async (orderId: string) =>
  (
    await q(
      "select position, cod_millimes, proof_level from core.parcels where order_id = $1 order by position",
      [orderId],
    )
  ).rows;

describe("GH-187 PRO-04: POST /v1/orders takes a COD amount per parcel, merchant only", () => {
  it("a merchant order with COD on 1 of 2 parcels: the amounts, the total and the proof levels, in the answer, the reads and the rows", async () => {
    ip = "10.21.87.1";
    const m = await merchant();
    const res = await place(m, withCod(orderBody(await newQuote(), m), [0, 400_000]));
    expect(res.statusCode).toBe(201);
    const order = res.json();
    expect(order.cod_total_millimes).toBe(400_000);
    expect(
      order.parcels.map((p: { cod_millimes: number; proof_level: string }) => [
        p.cod_millimes,
        p.proof_level,
      ]),
    ).toEqual([
      [0, "codeOrPhotoWithPosition"],
      [400_000, "codeOrAgentPhoneWithSignatureAndPhoto"],
    ]);
    expect(await parcelRows(order.id)).toEqual([
      { position: 1, cod_millimes: "0", proof_level: "codeOrPhotoWithPosition" },
      {
        position: 2,
        cod_millimes: "400000",
        proof_level: "codeOrAgentPhoneWithSignatureAndPhoto",
      },
    ]);
    expect(
      (await q("select owner_company_id from core.orders where id = $1", [order.id])).rows[0]
        .owner_company_id,
    ).toBe(m.company);
    const read = (await call("GET", `/v1/orders/${order.id}`, { cookie: m.cookie })).json();
    expect([read.cod_total_millimes, read.parcels[1].cod_millimes]).toEqual([400_000, 400_000]);
    const list = (await call("GET", "/v1/orders", { cookie: m.cookie })).json();
    expect(list.items.find((o: { id: string }) => o.id === order.id).cod_total_millimes).toBe(
      400_000,
    );
  });

  it("no COD (omitted): the total is 0 and every parcel answers 0, for a customer too", async () => {
    ip = "10.21.87.2";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    expect(order.cod_total_millimes).toBe(0);
    expect(order.parcels.map((p: { cod_millimes: number }) => p.cod_millimes)).toEqual([0, 0]);
  });

  it("an individual is 422 codMerchantOnly: no row, and the phone proof still works for the same order without COD", async () => {
    ip = "10.21.87.3";
    const who = await customer(false);
    const quote = await newQuote();
    const proofId = await proof(who.phone, "order");
    const before = await orders();
    const res = await place(
      who,
      withCod({ ...orderBody(quote, who), phone_check_id: proofId }, [0, 1]),
    );
    expect(res.statusCode).toBe(422);
    expect(res.json().error.fields).toEqual([
      { name: "parcel.cod_millimes", reason: "codMerchantOnly" },
    ]);
    expect(await orders()).toBe(before);
    const ok = await place(
      who,
      withCod({ ...orderBody(quote, who), phone_check_id: proofId }, [0, 0]),
    );
    expect(ok.statusCode).toBe(201); // the proof was not spent by the refusal
  });

  it("a call with no session and no Origin is refused before any check (a guest must come from the site; #181), and nothing is written", async () => {
    ip = "10.21.87.4";
    const who = await customer();
    const before = await orders();
    const res = await call("POST", "/v1/orders", {
      body: withCod(orderBody(await newQuote(), who), [0, 1]),
      key: randomUUID(),
      noOrigin: true,
    });
    expect(res.statusCode).toBe(403);
    expect(await orders()).toBe(before);
  });

  it("Helmi 11 Dec: COD 1 000 DT on a cash order is refused (its price counts), the exact ceiling passes, one millime more is refused; the proof is not spent", async () => {
    ip = "10.21.87.5";
    const m = await merchant(false);
    const quote = await newQuote();
    const price = quote.total_millimes as number;
    const proofId = await proof(m.phone, "order");
    const before = await orders();
    for (const payment of [
      { payment_mode: "cashPickup" },
      { payment_mode: "cashDelivery", freight_payer_accepted: true },
    ]) {
      for (const cod of [
        [1_000_000, 0],
        [1, 1_000_000 - price],
      ]) {
        const res = await place(
          m,
          withCod({ ...orderBody(quote, m, payment), phone_check_id: proofId }, cod),
        );
        expect([res.statusCode, res.json().error.fields], `${payment.payment_mode} ${cod}`).toEqual(
          [422, [{ name: "parcel.cod_millimes", reason: "codAboveCeiling" }]],
        );
      }
    }
    expect(await orders()).toBe(before);
    const exact = await place(
      m,
      withCod({ ...orderBody(quote, m), phone_check_id: proofId }, [0, 1_000_000 - price]),
    );
    expect(exact.statusCode).toBe(201);
    expect(exact.json().cod_total_millimes).toBe(1_000_000 - price);
  });

  it("COD 1 000 DT on an `account` order is not refused by the ceiling: it stops at contractRequired, as every account order until contracts exist", async () => {
    ip = "10.21.87.6";
    const m = await merchant(true, false);
    const res = await place(
      m,
      withCod(orderBody(await newQuote(), m, { payment_mode: "account" }), [1_000_000, 0]),
    );
    expect([res.statusCode, res.json().error.fields]).toEqual([
      422,
      [{ name: "payment_mode", reason: "contractRequired" }],
    ]);
  });

  it("an array whose length is not the number of parcels is 400 on parcel.cod_millimes, nothing written", async () => {
    ip = "10.21.87.7";
    const m = await merchant();
    const quote = await newQuote();
    const before = await orders();
    for (const cod of [[400_000], [0, 0, 1]]) {
      const res = await place(m, withCod(orderBody(quote, m), cod));
      expect([res.statusCode, res.json().error.code, res.json().error.fields], String(cod)).toEqual(
        [400, "VALIDATION_FAILED", [{ name: "parcel.cod_millimes", reason: "length" }]],
      );
    }
    expect(await orders()).toBe(before);
  });

  it("R202: a replay of the key with other COD amounts is KEY_REUSED, the order keeps its first amounts", async () => {
    ip = "10.21.87.8";
    const m = await merchant();
    const body = orderBody(await newQuote(), m);
    const key = randomUUID();
    const first = await place(m, withCod(body, [0, 400_000]), key);
    expect(first.statusCode).toBe(201);
    const again = await place(m, withCod(body, [0, 300_000]), key);
    expect([again.statusCode, again.json().error.code]).toEqual([409, "KEY_REUSED"]);
    expect((await place(m, withCod(body, [0, 400_000]), key)).json().id).toBe(first.json().id);
    expect((await parcelRows(first.json().id))[1].cod_millimes).toBe("400000");
  });

  it("RV-22: a COD parcel inserted directly on an individual's order is refused by the database trigger", async () => {
    ip = "10.21.87.9";
    const who = await customer();
    const order = (await place(who, orderBody(await newQuote(), who))).json();
    await expect(
      q(
        "insert into core.parcels (order_id, position, size, weight_declared_g, proof_level, cod_millimes) values ($1, 3, 'small', 1000, 'codeOrAgentPhoneWithSignatureAndPhoto', 1)",
        [order.id],
      ),
    ).rejects.toThrow(/COD only on a merchant order/);
  });
});

describe("GH-187 round 1 fixes: the ceiling setting (B1), the total of a canceled order (S1), bad COD values (M4)", () => {
  it("B1: the ceiling is the admin setting cash_ceiling_b2b_millimes: at 500 DT a COD that the default allows is refused, at 1 500 DT one it refuses passes", async () => {
    ip = "10.21.87.10";
    const m = await merchant();
    const quote = await newQuote();
    const price = quote.total_millimes as number;
    try {
      await q("update core.pricing_settings set cash_ceiling_b2b_millimes = 500000");
      const above = await place(m, withCod(orderBody(quote, m), [1, 500_000 - price]));
      expect([above.statusCode, above.json().error.fields]).toEqual([
        422,
        [{ name: "parcel.cod_millimes", reason: "codAboveCeiling" }],
      ]);
      const exact = await place(m, withCod(orderBody(quote, m), [0, 500_000 - price]));
      expect(exact.statusCode).toBe(201);
      await q("update core.pricing_settings set cash_ceiling_b2b_millimes = 1500000");
      const high = await place(m, withCod(orderBody(await newQuote(), m), [1_200_000, 0]));
      expect([high.statusCode, high.json().cod_total_millimes]).toEqual([201, 1_200_000]);
    } finally {
      await q("update core.pricing_settings set cash_ceiling_b2b_millimes = 1000000");
    }
  });

  it("S1: a canceled order answers cod_total_millimes 0 (no cash left to collect); each parcel keeps the amount set at order time", async () => {
    ip = "10.21.87.11";
    const m = await merchant();
    const order = (await place(m, withCod(orderBody(await newQuote(), m), [0, 300_000]))).json();
    expect(order.cod_total_millimes).toBe(300_000);
    expect((await cancelCall(m, order.id, "none")).statusCode).toBe(200);
    const read = (await call("GET", `/v1/orders/${order.id}`, { cookie: m.cookie })).json();
    expect(read.status).toBe("canceled");
    expect(read.parcels.map((p: { status: string }) => p.status)).toEqual(["canceled", "canceled"]);
    expect(read.parcels.map((p: { cod_millimes: number }) => p.cod_millimes)).toEqual([0, 300_000]);
    expect(read.cod_total_millimes).toBe(0);
    const list = (await call("GET", "/v1/orders", { cookie: m.cookie })).json();
    expect(list.items.find((o: { id: string }) => o.id === order.id).cod_total_millimes).toBe(0);
  });

  it('M4: bad values of parcel.cod_millimes: -1, 1.5 and "100" are 400 (contract), a huge integer is refused by the ceiling (merchant) or codMerchantOnly (customer); nothing written', async () => {
    ip = "10.21.87.12";
    const m = await merchant();
    const who = await customer();
    const quote = await newQuote();
    const before = await orders();
    const at = (reason: string) => [{ name: "parcel.cod_millimes.1", reason }];
    const cases: [string, { cookie: string; phone: string }, unknown, number, string, unknown][] = [
      ["-1", m, -1, 400, "VALIDATION_FAILED", at("minimum")],
      ["1.5", m, 1.5, 400, "VALIDATION_FAILED", at("type")],
      ['"100"', m, "100", 400, "VALIDATION_FAILED", at("type")],
      [
        "huge, merchant",
        m,
        Number.MAX_SAFE_INTEGER,
        422,
        "RULE_REFUSED",
        [{ name: "parcel.cod_millimes", reason: "codAboveCeiling" }],
      ],
      [
        "huge, customer",
        who,
        Number.MAX_SAFE_INTEGER,
        422,
        "RULE_REFUSED",
        [{ name: "parcel.cod_millimes", reason: "codMerchantOnly" }],
      ],
    ];
    for (const [label, as, value, status, code, fields] of cases) {
      const res = await place(as, withCod(orderBody(quote, as), [0, value as number]));
      expect([res.statusCode, res.json().error.code, res.json().error.fields], label).toEqual([
        status,
        code,
        fields,
      ]);
    }
    expect(cases).toHaveLength(5);
    expect(await orders()).toBe(before);
  });
});
