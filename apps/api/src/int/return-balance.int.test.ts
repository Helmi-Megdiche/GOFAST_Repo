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
import { meOptions } from "../me/wiring.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { refundsOptions } from "../refunds/wiring.ts";
import { SessionStore } from "../auth/sessions.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import pg from "pg";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-182 (R605): the return balance over HTTP and in the database: the table and its rights (RV-21), the one reader (RV-15), the route,
// the cash-order refusal read twice (B1 of the supervisor), and the close that the amount due blocks.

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
  // `totpKey` and `staffSignIn` belong to the staff sign-in of 25a (#25): variables, not literals, so this file compiles with the
  // switch (main) and without it (after 25a), and neither side needs an edit when the two meet.
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6), now };
  const config = { nodeEnv: "test" as const, allowedOrigins: [ORIGIN], staffSignIn: false };
  const auth = authOptions(config, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: WEB }),
    meOptions(deps),
    paymentsOptions({ db: appDb, now }),
    refundsOptions({ db: appDb, now }),
    dispatchOptions({ authSecret: "s".repeat(40), db: appDb, now }),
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
  name = "Client Test",
): Promise<{ cookie: string; phone: string; id: string }> {
  phoneSeq += 1;
  const phone = `+2162055${String(1000 + phoneSeq)}`;
  const res = await call("POST", "/v1/accounts", {
    body: {
      kind,
      name,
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

const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
/** An order of `who` that came back (final, so close is not blocked by it), and its parcels. */
async function returnedOrder(who: {
  cookie: string;
  phone: string;
}): Promise<{ order: string; parcels: string[] }> {
  const res = await place(who, orderBody(await newQuote(), who));
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  const order = res.json().id as string;
  await q("update core.orders set status = 'returned' where id = $1", [order]);
  const parcels = (
    await q("select id from core.parcels where order_id = $1 order by position", [order])
  ).rows.map((r) => r.id as string);
  return { order, parcels };
}
/** A fee the return flow would write (it has no writer yet: the superuser stands in for it). */
async function charge(
  who: { id: string },
  order: string,
  parcel: string,
  amount = 5000,
): Promise<string> {
  return (
    await q(
      "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, $4) returning id",
      [parcel, order, who.id, amount],
    )
  ).rows[0].id as string;
}
const settle = (id: string, by: string) =>
  q("update core.return_charges set settled_at = now(), settled_by = $2 where id = $1", [id, by]);
const balanceOf = async (who: { cookie: string }) => {
  const r = await call("GET", "/v1/me/balance", { cookie: who.cookie });
  expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
  return r.json().return_balance_millimes as number;
};
const payInvoice = (cookie: string, invoice: string, amount: number, ref: string) =>
  call("POST", "/v1/payments", {
    cookie,
    key: randomUUID(),
    body: {
      invoice_id: invoice,
      amount_millimes: amount,
      method: "transfer",
      reference: ref,
      paid_on: "2020-01-02",
    },
  });
let staffSeq = 0;
/** A staff session of a stored role (as the staff sign-in would make it). */
async function staff(role: string): Promise<string> {
  staffSeq += 1;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', $1, $2, $3) returning id`,
      [role, `Staff ${role} ${staffSeq}`, `+2162066${String(1000 + staffSeq)}`],
    )
  ).rows[0].id as string;
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, true, validFrom);
}
/** Both figures of GET /v1/me/balance (ESP-03). */
const bothOf = async (who: { cookie: string }) => {
  const r = await call("GET", "/v1/me/balance", { cookie: who.cookie });
  expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
  return r.json() as { return_balance_millimes: number; amount_due_millimes: number };
};
/** The invoice of an order, read from the database: the expected sums come from here. */
const invoiceFor = async (order: string) => {
  const inv = (
    await rows("select id, total_millimes from gestion.invoices where source_order_id = $1", [
      order,
    ])
  )[0]!;
  return { id: inv.id as string, total: Number(inv.total_millimes) };
};
/** An order of `who`, delivered: its invoice is unpaid and carries no return fee. */
async function deliveredOrder(who: { cookie: string; phone: string }) {
  const res = await place(who, orderBody(await newQuote(), who));
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  const order = res.json().id as string;
  await q("update core.orders set status = 'delivered' where id = $1", [order]);
  return { order, invoice: await invoiceFor(order) };
}
const orders = async () => Number((await q("select count(*) as n from core.orders")).rows[0].n);
/** The app login, as the API runs: identity set for one transaction. */
const asApp = async (userId: string, sql: string, values: unknown[] = []) => {
  const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
  await c.connect();
  try {
    await c.query("begin");
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true), set_config('app.role', 'individual', true)",
      [userId],
    );
    const r = await c.query(sql, values);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
};

describe("GH-182 RV-21 RV-23: core.return_charges, its rights and its CHECKs", () => {
  it("the app login reads its own rows only, never settled_by, and cannot insert, update or delete (42501); a read-back shows nothing changed", async () => {
    ip = "10.82.0.1";
    const a = await customer();
    const b = await customer();
    const ra = await returnedOrder(a);
    const rb = await returnedOrder(b);
    const ca = await charge(a, ra.order, ra.parcels[0]!);
    await charge(b, rb.order, rb.parcels[0]!);
    expect((await asApp(a.id, "select id from core.return_charges")).rows).toEqual([{ id: ca }]);
    await expect(asApp(a.id, "select settled_by from core.return_charges")).rejects.toMatchObject({
      code: "42501",
    });
    for (const sql of [
      `insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ('${ra.parcels[1]}', '${ra.order}', '${a.id}', 1)`,
      `update core.return_charges set settled_at = now(), settled_by = '${a.id}' where id = '${ca}'`,
      `update core.return_charges set amount_millimes = 1 where id = '${ca}'`,
      `delete from core.return_charges where id = '${ca}'`,
    ])
      await expect(asApp(a.id, sql), sql.slice(0, 30)).rejects.toMatchObject({ code: "42501" });
    expect(
      await rows(
        "select amount_millimes, settled_at from core.return_charges where account_id = $1",
        [a.id],
      ),
    ).toEqual([{ amount_millimes: "5000", settled_at: null }]);
  });

  it("CHECKs: an amount of 0, a half-settled row, a settlement before the charge, the parcel of another order, an account that is not the owner, a company order: all refused", async () => {
    ip = "10.82.0.2";
    const a = await customer();
    const b = await customer();
    const r = await returnedOrder(a);
    const other = await returnedOrder(b);
    const ins = (parcel: string, order: string, account: string, amount = 5000) =>
      q(
        "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, $4)",
        [parcel, order, account, amount],
      );
    await expect(ins(r.parcels[0]!, r.order, a.id, 0)).rejects.toMatchObject({ code: "23514" });
    await expect(ins(other.parcels[0]!, r.order, a.id)).rejects.toThrow(/not of this order/);
    await expect(ins(r.parcels[0]!, r.order, b.id)).rejects.toThrow(/not the owner/);
    const id = await charge(a, r.order, r.parcels[0]!);
    await expect(
      q("update core.return_charges set settled_at = now() where id = $1", [id]),
    ).rejects.toMatchObject({
      code: "23514",
    });
    await expect(
      q("update core.return_charges set settled_by = $2 where id = $1", [id, a.id]),
    ).rejects.toMatchObject({ code: "23514" });
    // the trigger guards an UPDATE too: a charge cannot move to another account, or to another order's parcel
    await expect(
      q("update core.return_charges set account_id = $2 where id = $1", [id, b.id]),
    ).rejects.toThrow(/not the owner/);
    await expect(
      q("update core.return_charges set parcel_id = $2 where id = $1", [id, other.parcels[0]]),
    ).rejects.toThrow(/not of this order/);
    await expect(
      q(
        "update core.return_charges set settled_at = created_at - interval '1 second', settled_by = $2 where id = $1",
        [id, a.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    // INV4 R605 R606: a company order has no owner account (a member's id is refused); its charge carries the COMPANY, and exactly one owner is set
    // (RV-23: the NULL cases are written, both NULL and both set are refused)
    const m = await customer(true, "merchant");
    const mr = await returnedOrder(m);
    const company = (
      await q("select owner_company_id as c from core.orders where id = $1", [mr.order])
    ).rows[0].c as string;
    await expect(ins(mr.parcels[0]!, mr.order, m.id)).rejects.toThrow(/not the owner/);
    const insCo = (account: string | null, co: string | null) =>
      q(
        "insert into core.return_charges (parcel_id, order_id, account_id, company_id, amount_millimes) values ($1, $2, $3, $4, 5000)",
        [mr.parcels[0], mr.order, account, co],
      );
    await expect(insCo(null, null)).rejects.toMatchObject({ code: "23514" });
    await expect(insCo(m.id, company)).rejects.toMatchObject({ code: "23514" });
    await expect(insCo(null, randomUUID())).rejects.toThrow(/not the owner/);
    await insCo(null, company);
    // a private order's charge with a company is refused: it is not that order's owner
    await expect(
      q(
        "insert into core.return_charges (parcel_id, order_id, account_id, company_id, amount_millimes) values ($1, $2, null, $3, 5000)",
        [r.parcels[1], r.order, company],
      ),
    ).rejects.toThrow(/not the owner/);
  });

  it("the two readers: invoker rights (not definers), pinned search_path, EXECUTE for the app and the eraser only (PUBLIC revoked)", async () => {
    for (const fn of ["core.return_balance(uuid)", "core.amount_due(uuid)"]) {
      const f = (
        await q(
          `select p.prosecdef, p.proconfig, p.provolatile,
                  has_function_privilege('fastgo_app', p.oid, 'execute') as app,
                  has_function_privilege('fastgo_account_eraser', p.oid, 'execute') as eraser,
                  has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
                  has_function_privilege('fastgo_readonly', p.oid, 'execute') as readonly,
                  has_function_privilege('public', p.oid, 'execute') as public
             from pg_proc p where p.oid = $1::regprocedure`,
          [fn],
        )
      ).rows[0];
      expect([fn, f]).toEqual([
        fn,
        {
          prosecdef: false,
          proconfig: ["search_path=pg_catalog, core, gestion, pg_temp"],
          provolatile: "s",
          app: true,
          eraser: true,
          worker: false,
          readonly: false,
          public: false,
        },
      ]);
    }
  });

  it("RV-15: close_account reads the amount due through core.amount_due, which reads the one return balance", async () => {
    const def = (await q("select pg_get_functiondef('core.close_account()'::regprocedure) as d"))
      .rows[0].d as string;
    expect(def).toMatch(/core\.amount_due\(v_actor\)/);
    const due = (await q("select pg_get_functiondef('core.amount_due(uuid)'::regprocedure) as d"))
      .rows[0].d as string;
    expect(due).toMatch(/core\.return_balance\(p_account\)/);
  });
});

describe("GH-182 R605: GET /v1/me/balance", () => {
  /** One failed pickup of `order`, as LIV-04 writes it (the driver app is not under test here). */
  let driver: string | undefined;
  async function failedPickup(order: string): Promise<string> {
    driver ??= (
      await rows(
        "insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', 'Chauffeur Test', '+21620777001') returning id",
      )
    )[0]!.id as string;
    const at = new Date(Date.now() - 86_400_000).toISOString();
    const id = async (text: string, values: unknown[]) =>
      (await rows(text, values))[0]!.id as string;
    const mission = await id(
      `insert into core.missions (order_id, driver_id, kind, status, end_reason, offered_at, accepted_at, arrived_at, finished_at)
       values ($1, $2, 'pickup', 'finished', 'pickupFailed', $3, $3, $3, $3) returning id`,
      [order, driver, at],
    );
    const file = await id(
      `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
       values ($1, 'image/jpeg', 2000, $2, now()) returning id`,
      [`photo/${randomUUID()}`, "a".repeat(64)],
    );
    const photo = await id(
      "insert into core.mission_photos (mission_id, file_id, driver_id) values ($1, $2, $3) returning id",
      [mission, file, driver],
    );
    await q(
      `insert into core.mission_failures (order_id, mission_id, driver_id, client_event_id, reason_code, reason_note, photo_id, occurred_at, received_at)
       values ($1, $2, $3, $4, 'other', 'porte fermée', $5, $6, $6)`,
      [order, mission, driver, randomUUID(), photo, at],
    );
    return mission;
  }

  it("0 with no charge; the open charges of the caller only, settled ones not counted, another account's never; a merchant member is 403, no session 401", async () => {
    ip = "10.82.1.1";
    const a = await customer();
    const b = await customer();
    expect(await balanceOf(a)).toBe(0);
    const r = await returnedOrder(a);
    const c1 = await charge(a, r.order, r.parcels[0]!, 5000);
    await charge(a, r.order, r.parcels[1]!, 3000);
    const rb = await returnedOrder(b);
    await charge(b, rb.order, rb.parcels[0]!, 9000);
    expect(await balanceOf(a)).toBe(8000);
    await settle(c1, a.id);
    expect(await balanceOf(a)).toBe(3000);
    const m = await customer(true, "merchant");
    expect((await call("GET", "/v1/me/balance", { cookie: m.cookie })).statusCode).toBe(403);
    expect((await call("GET", "/v1/me/balance")).statusCode).toBe(401);
  });

  it("ESP-03 R605 nothing owed: both figures are 0", async () => {
    ip = "10.82.1.2";
    expect(await bothOf(await customer())).toEqual({
      return_balance_millimes: 0,
      amount_due_millimes: 0,
    });
  });

  it("ESP-03 R605 an own delivered order's unpaid invoice is in amount_due, not in return_balance, and a cash order still goes through", async () => {
    ip = "10.82.1.3";
    const a = await customer();
    const { invoice } = await deliveredOrder(a);
    expect(invoice.total).toBeGreaterThan(0);
    expect(await bothOf(a)).toEqual({
      return_balance_millimes: 0,
      amount_due_millimes: invoice.total,
    });
    expect((await place(a, orderBody(await newQuote(), a))).statusCode).toBe(201);
  });

  it("ESP-03 R605 an open return charge raises both figures; another customer's invoice and charge never count", async () => {
    ip = "10.82.1.4";
    const a = await customer();
    const b = await customer();
    const own = await returnedOrder(a);
    const before = await bothOf(a);
    const theirs = await returnedOrder(b);
    // delivered first: once b owes a return fee, b's cash order is refused
    await deliveredOrder(b);
    await charge(b, theirs.order, theirs.parcels[0]!, 9000);
    expect(await bothOf(a)).toEqual(before);
    await charge(a, own.order, own.parcels[0]!, 5000);
    const total = (await invoiceFor(own.order)).total;
    expect(await bothOf(a)).toEqual({
      return_balance_millimes: 5000,
      amount_due_millimes: total + 5000,
    });
    const theirTotal = Number(
      (
        await rows("select sum(total_millimes) as s from gestion.invoices where customer_id = $1", [
          b.id,
        ])
      )[0]!.s,
    );
    expect(await bothOf(b)).toEqual({
      return_balance_millimes: 9000,
      amount_due_millimes: theirTotal + 9000,
    });
  });

  it("ESP-03 R605 a return fee already on an invoice line counts once; a partial payment lowers amount_due by that sum, full payment gives 0", async () => {
    ip = "10.82.1.5";
    const a = await customer();
    const res = await place(a, orderBody(await newQuote(), a));
    const order = res.json().id as string;
    const parcel = (await rows("select id from core.parcels where order_id = $1", [order]))[0]!
      .id as string;
    // in one transaction, as the return flow does: the invoice carries the fee as a returnFee line
    await q("begin");
    await charge(a, order, parcel, 4000);
    await q("update core.orders set status = 'returned' where id = $1", [order]);
    await q("commit");
    const inv = await invoiceFor(order);
    expect(await bothOf(a)).toEqual({
      return_balance_millimes: 4000,
      amount_due_millimes: inv.total,
    });
    const cookie = await staff("accountant");
    expect((await payInvoice(cookie, inv.id, 1500, "VIR-ESP03-1")).statusCode).toBe(201);
    // a payment goes to the freight first, so the fee is still whole
    expect(await bothOf(a)).toEqual({
      return_balance_millimes: 4000,
      amount_due_millimes: inv.total - 1500,
    });
    expect((await payInvoice(cookie, inv.id, inv.total - 1500, "VIR-ESP03-2")).statusCode).toBe(
      201,
    );
    expect(await bothOf(a)).toEqual({ return_balance_millimes: 0, amount_due_millimes: 0 });
  });

  it("ESP-03 R605 a charged travel fee no invoice carries yet is in amount_due only", async () => {
    ip = "10.82.1.6";
    const a = await customer();
    const res = await place(a, orderBody(await newQuote(), a));
    const order = res.json().id as string;
    await q("update core.orders set status = 'pickup_failed' where id = $1", [order]);
    // two failed pickups, one charged and one left pending: the canceled order is billed only at the last decision (R505)
    const first = await failedPickup(order);
    await failedPickup(order);
    const fee = await call("POST", `/v1/failed-pickups/${first}/fee`, {
      cookie: await staff("operations"),
      key: randomUUID(),
      body: { decision: "charge" },
    });
    expect(fee.statusCode, JSON.stringify(fee.json())).toBe(200);
    const canceled = await call("POST", `/v1/orders/${order}/cancel`, {
      cookie: a.cookie,
      key: randomUUID(),
      body: { accepted_fee: "backOfficeDecides" },
    });
    expect(canceled.statusCode, JSON.stringify(canceled.json())).toBe(200);
    expect(
      await rows("select 1 from gestion.invoices where source_order_id = $1", [order]),
    ).toEqual([]);
    const charged = Number(
      (await rows("select amount_millimes from core.pickup_fees where order_id = $1", [order]))[0]!
        .amount_millimes,
    );
    expect(charged).toBeGreaterThan(0);
    expect(await bothOf(a)).toEqual({
      return_balance_millimes: 0,
      amount_due_millimes: charged,
    });
  });
});

describe("GH-182 R605 B1: a cash order is refused while a return fee is owed, read before the proof and again under the lock", () => {
  it("cashPickup and cashDelivery: 422 returnFeeDue on payment_mode, no order, the proof NOT spent, no SMS; settled, the same proof places the order", async () => {
    ip = "10.82.2.1";
    const a = await customer(false);
    await q("update core.accounts set phone_verified_at = now() where id = $1", [a.id]);
    const r = await returnedOrder(a);
    await q("update core.accounts set phone_verified_at = null where id = $1", [a.id]);
    const id = await charge(a, r.order, r.parcels[0]!);
    const check = await proof(a.phone, "order");
    const quote = await newQuote();
    const before = await orders();
    const tracking = async () =>
      Number(
        (await q("select count(*) as n from core.outbox where topic = 'sms.tracking'")).rows[0].n,
      );
    const sent = await tracking();
    for (const over of [{}, { payment_mode: "cashDelivery", freight_payer_accepted: true }]) {
      const res = await place(a, orderBody(quote, a, { phone_check_id: check, ...over }));
      expect([res.statusCode, res.json().error.fields]).toEqual([
        422,
        [{ name: "payment_mode", reason: "returnFeeDue" }],
      ]);
    }
    expect(await orders()).toBe(before);
    expect(await tracking()).toBe(sent);
    await settle(id, a.id);
    const ok = await place(a, orderBody(quote, a, { phone_check_id: check }));
    expect(ok.statusCode, JSON.stringify(ok.json())).toBe(201);
  });

  it("S1: an unverified customer with a balance and NO proof gets returnFeeDue (not phoneRequired); no SMS, no outbox row, no order", async () => {
    ip = "10.82.2.5";
    const a = await customer(false);
    await q("update core.accounts set phone_verified_at = now() where id = $1", [a.id]);
    const r = await returnedOrder(a);
    await q("update core.accounts set phone_verified_at = null where id = $1", [a.id]);
    await charge(a, r.order, r.parcels[0]!);
    const outbox = async () => Number((await q("select count(*) as n from core.outbox")).rows[0].n);
    const before = await orders();
    const sent = await outbox();
    const res = await place(a, orderBody(await newQuote(), a));
    expect([res.statusCode, res.json().error.fields]).toEqual([
      422,
      [{ name: "payment_mode", reason: "returnFeeDue" }],
    ]);
    expect(await orders()).toBe(before);
    expect(await outbox()).toBe(sent);
  });

  it("a payment on account is refused for what it is today (contractRequired), not for the balance", async () => {
    ip = "10.82.2.2";
    const a = await customer();
    const r = await returnedOrder(a);
    await charge(a, r.order, r.parcels[0]!);
    const res = await place(a, orderBody(await newQuote(), a, { payment_mode: "account" }));
    expect(res.json().error.fields).toEqual([{ name: "payment_mode", reason: "contractRequired" }]);
  });

  it("R202: the same key and body after a charge appeared answer the first order (201), no second order", async () => {
    ip = "10.82.2.3";
    const a = await customer();
    const r = await returnedOrder(a);
    const body = orderBody(await newQuote(), a);
    const key = randomUUID();
    const first = await place(a, body, key);
    expect(first.statusCode).toBe(201);
    await charge(a, r.order, r.parcels[0]!);
    const before = await orders();
    const again = await place(a, body, key);
    expect([again.statusCode, again.json().id]).toEqual([201, first.json().id]);
    expect(await orders()).toBe(before);
  });

  it("twin of the race: a charge that appears after the service's read is refused by the read under the lock (422, no order row)", async () => {
    ip = "10.82.2.4";
    const a = await customer();
    const r = await returnedOrder(a);
    await charge(a, r.order, r.parcels[0]!);
    // The first read of the request (the service's) sees 0, every later read the real balance: the charge "appears" in between.
    const snapshot = async () =>
      (
        await q(
          "select prosrc, proconfig, pg_get_userbyid(proowner) as owner, proacl::text as acl, provolatile from pg_proc where oid = 'core.return_balance(uuid)'::regprocedure",
        )
      ).rows[0];
    const saved = await snapshot();
    const real = (
      await q("select pg_get_functiondef('core.return_balance(uuid)'::regprocedure) as d")
    ).rows[0].d as string;
    try {
      await q("create sequence core.test_balance_reads");
      await q("grant usage on sequence core.test_balance_reads to fastgo_app");
      await q(`create or replace function core.return_balance(p_account uuid) returns bigint
        language sql volatile set search_path = pg_catalog, core, pg_temp as $$
        select case when nextval('core.test_balance_reads') = 1 then 0::bigint
               else (select coalesce(sum(c.amount_millimes), 0)::bigint from core.return_charges c
                      where c.account_id = p_account and c.settled_at is null) end
      $$`);
      const before = await orders();
      const res = await place(a, orderBody(await newQuote(), a));
      expect([res.statusCode, res.json().error?.fields]).toEqual([
        422,
        [{ name: "payment_mode", reason: "returnFeeDue" }],
      ]);
      expect(await orders()).toBe(before);
    } finally {
      await q(real);
      await q("drop sequence if exists core.test_balance_reads");
    }
    // restored exactly: body, settings, owner, grants and volatility
    expect(await snapshot()).toEqual(saved);
  });
});

describe("GH-182 R105 R605: the amount due blocks the close", () => {
  it("409 amount_due amountDue while a fee is owed, nothing erased; settled, the close goes through (204)", async () => {
    ip = "10.82.3.1";
    const a = await customer();
    const r = await returnedOrder(a);
    const id = await charge(a, r.order, r.parcels[0]!);
    const res = await call("DELETE", "/v1/me", { cookie: a.cookie });
    expect([res.statusCode, res.json().error.fields]).toEqual([
      409,
      [{ name: "amount_due", reason: "amountDue" }],
    ]);
    expect(
      await rows("select status, phone_e164 from core.accounts where id = $1", [a.id]),
    ).toEqual([{ status: "active", phone_e164: a.phone }]);
    await settle(id, a.id);
    // INV3 (R605): the order's own invoice (freight) is an amount due too, until it is paid
    expect((await call("DELETE", "/v1/me", { cookie: a.cookie })).statusCode).toBe(409);
    const order = r.order;
    await q(
      `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
     select i.id, i.due_millimes, 'cash', 'TEST', current_date, 'manual', i.customer_id, now()
       from gestion.invoices i where i.source_order_id = $1 and i.due_millimes > 0`,
      [order],
    );
    await q("select gestion.invoice_settle(id) from gestion.invoices where source_order_id = $1", [
      order,
    ]);
    expect((await call("DELETE", "/v1/me", { cookie: a.cookie })).statusCode).toBe(204);
  });
});

describe("INV3 T25 R605 R608: the invoice's return fee is paid by the accountant", () => {
  /** The accountant's session (a stored role, signed in by the session store as the staff sign-in would). */
  async function accountant(): Promise<string> {
    const id = (
      await q(
        `insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'accountant', 'Comptable Test', '+21620551999') returning id`,
      )
    ).rows[0].id as string;
    const validFrom = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [id],
      )
    ).rows[0].v as string;
    return new SessionStore(redis).create(id, true, validFrom);
  }

  it("T25 R605 an individual with a returned parcel's fee on an unpaid invoice cannot order in cash; after the accountant enters the payment the cash order is accepted", async () => {
    ip = "10.82.4.1";
    const a = await customer();
    const first = await place(a, orderBody(await newQuote(), a));
    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    const order = first.json().id as string;
    const parcels = (
      await q("select id from core.parcels where order_id = $1 order by position", [order])
    ).rows.map((r) => r.id as string);
    // the return flow writes the fee in the transaction that ends the order: the invoice then carries it as a returnFee line (R601, R605)
    await q("begin");
    await charge(a, order, parcels[0]!, 4000);
    await q("update core.orders set status = 'returned' where id = $1", [order]);
    await q("commit");
    const inv = (
      await q(
        "select id, total_millimes, net_millimes from gestion.invoices where source_order_id = $1",
        [order],
      )
    ).rows[0];
    const freight = Number(inv.total_millimes) - 4000;
    expect(await balanceOf(a)).toBe(4000);
    const refused = await place(a, orderBody(await newQuote(), a));
    expect([refused.statusCode, refused.json().error.fields]).toEqual([
      422,
      [{ name: "payment_mode", reason: "returnFeeDue" }],
    ]);
    const cookie = await accountant();
    // R605 (provisional): a payment goes to the freight first, so one that covers only the freight leaves the fee
    const p1 = await payInvoice(cookie, inv.id, freight, "VIR-T25-1");
    expect(p1.statusCode, JSON.stringify(p1.json())).toBe(201);
    expect(p1.json()).toMatchObject({ invoice_status: "partial", invoice_due_millimes: 4000 });
    expect(await balanceOf(a)).toBe(4000);
    expect((await place(a, orderBody(await newQuote(), a))).statusCode).toBe(422);
    const p2 = await payInvoice(cookie, inv.id, 4000, "VIR-T25-2");
    expect(p2.json()).toMatchObject({ invoice_status: "paid", invoice_due_millimes: 0 });
    expect(await balanceOf(a)).toBe(0);
    const ok = await place(a, orderBody(await newQuote(), a));
    expect(ok.statusCode, JSON.stringify(ok.json())).toBe(201);
    // the cancel brings the fee back: the customer cannot order in cash again
    const canceled = await call("POST", `/v1/payments/${p2.json().id}/cancel`, {
      cookie,
      key: randomUUID(),
      body: { reason: "Chèque rejeté" },
    });
    expect(canceled.statusCode).toBe(200);
    expect(await balanceOf(a)).toBe(4000);
    expect((await place(a, orderBody(await newQuote(), a))).statusCode).toBe(422);
  });

  it("T25 amount_due: DELETE /v1/me answers amountDue while an own invoice is due; after the payment the account closes", async () => {
    ip = "10.82.4.2";
    const a = await customer();
    const first = await place(a, orderBody(await newQuote(), a));
    const order = first.json().id as string;
    await q("update core.orders set status = 'delivered' where id = $1", [order]);
    const inv = (
      await q("select id, total_millimes from gestion.invoices where source_order_id = $1", [order])
    ).rows[0];
    const res = await call("DELETE", "/v1/me", { cookie: a.cookie });
    expect([res.statusCode, res.json().error.fields]).toEqual([
      409,
      [{ name: "amount_due", reason: "amountDue" }],
    ]);
    expect(
      (await payInvoice(await accountant2(), inv.id, Number(inv.total_millimes), "VIR-T25-3"))
        .statusCode,
    ).toBe(201);
    expect((await call("DELETE", "/v1/me", { cookie: a.cookie })).statusCode).toBe(204);
  });
  async function accountant2(): Promise<string> {
    const id = (
      await q(
        `insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'accountant', 'Comptable Deux', '+21620551998') returning id`,
      )
    ).rows[0].id as string;
    const validFrom = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [id],
      )
    ).rows[0].v as string;
    return new SessionStore(redis).create(id, true, validFrom);
  }
});

describe("INV4 T25 R504 R605 R606: the return fee through the hand-back route", () => {
  /** An order of `who` on its way back: `in_transit`, both parcels `returning`. */
  async function onItsWayBack(who: {
    cookie: string;
    phone: string;
  }): Promise<{ order: string; parcels: string[] }> {
    const res = await place(who, orderBody(await newQuote(), who));
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const order = res.json().id as string;
    await q("update core.orders set status = 'in_transit' where id = $1", [order]);
    await q("update core.parcels set status = 'returning' where order_id = $1", [order]);
    const parcels = (
      await q("select id from core.parcels where order_id = $1 order by position", [order])
    ).rows.map((r) => r.id as string);
    return { order, parcels };
  }
  const handBack = (cookie: string, parcel: string, body: Record<string, unknown>) =>
    call("POST", `/v1/parcels/${parcel}/hand-back`, {
      cookie,
      body: { from: "returning", fault: "none", ...body },
    });
  const charges = (order: string) =>
    rows(
      "select amount_millimes, account_id, company_id from core.return_charges where order_id = $1 order by amount_millimes",
      [order],
    );

  it("T25 R605 R606 a returned parcel with fault none is invoiced with its return fee at the order's end; an individual's cash order is blocked until paid", async () => {
    ip = "10.82.5.1";
    const a = await customer();
    const ops = await staff("operations");
    const { order, parcels } = await onItsWayBack(a);
    const first = await handBack(ops, parcels[0]!, {});
    expect([first.statusCode, first.json()]).toMatchObject([
      200,
      { id: parcels[0], status: "returned" },
    ]);
    // the fee counts in the balance at once (R605) while the second parcel is still on its way: the order is not final, no invoice yet
    expect(await charges(order)).toEqual([
      { amount_millimes: "5000", account_id: a.id, company_id: null },
    ]);
    expect((await rows("select status from core.orders where id = $1", [order]))[0]!.status).toBe(
      "in_transit",
    );
    expect(
      await rows("select 1 from gestion.invoices where source_order_id = $1", [order]),
    ).toEqual([]);
    expect(await balanceOf(a)).toBe(5000);
    expect((await place(a, orderBody(await newQuote(), a))).statusCode).toBe(422);
    // the last parcel ends the order: one invoice with the freight and a returnFee line per returned parcel
    expect((await handBack(ops, parcels[1]!, {})).statusCode).toBe(200);
    expect((await rows("select status from core.orders where id = $1", [order]))[0]!.status).toBe(
      "returned",
    );
    const inv = (
      await rows(
        "select id, total_millimes, due_millimes from gestion.invoices where source_order_id = $1",
        [order],
      )
    )[0]!;
    expect(
      await rows(
        "select kind, net_millimes from gestion.invoice_lines where invoice_id = $1 order by kind",
        [inv.id],
      ),
    ).toEqual([
      { kind: "freight", net_millimes: String(Number(inv.total_millimes) - 10000) },
      { kind: "returnFee", net_millimes: "5000" },
      { kind: "returnFee", net_millimes: "5000" },
    ]);
    expect(await balanceOf(a)).toBe(10000);
    const cookie = await staff("accountant");
    const pay = (amount: number, ref: string) =>
      call("POST", "/v1/payments", {
        cookie,
        key: randomUUID(),
        body: {
          invoice_id: inv.id,
          amount_millimes: amount,
          method: "cash",
          reference: ref,
          paid_on: "2020-01-02",
        },
      });
    expect((await pay(Number(inv.total_millimes) - 10000, "REC-T25-1")).statusCode).toBe(201);
    expect(await balanceOf(a)).toBe(10000);
    expect((await place(a, orderBody(await newQuote(), a))).statusCode).toBe(422);
    expect((await pay(10000, "REC-T25-2")).statusCode).toBe(201);
    expect(await balanceOf(a)).toBe(0);
    expect((await place(a, orderBody(await newQuote(), a))).statusCode).toBe(201);
  });

  it("T25 R504 the fee is the one of the order's creation day, not today's setting; an old order with no snapshot reads the setting", async () => {
    ip = "10.82.5.2";
    const ops = await staff("operations");
    const early = await onItsWayBack(await customer());
    await q("update core.pricing_settings set return_fee_millimes = 9000");
    try {
      const late = await onItsWayBack(await customer());
      expect(
        (
          await rows("select return_fee_millimes as f from core.orders where id = any($1)", [
            [early.order, late.order],
          ])
        )
          .map((r) => r.f)
          .sort(),
      ).toEqual(["5000", "9000"]);
      expect((await handBack(ops, early.parcels[0]!, {})).statusCode).toBe(200);
      expect((await handBack(ops, late.parcels[0]!, {})).statusCode).toBe(200);
      expect((await charges(early.order)).map((c) => c.amount_millimes)).toEqual(["5000"]);
      expect((await charges(late.order)).map((c) => c.amount_millimes)).toEqual(["9000"]);
      // an order from before the snapshot (NULL) is charged the setting of the day (RV-23: the NULL case on purpose)
      const old = await onItsWayBack(await customer());
      await q("update core.orders set return_fee_millimes = null where id = $1", [old.order]);
      expect((await handBack(ops, old.parcels[0]!, {})).statusCode).toBe(200);
      expect((await charges(old.order)).map((c) => c.amount_millimes)).toEqual(["9000"]);
      // a fee of 0 charges nothing
      await q("update core.pricing_settings set return_fee_millimes = 0");
      const free = await onItsWayBack(await customer());
      await q("update core.orders set return_fee_millimes = null where id = $1", [free.order]);
      expect((await handBack(ops, free.parcels[0]!, {})).statusCode).toBe(200);
      expect(await charges(free.order)).toEqual([]);
    } finally {
      await q("update core.pricing_settings set return_fee_millimes = 5000");
    }
  });
});
