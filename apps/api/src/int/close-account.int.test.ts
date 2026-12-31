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
import { claimsOptions } from "../claims/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { meOptions } from "../me/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import pg from "pg";
import { Logger } from "@nestjs/common";
import { Keys, sessionKeyOf } from "../auth/crypto.ts";
import { nextCodeMinute, startRedis, startTestDb, type TestDb } from "./harness.ts";
import { identityScan } from "./identity-scan.ts";

// GH-23 (R105): DELETE /v1/me over HTTP, against a real database and Redis: the refusal, the erasure, the sign-in after the close (T37),
// the races with the real writers (B1) and the scan of everything that is stored (RV-18, S6). The definer itself is in close-account-db.int.test.ts.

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
    claimsOptions({
      ...deps,
      attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
    }),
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
  await nextCodeMinute(redis);
  expect((await call("POST", "/v1/phone-checks", { body: { phone, purpose } })).statusCode).toBe(
    202,
  );
  await nextCodeMinute(redis);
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

const AUTH_SECRET = "s".repeat(40);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
const SAVED = { label: "Domicile", text: "7 Impasse Carnet Secrète", landmark: "Porte verte" };
const SAVED_RECIPIENT = {
  name: "Carnet Destinataire",
  phone: "+21620555099",
  address: "9 Ruelle du Carnet",
  landmark: "Près du puits",
  locale: "fr",
};
let emailSeq = 0;
/** Unique in the database: every other test account is named "Client Test", so a hit on this name can only be the closed person. */
const NAME = "Zélie Vérifiée Scan";
/** The name given at sign-up by the scan: unique, so a hit in any column is this account and never another test's "Client Test". */
const SIGNUP_NAME = "Odalys Inscription Unique";

/** A customer with a saved address, a saved recipient, an e-mail, a sign-in key and an order that is final (so the close is allowed). */
async function richCustomer(ipAddress: string, name?: string) {
  ip = ipAddress;
  const who = await customer(true, "customer", name);
  emailSeq += 1;
  const email = `close.test.${emailSeq}@example.test`;
  await q("update core.accounts set email = $2 where id = $1", [who.id, email]);
  const address = await call("POST", "/v1/me/addresses", { body: SAVED, cookie: who.cookie });
  expect(address.statusCode).toBe(201);
  const rec = await call("POST", "/v1/me/recipients", {
    body: SAVED_RECIPIENT,
    cookie: who.cookie,
  });
  expect(rec.statusCode).toBe(201);
  const placed = await place(who, orderBody(await newQuote(), who));
  expect(placed.statusCode).toBe(201);
  return { ...who, email, order: placed.json().id as string };
}
const finish = async (order: string) => {
  await q("update core.orders set status = 'delivered' where id = $1", [order]);
  // INV3 (R605): an unpaid invoice is an amount due and blocks the close; the order's invoice is paid in full here (fake manual payment).
  await q(
    `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
     select i.id, i.due_millimes, 'cash', 'TEST', current_date, 'manual', i.customer_id, now()
       from gestion.invoices i where i.source_order_id = $1 and i.due_millimes > 0`,
    [order],
  );
  await q("select gestion.invoice_settle(id) from gestion.invoices where source_order_id = $1", [
    order,
  ]);
};

describe("GH-23 Q1: an active order refuses the close with a 409, and nothing is erased", () => {
  it("answers 409 STATE_CONFLICT with field `orders` and reason `activeOrder`; the account and its rows are unchanged; the session lives", async () => {
    const who = await richCustomer("10.30.0.1");
    const before = await rows(
      "select full_name, phone_e164, email, status from core.accounts where id = $1",
      [who.id],
    );
    const res = await call("DELETE", "/v1/me", {
      cookie: who.cookie,
      body: { password: PASSWORD },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: { code: "STATE_CONFLICT", fields: [{ name: "orders", reason: "activeOrder" }] },
    });
    expect(
      await rows("select full_name, phone_e164, email, status from core.accounts where id = $1", [
        who.id,
      ]),
    ).toEqual(before);
    expect((await call("GET", "/v1/me", { cookie: who.cookie })).statusCode).toBe(200);
    expect((await call("GET", "/v1/me/addresses", { cookie: who.cookie })).json()).toHaveLength(1);
    // CONTROL: the same call is accepted once the order is final.
    await finish(who.order);
    expect(
      (await call("DELETE", "/v1/me", { cookie: who.cookie, body: { password: PASSWORD } }))
        .statusCode,
    ).toBe(204);
  });
});

describe("SEC4 ESP-02 R105: the proof is the last check of a close", () => {
  it("SEC4 ESP-02 R105 while an order holds the close back, neither a try nor the SMS code is used up", async () => {
    const who = await richCustomer("10.30.0.9");
    const tries = async () => (await redis.keys("rl:login-day:*")).length;
    const before = await tries();
    // the order answers first, whatever the password is
    for (let i = 0; i < 7; i += 1)
      expect(
        (
          await call("DELETE", "/v1/me", {
            cookie: who.cookie,
            body: { password: "wrong horse battery" },
          })
        ).statusCode,
      ).toBe(409);
    expect(await tries()).toBe(before);
    // the same with no password: the code is still good once the order is final
    await q("update core.accounts set password_hash = null where id = $1", [who.id]);
    await nextCodeMinute(redis);
    expect((await call("POST", "/v1/me/closing-codes", { cookie: who.cookie })).statusCode).toBe(
      202,
    );
    for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
    const body = { phone_code: sms.codeFor(who.phone) };
    expect((await call("DELETE", "/v1/me", { cookie: who.cookie, body })).statusCode).toBe(409);
    await finish(who.order);
    expect((await call("DELETE", "/v1/me", { cookie: who.cookie, body })).statusCode).toBe(204);
  });
  it("SEC4 ESP-02 R105 a wrong password writes nothing at all", async () => {
    const who = await richCustomer("10.30.0.10");
    await finish(who.order);
    const all = () =>
      rows("select * from core.accounts where id = $1", [who.id]).then(async (account) => ({
        account,
        addresses: await rows(
          "select * from core.addresses where owner_account_id = $1 order by id",
          [who.id],
        ),
        orders: await rows("select * from core.orders where owner_account_id = $1", [who.id]),
      }));
    const before = await all();
    const r = await call("DELETE", "/v1/me", {
      cookie: who.cookie,
      body: { password: "wrong horse battery" },
    });
    expect([r.statusCode, r.json().error.fields]).toEqual([
      422,
      [{ name: "password", reason: "wrong" }],
    ]);
    expect(await all()).toEqual(before);
    // its rows would show in the identity scan below
    const closed = await call("DELETE", "/v1/me", {
      cookie: who.cookie,
      body: { password: PASSWORD },
    });
    expect(closed.statusCode).toBe(204);
  });
});

describe("GH-23 S5 T37: after the close nothing signs in, a reset is skipped, and the same phone starts clean", () => {
  it("204; the session and a second call answer 401; sign-in by phone and by e-mail fails; a reset sends nothing; sign-up again sees nothing old", async () => {
    const who = await richCustomer("10.30.0.2");
    await finish(who.order);
    await q("update core.accounts set email_verified_at = now() where id = $1", [who.id]); // SEC4: a proved e-mail signs in
    const other = sessionOf(
      await call("POST", "/v1/sessions", { body: { identifier: who.phone, password: PASSWORD } }),
    );
    expect(
      (await call("POST", "/v1/sessions", { body: { identifier: who.email, password: PASSWORD } }))
        .statusCode,
    ).toBe(201); // CONTROL: the e-mail signs in before
    const closed = await call("DELETE", "/v1/me", {
      cookie: who.cookie,
      body: { password: PASSWORD },
    });
    expect(closed.statusCode).toBe(204);
    // The sessions are destroyed in Redis right after the commit, before any request meets them (the stored status would refuse them anyway).
    expect(await redis.exists(sessionKeyOf(who.cookie), sessionKeyOf(other))).toBe(0);
    expect(await redis.scard(`sess-by:${who.id}`)).toBe(0);
    // Every session of the account ends, the one that asked and the one of another device.
    expect((await call("GET", "/v1/me", { cookie: who.cookie })).statusCode).toBe(401);
    expect((await call("GET", "/v1/me", { cookie: other })).statusCode).toBe(401);
    expect(
      (await call("DELETE", "/v1/me", { cookie: who.cookie, body: { password: PASSWORD } }))
        .statusCode,
    ).toBe(401); // a second call answers 401
    expect(
      (await call("POST", "/v1/sessions", { body: { identifier: who.phone, password: PASSWORD } }))
        .statusCode,
    ).toBe(401);
    expect(
      (await call("POST", "/v1/sessions", { body: { identifier: who.email, password: PASSWORD } }))
        .statusCode,
    ).toBe(401);
    // A reset code to the old phone: answered like any other, and the outbox row says `skip` (no phone, no code, nothing sent).
    const before = sms.sent.length;
    expect(
      (await call("POST", "/v1/phone-checks", { body: { phone: who.phone, purpose: "reset" } }))
        .statusCode,
    ).toBe(202);
    const resetRow = (
      await rows(
        "select payload from core.outbox where topic = 'sms.code' and processed_at is null order by created_at desc limit 1",
      )
    )[0]!;
    expect(resetRow.payload).toEqual({ kind: "code", purpose: "reset", skip: true });
    for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
    expect(sms.sent.length).toBe(before);
    // The same phone signs up again: a new account, with nothing of the old one.
    const again = await call("POST", "/v1/accounts", {
      body: {
        kind: "customer",
        name: "Autre Personne",
        phone: who.phone,
        phone_check_id: await proof(who.phone, "signUp"),
        password: PASSWORD,
        locale: "fr",
        terms_accepted: true,
      },
    });
    expect(again.statusCode).toBe(201);
    const fresh = sessionOf(again);
    expect((await call("GET", "/v1/me/addresses", { cookie: fresh })).json()).toEqual([]);
    expect((await call("GET", "/v1/me/recipients", { cookie: fresh })).json()).toEqual([]);
    expect((await call("GET", "/v1/orders", { cookie: fresh })).json().items ?? []).toEqual([]);
    expect(
      (await rows("select id from core.accounts where phone_e164 = $1", [who.phone]))[0]!.id,
    ).not.toBe(who.id);
    expect(
      (
        await rows(
          "select count(*)::int as n from gestion.audit_events where action = 'account.closed' and entity_id = $1 and details = '{}'::jsonb",
          [who.id],
        )
      )[0]!.n,
    ).toBe(1);
  });
});

describe("GH-23 S6 RV-18: after a close built through the real flows, no text or jsonb column holds the person's identity", () => {
  it("scans every text, varchar and jsonb column of core and gestion, every Redis key and value, and the captured logs", async () => {
    const logs: string[] = [];
    const capture = {
      log: (m: unknown) => logs.push(String(m)),
      error: (m: unknown) => logs.push(String(m)),
      warn: (m: unknown) => logs.push(String(m)),
      debug: (m: unknown) => logs.push(String(m)),
      verbose: (m: unknown) => logs.push(String(m)),
    };
    Logger.overrideLogger(capture as never);
    try {
      const who = await richCustomer("10.30.0.3", SIGNUP_NAME);
      await finish(who.order);
      // Sign-in, a failed one, a reset code and a phone proof: every flow that writes a phone or an e-mail somewhere.
      await call("POST", "/v1/sessions", {
        body: { identifier: who.email, password: "wrong password!" },
      });
      await call("POST", "/v1/phone-checks", { body: { phone: who.phone, purpose: "reset" } });
      for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
      expect(
        (await call("PATCH", "/v1/me", { body: { name: NAME }, cookie: who.cookie })).statusCode,
      ).toBe(200);
      // GH-24 B3: a claim written through the real route, signed with the person's name, then resolved by staff (the superuser stands in for
      // #44): a resolved claim does not block the close, and its messages are kept (G-26, PROVISIONAL).
      const code = (
        await rows("select tracking_number from core.orders where id = $1", [who.order])
      )[0]!.tracking_number as string;
      const claim = await call("POST", "/v1/tickets", {
        body: {
          order_code: code,
          category: "damage",
          // R801: found today (Tunis), by the real clock this flow runs on.
          found_on: new Date(Date.now() + 3_600_000).toISOString().slice(0, 10),
          message: `Colis abîmé. ${NAME}`,
        },
        cookie: who.cookie,
        key: randomUUID(),
      });
      expect(claim.statusCode, JSON.stringify(claim.json())).toBe(201);
      await q("update core.tickets set status = 'resolved', closed_at = now() where ref = $1", [
        claim.json().ref,
      ]);
      // CONTROL: before the close the identity is stored, so the empty scans below are not blind.
      expect(
        (await rows("select full_name, email from core.accounts where id = $1", [who.id]))[0],
      ).toEqual({ full_name: NAME, email: who.email });
      expect(
        (await call("DELETE", "/v1/me", { cookie: who.cookie, body: { password: PASSWORD } }))
          .statusCode,
      ).toBe(204);
      for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);

      // 1. The database. What the plan keeps is named: an order keeps its own names and addresses (Q1), nothing else.
      const hits = await identityScan(rows);
      const phoneDigits = who.phone.slice(-8);
      // The one documented exception (GH-24 B3, G-26 PROVISIONAL, lead's ruling 7589640587): the text of a claim message is business data
      // and is kept after the close. Nothing else holds the name.
      expect(await hits(NAME)).toEqual(["core.ticket_messages.body"]);
      // The second documented exception (INV1): the cahier's own test T37 (regles.md:257, "son identité disparaît et ses factures restent")
      // with R602 (an issued invoice never changes) keeps the buyer as written at issue, as the web layer already does (recette T37, mock
      // `buyerSnapshot` kept byte for byte). The name is the one the order's invoice was issued with; the phone is never written there.
      expect(await hits(SIGNUP_NAME)).toEqual(["gestion.invoices.buyer_name"]);
      expect(await hits(who.email)).toEqual([]);
      expect(await hits(SAVED.text)).toEqual([]);
      expect(await hits(SAVED_RECIPIENT.name)).toEqual([]);
      expect(await hits(SAVED_RECIPIENT.phone.slice(-8))).toEqual([]);
      expect(await hits(SAVED_RECIPIENT.address)).toEqual([]);
      // The sign-up phone: only the sender's phone of the kept order (Q1). The scan CAN see it, so the empty lists above are not a blind scan.
      expect(await hits(phoneDigits)).toEqual(["core.orders.sender_phone"]);
      expect(await hits("Destinataire Test")).toContain("core.recipients.name");
      // 2. Redis: no key and no value holds the phone, the e-mail or a name; every key built from the old phone or e-mail has a TTL.
      const keys = new Keys(AUTH_SECRET);
      const mine = new Set<string>();
      for (const purpose of ["signUp", "order", "reset"]) {
        const m = keys.mac("phone-check", `${who.phone}|${purpose}`);
        for (const prefix of ["pc:", "pcl:", "pcs:"]) mine.add(prefix + m);
      }
      for (const scope of ["login-day"])
        for (const subject of [`none|${who.phone}`, `none|${who.email}`])
          mine.add(`rl:${scope}:${keys.mac(scope, subject)}`);
      const all: string[] = [];
      let cursor = "0";
      do {
        const [next, batch] = await redis.scan(cursor, "COUNT", 500);
        cursor = next;
        all.push(...batch);
      } while (cursor !== "0");
      let present = 0;
      for (const key of all) {
        const dump = `${key} ${JSON.stringify(await redis.hgetall(key).catch(() => ({})))} ${await redis.get(key).catch(() => "")}`;
        for (const needle of [who.phone, phoneDigits, who.email, NAME, SAVED.text])
          expect([key, dump.includes(needle)]).toEqual([key, false]);
        const ttl = await redis.pttl(key);
        expect([key, ttl > 0]).toEqual([key, true]);
        if (mine.has(key)) present += 1;
      }
      expect(present).toBeGreaterThan(0);
      // 3. The captured logs.
      const text = logs.join("\n");
      for (const needle of [
        who.phone,
        phoneDigits,
        who.email,
        NAME,
        SAVED.text,
        SAVED_RECIPIENT.name,
      ])
        expect([needle, text.includes(needle)]).toEqual([needle, false]);
    } finally {
      Logger.overrideLogger(false as never);
    }
  });
});

describe("GH-23 B1: a close in flight and a writer of the account (two connections): exactly one wins, the loser leaves nothing", () => {
  const holdClose = async (
    userId: string,
  ): Promise<{ commit: () => Promise<void>; end: () => Promise<void> }> => {
    const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await c.connect();
    await c.query("begin");
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true), set_config('app.role', 'individual', true)",
      [userId],
    );
    expect((await c.query("select core.close_account() as r")).rows[0].r).toBe("closed");
    return { commit: async () => void (await c.query("commit")), end: () => c.end() };
  };
  const settles = async (p: Promise<unknown>, ms = 600): Promise<boolean> => {
    let done = false;
    void p.then(
      () => (done = true),
      () => (done = true),
    );
    await new Promise((r) => setTimeout(r, ms));
    return done;
  };

  it("an order: the create waits for the close, then answers 403, and no order, address or recipient is left", async () => {
    ip = "10.30.1.1";
    const who = await customer();
    const body = orderBody(await newQuote(), who);
    const held = await holdClose(who.id);
    const answer = place(who, body);
    expect(await settles(answer)).toBe(false); // it waits: the close holds the account row
    await held.commit();
    const res = await answer;
    expect(res.statusCode).toBe(403);
    await held.end();
    expect(
      (await rows("select count(*)::int as n from core.orders where created_by = $1", [who.id]))[0]!
        .n,
    ).toBe(0);
    expect(
      (
        await rows(
          "select count(*)::int as n from core.addresses where owner_account_id = $1 and line is not null",
          [who.id],
        )
      )[0]!.n,
    ).toBe(0);
    expect(
      (
        await rows(
          "select count(*)::int as n from core.recipients where owner_account_id = $1 and name is not null",
          [who.id],
        )
      )[0]!.n,
    ).toBe(0);
  });

  it("updateMe: the name does not come back on a closed account (403, and no 500 from the CHECK)", async () => {
    ip = "10.30.1.2";
    const who = await customer();
    const held = await holdClose(who.id);
    const answer = call("PATCH", "/v1/me", { body: { name: "Revenu" }, cookie: who.cookie });
    expect(await settles(answer)).toBe(false);
    await held.commit();
    expect((await answer).statusCode).toBe(403);
    await held.end();
    expect(
      (await rows("select full_name from core.accounts where id = $1", [who.id]))[0]!.full_name,
    ).toBeNull();
  });

  it("the address book and the saved recipients: a write waits, then answers 403 and writes nothing", async () => {
    ip = "10.30.1.3";
    const who = await customer();
    const held = await holdClose(who.id);
    const a = call("POST", "/v1/me/addresses", { body: SAVED, cookie: who.cookie });
    const r = call("POST", "/v1/me/recipients", { body: SAVED_RECIPIENT, cookie: who.cookie });
    expect(await settles(a)).toBe(false);
    expect(await settles(r, 100)).toBe(false);
    await held.commit();
    expect([(await a).statusCode, (await r).statusCode]).toEqual([403, 403]);
    await held.end();
    expect(
      (
        await rows(
          "select count(*)::int as n from core.addresses where owner_account_id = $1 and line is not null",
          [who.id],
        )
      )[0]!.n,
    ).toBe(0);
  });

  it("the other order of arrival: a writer in flight makes the close wait, and the saved row it wrote is erased by the close", async () => {
    ip = "10.30.1.4";
    const who = await customer();
    const w = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await w.connect();
    try {
      await w.query("begin");
      await w.query(
        "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true), set_config('app.role', 'individual', true)",
        [who.id],
      );
      await w.query("select status from core.accounts where id = $1 for share", [who.id]);
      const closing = call("DELETE", "/v1/me", {
        cookie: who.cookie,
        body: { password: PASSWORD },
      });
      expect(await settles(closing)).toBe(false);
      await w.query(
        "insert into core.addresses (owner_account_id, line) values ($1, 'Adresse en vol 12') returning id",
        [who.id],
      );
      await w.query("commit");
      expect((await closing).statusCode).toBe(204);
    } finally {
      await w.end();
    }
    expect(
      (await rows("select count(*)::int as n from core.addresses where line ilike '%en vol%'"))[0]!
        .n,
    ).toBe(0);
  });
});
