import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-122: the address book and the saved recipients over HTTP, against a real database and Redis. The order of the checks is also in
// me.service.test.ts; the grants are in rights.int.test.ts.

const ORIGIN = "https://gofast.example";
const PASSWORD = "correct horse battery";
const WEB = "https://app.gofast.example";

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
  codeFor(phone: string): string {
    const m = [...this.sent].reverse().find((s) => s.phone === phone)?.text.match(/\d{6}/);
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
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), now };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN], staffSignIn: false }, deps);
  const merged = mergeOptions(auth, pricingOptions(deps), ordersOptions({ ...deps, webUrl: WEB }));
  // The shared store of the real API (main.ts): the replay of an order lives in core.idempotency_keys, as in production.
  const idempotency = new DbIdempotencyStore(appDb, now ? () => now().getTime() : Date.now);
  return createApp({ trustProxy: false }, { ...auth, controllers: merged.controllers, providers: merged.providers, idempotency });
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
      ...(opts.cookie ? { cookie: `session=${opts.cookie}`, origin: ORIGIN } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
      ...opts.headers,
    },
  }) as unknown as Promise<Res>;

const sessionOf = (res: Res): string => {
  const m = [res.headers["set-cookie"]].flat().join(";").match(/session=([^;]+)/);
  if (!m?.[1]) throw new Error("no session cookie");
  return m[1];
};
async function proof(phone: string, purpose: "signUp" | "order"): Promise<string> {
  expect((await call("POST", "/v1/phone-checks", { body: { phone, purpose } })).statusCode).toBe(202);
  for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
  const ok = await call("POST", "/v1/phone-checks/verify", { body: { phone, purpose, code: sms.codeFor(phone) } });
  expect(ok.statusCode).toBe(200);
  return ok.json().phone_check_id as string;
}
let phoneSeq = 0;
/** A signed-in customer. `verified: false` clears phone_verified_at so the order asks for a proof. */
async function customer(verified = true): Promise<{ cookie: string; phone: string; id: string }> {
  phoneSeq += 1;
  const phone = `+2162055${String(1000 + phoneSeq)}`;
  const res = await call("POST", "/v1/accounts", {
    body: { kind: "customer", name: "Client Test", phone, phone_check_id: await proof(phone, "signUp"), password: PASSWORD, locale: "fr", terms_accepted: true },
  });
  expect(res.statusCode).toBe(201);
  const id = (await q("select id from core.accounts where phone_e164 = $1", [phone])).rows[0].id as string;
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
const hoursAhead = (h: number, now = Date.now() + clockShiftMs) => new Date(now + h * 3_600_000).toISOString();
/** Both ends come from ONE read of the clock: window(26, 26) is empty, never a millisecond long. */
const window = (fromH: number, toH: number) => {
  const now = Date.now() + clockShiftMs;
  return { start_at: hoursAhead(fromH, now), end_at: hoursAhead(toH, now) };
};
/** The order body for a quote, as the form sends it. */
const orderBody = (quote: any, who: { phone: string }, over: Record<string, unknown> = {}) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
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
  parcel: { type: "small", parcels: [{ weight_g: 1000 }, { weight_g: 3500 }], content: "Documents", fragile: false, packaging: false },
  service: { code: "standard" },
  payment_mode: "cashPickup",
  terms_accepted: true,
  ...over,
});
const place = (who: { cookie: string }, body: unknown, key: string = randomUUID()) =>
  call("POST", "/v1/orders", { body, cookie: who.cookie, key });
const orders = async () => Number((await q("select count(*) as n from core.orders")).rows[0].n);


const rowsOf = async (orderId: string) =>
  (
    await q(
      `select o.pickup_address_id, o.recipient_id, r.address_id as delivery_address_id,
              pa.archived_at as pickup_archived, da.archived_at as delivery_archived, r.archived_at as recipient_archived
         from core.orders o
         join core.recipients r on r.id = o.recipient_id
         join core.addresses pa on pa.id = o.pickup_address_id
         join core.addresses da on da.id = r.address_id
        where o.id = $1`,
      [orderId],
    )
  ).rows[0];

describe("GH-122 Q2 Q7: an order's own rows are all archived; a saved recipient is a separate copy", () => {
  it("without save: the pickup address, the delivery address and the recipient are archived, and nothing is saved", async () => {
    ip = "10.22.1.1";
    const who = await customer();
    const res = await place(who, orderBody(await newQuote(), who));
    expect(res.statusCode).toBe(201);
    const r = await rowsOf(res.json().id);
    expect([r.pickup_archived, r.delivery_archived, r.recipient_archived].map((v) => v !== null)).toEqual([true, true, true]);
    expect((await q("select count(*)::int as n from core.addresses where owner_account_id = $1 and archived_at is null", [who.id])).rows[0].n).toBe(0);
    expect((await q("select count(*)::int as n from core.recipients where owner_account_id = $1 and archived_at is null", [who.id])).rows[0].n).toBe(0);
  });

  it("with save: the order keeps its own archived rows, and the saved recipient and its address are other rows, not archived", async () => {
    ip = "10.22.1.2";
    const who = await customer();
    const body = orderBody(await newQuote(), who);
    const res = await place(who, { ...body, recipient: { ...body.recipient, save: true, address: { ...body.recipient.address, landmark: "Près de la mosquée" } } });
    expect(res.statusCode).toBe(201);
    const r = await rowsOf(res.json().id);
    expect([r.pickup_archived, r.delivery_archived, r.recipient_archived].map((v) => v !== null)).toEqual([true, true, true]);
    const saved = (
      await q(
        `select r.id, r.name, r.phone_e164, r.locale, r.address_id, a.line, a.landmark, a.zone_id, a.archived_at as address_archived
           from core.recipients r join core.addresses a on a.id = r.address_id
          where r.owner_account_id = $1 and r.archived_at is null`,
        [who.id],
      )
    ).rows;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: "Destinataire Test", phone_e164: "+21620999001", locale: "ar", line: "34 Avenue Confidentielle", landmark: "Près de la mosquée", zone_id: null, address_archived: null });
    expect([saved[0].id, saved[0].address_id]).not.toContain(r.recipient_id);
    expect(saved[0].address_id).not.toBe(r.delivery_address_id);
    expect((await q("select count(*)::int as n from core.addresses where owner_account_id = $1 and archived_at is null", [who.id])).rows[0].n).toBe(1);
  });
});
