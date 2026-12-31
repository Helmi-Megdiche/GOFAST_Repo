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
    expect(
      [r.pickup_archived, r.delivery_archived, r.recipient_archived].map((v) => v !== null),
    ).toEqual([true, true, true]);
    expect(
      (
        await q(
          "select count(*)::int as n from core.addresses where owner_account_id = $1 and archived_at is null",
          [who.id],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await q(
          "select count(*)::int as n from core.recipients where owner_account_id = $1 and archived_at is null",
          [who.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it("with save: the order keeps its own archived rows, and the saved recipient and its address are other rows, not archived", async () => {
    ip = "10.22.1.2";
    const who = await customer();
    const body = orderBody(await newQuote(), who);
    const res = await place(who, {
      ...body,
      recipient: {
        ...body.recipient,
        save: true,
        address: { ...body.recipient.address, landmark: "Près de la mosquée" },
      },
    });
    expect(res.statusCode).toBe(201);
    const r = await rowsOf(res.json().id);
    expect(
      [r.pickup_archived, r.delivery_archived, r.recipient_archived].map((v) => v !== null),
    ).toEqual([true, true, true]);
    const saved = (
      await q(
        `select r.id, r.name, r.phone_e164, r.locale, r.address_id, a.line, a.landmark, a.zone_id, a.archived_at as address_archived
           from core.recipients r join core.addresses a on a.id = r.address_id
          where r.owner_account_id = $1 and r.archived_at is null`,
        [who.id],
      )
    ).rows;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      name: "Destinataire Test",
      phone_e164: "+21620999001",
      locale: "ar",
      line: "34 Avenue Confidentielle",
      landmark: "Près de la mosquée",
      // CMD-02: the saved copy keeps the délégation of the order
      zone_id: ZONES.bravo,
      address_archived: null,
    });
    // CMD-02: the saved copy keeps the pin of the order
    expect((await call("GET", "/v1/me/recipients", { cookie: who.cookie })).json()[0].pin).toEqual({
      x: 10.15,
      y: 36.05,
    });
    expect([saved[0].id, saved[0].address_id]).not.toContain(r.recipient_id);
    expect(saved[0].address_id).not.toBe(r.delivery_address_id);
    expect(
      (
        await q(
          "select count(*)::int as n from core.addresses where owner_account_id = $1 and archived_at is null",
          [who.id],
        )
      ).rows[0].n,
    ).toBe(1);
    // CMD-02 R209: the text changed after the pin, the saved copy has none
    const again = orderBody(await newQuote(), who);
    const other = await place(who, {
      ...again,
      recipient: { ...again.recipient, name: "Autre Test", save: true, save_pin: false },
    });
    expect(other.statusCode).toBe(201);
    const book = (await call("GET", "/v1/me/recipients", { cookie: who.cookie })).json();
    expect(book.find((row: { name: string }) => row.name === "Autre Test").pin).toBeNull();
  });
});

// ---- the routes ---------------------------------------------------------------------------------------------------------------

const AD = "/v1/me/addresses";
const RC = "/v1/me/recipients";
const addr = (over: Record<string, unknown> = {}) => ({
  label: "Maison",
  text: "12 Rue des Jasmins",
  landmark: "près du café",
  ...over,
});
const rec = (over: Record<string, unknown> = {}) => ({
  name: "Amine Test",
  phone: "+21620111222",
  address: "5 Avenue de la Liberté",
  landmark: "2e étage",
  locale: "ar",
  ...over,
});
const merchant = () => customer(true, "merchant");
const addressRows = async (owner: string, column = "owner_account_id") =>
  (
    await q(
      `select id, label, line, landmark, archived_at from core.addresses where ${column} = $1 order by created_at, id`,
      [owner],
    )
  ).rows;

describe("GH-122 ESP-02: /v1/me/addresses", () => {
  it("creates, lists, replaces and deletes a saved address; deleting again answers 204; an unknown id answers 404", async () => {
    ip = "10.22.2.1";
    const who = await customer();
    const created = await call("POST", AD, { cookie: who.cookie, body: addr() });
    expect(created.statusCode).toBe(201);
    const a = created.json();
    expect(a).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      label: "Maison",
      text: "12 Rue des Jasmins",
      landmark: "près du café",
      pin: null,
      zone_id: null,
    });
    expect((await call("GET", AD, { cookie: who.cookie })).json()).toEqual([a]);
    // POST with no zone and no pin keeps the text only (R201), and the row belongs to the person, not to a company
    expect(
      (
        await q(
          "select zone_id, location, owner_account_id, owner_company_id from core.addresses where id = $1",
          [a.id],
        )
      ).rows[0],
    ).toEqual({ zone_id: null, location: null, owner_account_id: who.id, owner_company_id: null });
    const patched = await call("PATCH", `${AD}/${a.id}`, {
      cookie: who.cookie,
      body: addr({ label: "Bureau", text: "3 Rue Neuve", landmark: undefined }),
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toEqual({
      id: a.id,
      label: "Bureau",
      text: "3 Rue Neuve",
      landmark: "",
      pin: null,
      zone_id: null,
    });
    expect((await call("DELETE", `${AD}/${a.id}`, { cookie: who.cookie })).statusCode).toBe(204);
    expect((await call("DELETE", `${AD}/${a.id}`, { cookie: who.cookie })).statusCode).toBe(204);
    expect((await call("GET", AD, { cookie: who.cookie })).json()).toEqual([]);
    // deleted: nothing can edit it any more, and the row is still there (archived), not removed
    expect(
      (await call("PATCH", `${AD}/${a.id}`, { cookie: who.cookie, body: addr() })).statusCode,
    ).toBe(404);
    expect(
      (await q("select archived_at from core.addresses where id = $1", [a.id])).rows[0].archived_at,
    ).not.toBeNull();
    expect((await call("DELETE", `${AD}/${randomUUID()}`, { cookie: who.cookie })).statusCode).toBe(
      404,
    );
  });

  it("answers 400 for a blank label or text (spaces only), 401 without a session, and writes nothing", async () => {
    ip = "10.22.2.2";
    const who = await customer();
    const bad = await call("POST", AD, { cookie: who.cookie, body: addr({ text: "   " }) });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.fields).toEqual([{ name: "text", reason: "minLength" }]);
    expect((await call("GET", AD)).statusCode).toBe(401);
    expect(await addressRows(who.id)).toEqual([]);
  });

  it("a merchant's rows belong to the company, not to the account", async () => {
    ip = "10.22.2.3";
    const who = await merchant();
    const a = (await call("POST", AD, { cookie: who.cookie, body: addr() })).json();
    const company = (
      await q("select company_id from core.company_members where account_id = $1", [who.id])
    ).rows[0].company_id as string;
    expect(
      (
        await q("select owner_account_id, owner_company_id from core.addresses where id = $1", [
          a.id,
        ])
      ).rows[0],
    ).toEqual({ owner_account_id: null, owner_company_id: company });
    expect((await call("GET", AD, { cookie: who.cookie })).json()).toEqual([a]);
  });
});

describe("GH-122 ESP-02: /v1/me/recipients", () => {
  it("creates a recipient with its OWN address row, lists it, replaces it keeping the locale when omitted, and deletes both rows", async () => {
    ip = "10.22.3.1";
    const who = await customer();
    const created = await call("POST", RC, { cookie: who.cookie, body: rec() });
    expect(created.statusCode).toBe(201);
    const r = created.json();
    expect(r).toEqual({
      id: expect.any(String),
      name: "Amine Test",
      phone: "+21620111222",
      address: "5 Avenue de la Liberté",
      landmark: "2e étage",
      locale: "ar",
      pin: null,
      zone_id: null,
    });
    const stored = (
      await q(
        "select r.address_id, a.line, a.zone_id, a.archived_at from core.recipients r join core.addresses a on a.id = r.address_id where r.id = $1",
        [r.id],
      )
    ).rows[0];
    expect(stored).toMatchObject({
      line: "5 Avenue de la Liberté",
      zone_id: null,
      archived_at: null,
    });
    expect((await call("GET", RC, { cookie: who.cookie })).json()).toEqual([r]);
    // the address of a recipient is not an address of the book: it is not listed, and the book cannot edit or delete it
    expect((await call("GET", AD, { cookie: who.cookie })).json()).toEqual([]);
    expect(
      (await call("PATCH", `${AD}/${stored.address_id}`, { cookie: who.cookie, body: addr() }))
        .statusCode,
    ).toBe(404);
    expect(
      (await call("DELETE", `${AD}/${stored.address_id}`, { cookie: who.cookie })).statusCode,
    ).toBe(404);
    expect(
      (await q("select line from core.addresses where id = $1", [stored.address_id])).rows[0].line,
    ).toBe("5 Avenue de la Liberté");

    const patched = await call("PATCH", `${RC}/${r.id}`, {
      cookie: who.cookie,
      body: rec({ name: "Amine Nouveau", address: "9 Rue Neuve", landmark: "", locale: undefined }),
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toEqual({
      id: r.id,
      name: "Amine Nouveau",
      phone: "+21620111222",
      address: "9 Rue Neuve",
      landmark: "",
      locale: "ar",
      pin: null,
      zone_id: null,
    });

    expect((await call("DELETE", `${RC}/${r.id}`, { cookie: who.cookie })).statusCode).toBe(204);
    expect((await call("DELETE", `${RC}/${r.id}`, { cookie: who.cookie })).statusCode).toBe(204);
    expect((await call("GET", RC, { cookie: who.cookie })).json()).toEqual([]);
    expect(
      (await q("select archived_at from core.addresses where id = $1", [stored.address_id])).rows[0]
        .archived_at,
    ).not.toBeNull();
    expect(
      (await call("PATCH", `${RC}/${r.id}`, { cookie: who.cookie, body: rec() })).statusCode,
    ).toBe(404);
    expect((await call("DELETE", `${RC}/${randomUUID()}`, { cookie: who.cookie })).statusCode).toBe(
      404,
    );
  });

  it("an omitted locale is fr on create; a phone that is not +216 and 8 digits, or a blank name or address, is 400", async () => {
    ip = "10.22.3.2";
    const who = await customer();
    expect(
      (await call("POST", RC, { cookie: who.cookie, body: rec({ locale: undefined }) })).json()
        .locale,
    ).toBe("fr");
    for (const [over, field] of [
      [{ name: "  " }, "name"],
      [{ address: "\t" }, "address"],
      [{ phone: "+21620" }, "phone"],
    ] as const) {
      const res = await call("POST", RC, { cookie: who.cookie, body: rec(over) });
      expect([
        field,
        res.statusCode,
        res.json().error.fields.map((f: { name: string }) => f.name),
      ]).toEqual([field, 400, [field]]);
    }
    expect((await call("GET", RC, { cookie: who.cookie })).json()).toHaveLength(1);
  });
});

describe("GH-122 rights (own data, else 404) RV-24: nobody reads or changes the rows of another owner, and an order is never changed by the book", () => {
  it("A cannot read, change or delete B's address or recipient: lists exclude, PATCH and DELETE are 404, rows unchanged (person, person)", async () => {
    ip = "10.22.4.1";
    const [a, b] = [await customer(), await customer()];
    const theirsA = (
      await call("POST", AD, { cookie: b.cookie, body: addr({ label: "B" }) })
    ).json();
    const theirsR = (
      await call("POST", RC, { cookie: b.cookie, body: rec({ name: "Dest B" }) })
    ).json();
    for (const who of [a]) {
      expect((await call("GET", AD, { cookie: who.cookie })).json()).toEqual([]);
      expect((await call("GET", RC, { cookie: who.cookie })).json()).toEqual([]);
      expect(
        (
          await call("PATCH", `${AD}/${theirsA.id}`, {
            cookie: who.cookie,
            body: addr({ label: "pris" }),
          })
        ).statusCode,
      ).toBe(404);
      expect((await call("DELETE", `${AD}/${theirsA.id}`, { cookie: who.cookie })).statusCode).toBe(
        404,
      );
      expect(
        (
          await call("PATCH", `${RC}/${theirsR.id}`, {
            cookie: who.cookie,
            body: rec({ name: "pris" }),
          })
        ).statusCode,
      ).toBe(404);
      expect((await call("DELETE", `${RC}/${theirsR.id}`, { cookie: who.cookie })).statusCode).toBe(
        404,
      );
    }
    expect((await call("GET", AD, { cookie: b.cookie })).json()).toEqual([theirsA]);
    expect((await call("GET", RC, { cookie: b.cookie })).json()).toEqual([theirsR]);
  });

  it("the same between two companies, and between a person and a company", async () => {
    ip = "10.22.4.2";
    const [m1, m2, p] = [await merchant(), await merchant(), await customer()];
    const mine = (await call("POST", AD, { cookie: m1.cookie, body: addr() })).json();
    const rcp = (await call("POST", RC, { cookie: m1.cookie, body: rec() })).json();
    for (const other of [m2, p]) {
      expect(
        (
          await call("PATCH", `${AD}/${mine.id}`, {
            cookie: other.cookie,
            body: addr({ label: "pris" }),
          })
        ).statusCode,
      ).toBe(404);
      expect((await call("DELETE", `${AD}/${mine.id}`, { cookie: other.cookie })).statusCode).toBe(
        404,
      );
      expect(
        (
          await call("PATCH", `${RC}/${rcp.id}`, {
            cookie: other.cookie,
            body: rec({ name: "pris" }),
          })
        ).statusCode,
      ).toBe(404);
      expect((await call("DELETE", `${RC}/${rcp.id}`, { cookie: other.cookie })).statusCode).toBe(
        404,
      );
      expect((await call("GET", AD, { cookie: other.cookie })).json()).toEqual([]);
    }
    expect((await call("GET", AD, { cookie: m1.cookie })).json()).toEqual([mine]);
    expect((await call("GET", RC, { cookie: m1.cookie })).json()).toEqual([rcp]);
  });

  it("an order, with or without save, is read exactly as before after its saved copy is edited and deleted; the list never shows an order's rows", async () => {
    ip = "10.22.4.3";
    const who = await customer();
    const body = orderBody(await newQuote(), who);
    const withSave = await place(who, { ...body, recipient: { ...body.recipient, save: true } });
    const without = await place(who, orderBody(await newQuote(), who));
    expect([withSave.statusCode, without.statusCode]).toEqual([201, 201]);
    // the lists show the one saved recipient and nothing else: no pickup address, no delivery address of an order
    expect((await call("GET", AD, { cookie: who.cookie })).json()).toEqual([]);
    const saved = (await call("GET", RC, { cookie: who.cookie })).json();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      name: "Destinataire Test",
      address: "34 Avenue Confidentielle",
    });
    const read = async () => [
      (await call("GET", `/v1/orders/${withSave.json().id}`, { cookie: who.cookie })).json(),
      (await call("GET", `/v1/orders/${without.json().id}`, { cookie: who.cookie })).json(),
    ];
    const before = await read();
    expect(
      (
        await call("PATCH", `${RC}/${saved[0].id}`, {
          cookie: who.cookie,
          body: rec({ name: "Autre Nom", phone: "+21620999777", address: "Ailleurs" }),
        })
      ).statusCode,
    ).toBe(200);
    expect(await read()).toEqual(before);
    expect((await call("DELETE", `${RC}/${saved[0].id}`, { cookie: who.cookie })).statusCode).toBe(
      204,
    );
    expect(await read()).toEqual(before);
    expect(before[0].recipient).toMatchObject({
      name: "Destinataire Test",
      phone: "+21620999001",
      address: "34 Avenue Confidentielle",
    });
  });
});

describe("GH-122 RV-17 (decided, Q3): every member of a company edits the company's rows; another company gets 404", () => {
  it("member A creates, member B lists, edits and deletes it (addresses and recipients); a third company sees nothing", async () => {
    ip = "10.22.6.1";
    const [a, b, other] = [await merchant(), await merchant(), await merchant()];
    // B joins A's company, then signs in again: the session carries the company at sign-in
    const company = (
      await q("select company_id from core.company_members where account_id = $1", [a.id])
    ).rows[0].company_id as string;
    await q("update core.company_members set company_id = $1 where account_id = $2", [
      company,
      b.id,
    ]);
    const login = await call("POST", "/v1/sessions", {
      body: { identifier: b.phone, password: PASSWORD },
    });
    expect(login.statusCode).toBe(201);
    const member = { cookie: sessionOf(login) };

    const address = (
      await call("POST", AD, { cookie: a.cookie, body: addr({ label: "Dépôt" }) })
    ).json();
    const recipient = (
      await call("POST", RC, { cookie: a.cookie, body: rec({ name: "Dest Société" }) })
    ).json();
    expect((await call("GET", AD, { cookie: member.cookie })).json()).toEqual([address]);
    expect((await call("GET", RC, { cookie: member.cookie })).json()).toEqual([recipient]);
    const edited = await call("PATCH", `${AD}/${address.id}`, {
      cookie: member.cookie,
      body: addr({ label: "Changé par B" }),
    });
    expect(edited.statusCode).toBe(200);
    expect((await call("GET", AD, { cookie: a.cookie })).json()).toEqual([edited.json()]);
    expect(
      (
        await call("PATCH", `${RC}/${recipient.id}`, {
          cookie: member.cookie,
          body: rec({ name: "Changé par B" }),
        })
      ).json().name,
    ).toBe("Changé par B");

    // a company that is not theirs: 404 everywhere, and nothing changes
    for (const [route, id] of [
      [AD, address.id],
      [RC, recipient.id],
    ] as const) {
      expect(
        (
          await call("PATCH", `${route}/${id}`, {
            cookie: other.cookie,
            body: route === AD ? addr({ label: "pris" }) : rec({ name: "pris" }),
          })
        ).statusCode,
      ).toBe(404);
      expect((await call("DELETE", `${route}/${id}`, { cookie: other.cookie })).statusCode).toBe(
        404,
      );
      expect((await call("GET", route, { cookie: other.cookie })).json()).toEqual([]);
    }
    expect(
      (await call("DELETE", `${AD}/${address.id}`, { cookie: member.cookie })).statusCode,
    ).toBe(204);
    expect(
      (await call("DELETE", `${RC}/${recipient.id}`, { cookie: member.cookie })).statusCode,
    ).toBe(204);
    expect((await call("GET", AD, { cookie: a.cookie })).json()).toEqual([]);
    expect((await call("GET", RC, { cookie: a.cookie })).json()).toEqual([]);
  });
});

describe("GH-122 S4: pickup points and billing addresses of a company are not in the book", () => {
  it.each([
    [
      "a pickup point",
      (id: string) => q("update core.addresses set is_pickup_point = true where id = $1", [id]),
    ],
    [
      "the billing address",
      async (id: string) =>
        q(
          "update core.companies set billing_address_id = $1 where id = (select owner_company_id from core.addresses where id = $1)",
          [id],
        ),
    ],
  ] as const)(
    "%s is not listed and the book cannot edit or delete it (404), the row stays as it was",
    async (_name, mark) => {
      ip = "10.22.6.2";
      const who = await merchant();
      const a = (
        await call("POST", AD, { cookie: who.cookie, body: addr({ label: "Réservée" }) })
      ).json();
      const plain = (
        await call("POST", AD, { cookie: who.cookie, body: addr({ label: "Ordinaire" }) })
      ).json();
      await mark(a.id);
      expect((await call("GET", AD, { cookie: who.cookie })).json()).toEqual([plain]);
      expect(
        (
          await call("PATCH", `${AD}/${a.id}`, {
            cookie: who.cookie,
            body: addr({ label: "pris" }),
          })
        ).statusCode,
      ).toBe(404);
      expect((await call("DELETE", `${AD}/${a.id}`, { cookie: who.cookie })).statusCode).toBe(404);
      expect(
        (await q("select label, archived_at from core.addresses where id = $1", [a.id])).rows[0],
      ).toEqual({ label: "Réservée", archived_at: null });
    },
  );
});

describe("GH-122 review: a recipient with no address row is not editable and nothing is committed", () => {
  it("PATCH answers 404 and the name and phone it was given are NOT written (the whole transaction rolls back)", async () => {
    ip = "10.22.6.3";
    const who = await customer();
    const id = (
      await q(
        "insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Sans adresse', '+21620000077', null) returning id",
        [who.id],
      )
    ).rows[0].id as string;
    const res = await call("PATCH", `${RC}/${id}`, {
      cookie: who.cookie,
      body: rec({ name: "Nom écrit à tort" }),
    });
    expect(res.statusCode).toBe(404);
    expect(
      (await q("select name, phone_e164 from core.recipients where id = $1", [id])).rows[0],
    ).toEqual({ name: "Sans adresse", phone_e164: "+21620000077" });
  });
});

describe("GH-122 RV-19 RV-20: a closed account writes nothing", () => {
  it("is refused and leaves the book as it was (the session layer answers 401 first; the service's own 403 is in me.service.test.ts)", async () => {
    ip = "10.22.5.1";
    const who = await customer();
    const a = (await call("POST", AD, { cookie: who.cookie, body: addr() })).json();
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null where id = $1",
      [who.id],
    );
    for (const res of [
      await call("PATCH", `${AD}/${a.id}`, { cookie: who.cookie, body: addr({ label: "pris" }) }),
      await call("POST", AD, { cookie: who.cookie, body: addr() }),
      await call("DELETE", `${AD}/${a.id}`, { cookie: who.cookie }),
    ])
      expect(res.statusCode).toBe(401);
    expect((await addressRows(who.id)).map((r) => [r.label, r.archived_at])).toEqual([
      ["Maison", null],
    ]);
  });
});

describe("GH-122 RV-22: a NUL character is a 400 on every text field, and nothing is written", () => {
  it("POST and PATCH of an address, POST and PATCH of a recipient (Schemathesis found it: 22021 was a 500)", async () => {
    ip = "10.22.7.1";
    const who = await customer();
    const NUL = "a\u0000b";
    const a = (await call("POST", AD, { cookie: who.cookie, body: addr() })).json();
    const r = (await call("POST", RC, { cookie: who.cookie, body: rec() })).json();
    const cases: Array<[string, Promise<Res>, string]> = [
      [
        "POST address landmark",
        call("POST", AD, { cookie: who.cookie, body: addr({ landmark: NUL }) }),
        "landmark",
      ],
      [
        "PATCH address label",
        call("PATCH", `${AD}/${a.id}`, { cookie: who.cookie, body: addr({ label: NUL }) }),
        "label",
      ],
      [
        "POST recipient name",
        call("POST", RC, { cookie: who.cookie, body: rec({ name: NUL }) }),
        "name",
      ],
      [
        "PATCH recipient address",
        call("PATCH", `${RC}/${r.id}`, { cookie: who.cookie, body: rec({ address: NUL }) }),
        "address",
      ],
    ];
    for (const [name, pending, field] of cases) {
      const res = await pending;
      expect([name, res.statusCode, res.json().error.fields]).toEqual([
        name,
        400,
        [{ name: field, reason: "invalid" }],
      ]);
    }
    expect((await call("GET", AD, { cookie: who.cookie })).json()).toEqual([a]);
    expect((await call("GET", RC, { cookie: who.cookie })).json()).toEqual([r]);
  });
});

describe("GH-122 RV-22: a database refusal never reaches the client with its constraint name", () => {
  it("a CHECK that fails on insert answers 500 INTERNAL_ERROR with a trace id and nothing of the constraint, and writes nothing", async () => {
    ip = "10.22.6.1";
    const who = await customer();
    await q(
      "alter table core.addresses add constraint zz_never_boom check (line <> 'boom') not valid",
    );
    try {
      const res = await call("POST", AD, { cookie: who.cookie, body: addr({ text: "boom" }) });
      expect(res.statusCode).toBe(500);
      expect(JSON.stringify(res.json())).not.toMatch(
        /zz_never_boom|violates|check constraint|core\.addresses|boom/i,
      );
      expect(res.json().error.code).toBe("INTERNAL_ERROR");
      expect(await addressRows(who.id)).toEqual([]);
    } finally {
      await q("alter table core.addresses drop constraint zz_never_boom");
    }
  });
});

describe("CMD-02: a saved address and a saved recipient keep their map pin", () => {
  const PIN = { x: 10.123456, y: 36.654321 };
  const OTHER = { x: 10.000001, y: 36.999999 };
  const kinds = [
    ["address", AD, addr, "text"],
    ["recipient", RC, rec, "address"],
  ] as const;

  it.each(kinds)(
    "CMD-02 %s: round trip to 6 decimals; omitted keeps it only with the same text, null removes it, a value replaces it",
    async (kind, url, make, line) => {
      ip = kind === "address" ? "10.22.7.1" : "10.22.7.2";
      const who = await customer();
      const created = await call("POST", url, { cookie: who.cookie, body: make({ pin: PIN }) });
      expect(created.statusCode).toBe(201);
      expect(created.json().pin).toEqual(PIN);
      const id = created.json().id as string;
      const list = async () => (await call("GET", url, { cookie: who.cookie })).json()[0].pin;
      const patch = async (over: Record<string, unknown>) => {
        const res = await call("PATCH", `${url}/${id}`, { cookie: who.cookie, body: make(over) });
        expect(res.statusCode).toBe(200);
        expect(await list()).toEqual(res.json().pin);
        return res.json().pin;
      };
      expect(await list()).toEqual(PIN);
      // omitted, same text once trimmed (the landmark may change): kept
      expect(await patch({ [line]: `  ${make()[line as never]} `, landmark: "autre" })).toEqual(
        PIN,
      );
      expect(await patch({ pin: OTHER })).toEqual(OTHER);
      expect(await patch({ pin: null })).toBeNull();
      expect(await patch({ pin: PIN, [line]: "7 Rue Changée" })).toEqual(PIN);
      // omitted with another text: the pin of another street is never kept (R209)
      expect(await patch({ [line]: "8 Rue Ailleurs" })).toBeNull();
      expect(await patch({ [line]: "8 Rue Ailleurs" })).toBeNull();
    },
  );

  it.each(kinds)(
    "CMD-02 %s: the délégation is chosen, kept with the same text, else taken from the pin",
    async (kind, url, make, line) => {
      ip = kind === "address" ? "10.22.7.5" : "10.22.7.6";
      const who = await customer();
      const inAlpha = { x: 10.05, y: 36.05 };
      const created = await call("POST", url, {
        cookie: who.cookie,
        body: make({ zone_id: ZONES.bravo }),
      });
      expect(created.statusCode, JSON.stringify(created.json())).toBe(201);
      expect(created.json().zone_id).toBe(ZONES.bravo);
      const id = created.json().id as string;
      const patch = async (over: Record<string, unknown>) => {
        const res = await call("PATCH", `${url}/${id}`, { cookie: who.cookie, body: make(over) });
        expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
        const [row] = (await call("GET", url, { cookie: who.cookie })).json();
        expect(row.zone_id).toBe(res.json().zone_id);
        return res.json().zone_id;
      };
      expect(await patch({ landmark: "autre" })).toBe(ZONES.bravo);
      expect(await patch({ [line]: "7 Rue Changée" })).toBeNull();
      expect(await patch({ [line]: "8 Rue Ailleurs", pin: inAlpha })).toBe(ZONES.alpha);
      expect(await patch({ [line]: "8 Rue Ailleurs", zone_id: null })).toBeNull();
      const bad = await call("PATCH", `${url}/${id}`, {
        cookie: who.cookie,
        body: make({ zone_id: randomUUID() }),
      });
      expect([bad.statusCode, bad.json().error.fields]).toEqual([
        422,
        [{ name: "zone_id", reason: "outOfZone" }],
      ]);
    },
  );

  it.each(kinds)(
    "CMD-02 %s: another account's row answers 404 and its pin does not move",
    async (kind, url, make) => {
      ip = kind === "address" ? "10.22.7.3" : "10.22.7.4";
      const owner = await customer();
      const id = (
        await call("POST", url, { cookie: owner.cookie, body: make({ pin: PIN }) })
      ).json().id as string;
      const thief = await customer();
      for (const body of [make({ pin: OTHER }), make({ pin: null })])
        expect(
          (await call("PATCH", `${url}/${id}`, { cookie: thief.cookie, body })).statusCode,
        ).toBe(404);
      expect((await call("GET", url, { cookie: owner.cookie })).json()[0].pin).toEqual(PIN);
      expect((await call("GET", url, { cookie: thief.cookie })).json()).toEqual([]);
    },
  );
});
