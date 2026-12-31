/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { SmsSender } from "../auth/sms.ts";
import { accountingOptions } from "../accounting/wiring.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { meOptions } from "../me/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { nextCodeMinute, startRedis, startTestDb, type TestDb } from "./harness.ts";
import { addPriceList } from "./price-grid.ts";

// CMD-10, R204, R205, R206 (XA2, provisional): the promo codes over HTTP, against a real database and Redis. All data is fake.

const ORIGIN = "https://gofast.example";

/** The clock of the app: a fixed instant, moved by the tests that need a date. Nothing here reads the wall clock for a rule. */
const NOON = Date.parse("2030-03-10T12:00:00Z");
let clock = NOON;
const now = () => new Date(clock);
beforeEach(() => {
  clock = NOON;
});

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
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) => (await q(text, values)).rows as any[];
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };
const PIN = { from: { x: 10.05, y: 36.05 }, to: { x: 10.15, y: 36.05 } };

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [ZONES.alpha, ZONES.bravo],
  );
  await q(
    "update core.pricing_settings set weight_included_g = 2000, weight_per_kg_millimes = 1000, fragile_fee_millimes = 700",
  );
  // Standard: base 8 000, packaging 2 000, distance 500.
  await addPriceList(
    q,
    [
      { service: "standard", millimes: 8000 },
      { service: "standard", millimes: 2000, packaging: true },
    ],
    { distanceMillimes: 500 },
  );
  const deps = {
    db: appDb,
    redis,
    authSecret: "s".repeat(40),
    totpKey: Buffer.alloc(32, 6),
    now,
  };
  const auth = authOptions(
    { nodeEnv: "test", allowedOrigins: [ORIGIN] },
    { ...deps, now: undefined },
  );
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, guest: auth.csrf }),
    merchantsOptions(deps),
    dispatchOptions(deps),
    invoicesOptions(deps),
    meOptions(deps),
    accountingOptions({ db: appDb }),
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
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Json = Record<string, any>;
type Who = { id: string; cookie: string; phone: string; company?: string };
let ipSeq = 0;
const nextIp = () => `10.91.${Math.floor((ipSeq += 1) / 250)}.${ipSeq % 250}`;
const call = async (
  method: "GET" | "POST" | "PATCH",
  url: string,
  opts: { body?: unknown; who?: Who; key?: string; ip?: string } = {},
): Promise<{ status: number; body: Json }> => {
  const res = await app.inject({
    method,
    url,
    remoteAddress: opts.ip ?? nextIp(),
    payload: opts.body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(opts.who ? { cookie: `session=${opts.who.cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": opts.key ?? randomUUID() } : {}),
    },
  });
  return { status: res.statusCode, body: res.json() as Json };
};
const ok = (r: { status: number; body: Json }, status = 200) => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const refusal = (r: { status: number; body: Json }) => [
  r.status,
  r.body.error?.code,
  (r.body.error?.fields ?? []).map((f: Json) => `${f.name}:${f.reason}`),
];
const INVALID = [422, "RULE_REFUSED", ["promo_code:promoInvalid"]];

let phoneSeq = 0;
const nextPhone = () => `+2162288${String(1000 + (phoneSeq += 1))}`;
async function person(role: string): Promise<Who> {
  const customer = role === "individual" || role === "merchant";
  const phone = nextPhone();
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ($1, $2, 'Test Promo', $3, ${customer ? "now()" : "null"}) returning id`,
      [role === "merchant" ? "merchant" : customer ? "customer" : "staff", role, phone],
    )
  ).rows[0]!.id as string;
  let company: string | undefined;
  if (role === "merchant") {
    company = (
      await q("insert into core.companies (legal_name) values ('Boutique Test Promo') returning id")
    ).rows[0]!.id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0]!.v as string;
  return {
    id,
    phone,
    company,
    cookie: await new SessionStore(redis).create(id, !customer, validFrom),
  };
}

let ops: Who;
let admin: Who;
let mgmt: Who;
let agent: Who;
let accountant: Who;
let logistics: Who;
beforeAll(async () => {
  ops = await person("operations");
  admin = await person("admin");
  mgmt = await person("management");
  agent = await person("agent");
  accountant = await person("accountant");
  logistics = await person("logistics");
});

let codeSeq = 0;
const newCode = () => `TEST-${1000 + (codeSeq += 1)}`;
const terms = (over: Json = {}) => ({
  code: newCode(),
  kind: "percent",
  percent: 10,
  max_discount_millimes: 50_000,
  starts_on: "2030-03-10",
  ends_on: "2030-12-31",
  max_uses: 100,
  max_uses_per_customer: 100,
  ...over,
});
const amountTerms = (amount: number, over: Json = {}) => {
  const body: Json = { ...terms(), kind: "amount", amount_millimes: amount, ...over };
  delete body.percent;
  delete body.max_discount_millimes;
  return body;
};
const prepare = (body: Json, who = ops) => call("POST", "/v1/promo-codes", { who, body });
const approve = (id: string, who = mgmt) => call("POST", `/v1/promo-codes/${id}/approve`, { who });
const stop = (id: string, who = ops) => call("POST", `/v1/promo-codes/${id}/stop`, { who });
/** An approved code. */
const live = async (body: Json = terms()) => {
  const made = ok(await prepare(body), 201);
  return ok(await approve(made.id));
};
const read = async (id: string) =>
  ok(await call("GET", "/v1/promo-codes?limit=100", { who: ops })).items.find(
    (c: Json) => c.id === id,
  ) as Json;

type Options = { grams?: number; fragile?: boolean; packaging?: boolean; customer?: string };
const quoteBody = (code?: string, o: Options = {}) => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: o.grams ?? 3000 }],
  fragile: o.fragile ?? false,
  packaging: o.packaging ?? false,
  departure: { text: "12 Rue Test Promo", pin: PIN.from },
  arrival: { text: "34 Avenue Test Promo", pin: PIN.to },
  ...(o.customer ? { customer_id: o.customer } : {}),
  ...(code === undefined ? {} : { promo_code: code }),
});
const askQuote = (who: Who | undefined, code?: string, o: Options = {}, ip?: string) =>
  call("POST", "/v1/quotes", { who, ip, body: quoteBody(code, o) });
const quote = async (who: Who | undefined, code?: string, o: Options = {}) =>
  ok(await askQuote(who, code, o), 201);
const lineOf = (lines: Json[], kind: string) => lines.find((l) => l.kind === kind)!.millimes;

const iso = (at: number) => new Date(at).toISOString();
const orderBody = (made: Json, senderPhone: string, over: Json = {}, o: Options = {}) => ({
  quote_id: made.id,
  accepted_total_millimes: made.total_millimes,
  sender: {
    name: "Expediteur Test",
    phone: senderPhone,
    address: { text: "12 Rue Test Promo", pin: PIN.from },
    slot: { start_at: iso(clock + 24 * 3_600_000), end_at: iso(clock + 26 * 3_600_000) },
  },
  recipient: {
    name: "Destinataire Test",
    phone: "+21620777002",
    address: { text: "34 Avenue Test Promo", pin: PIN.to },
    instructions: "",
    sms_locale: "fr",
  },
  parcel: {
    type: "small",
    parcels: [{ weight_g: o.grams ?? 3000 }],
    content: "Documents",
    fragile: o.fragile ?? false,
    packaging: o.packaging ?? false,
  },
  service: { code: "standard" },
  payment_mode: "cashPickup",
  terms_accepted: true,
  ...over,
});
const place = (who: Who, made: Json, over: Json = {}, o: Options = {}) =>
  call("POST", "/v1/orders", { who, body: orderBody(made, who.phone, over, o) });
/** The order of a quote with `code`, placed by `who`. */
const orderWith = async (who: Who, code: string, o: Options = {}) =>
  ok(await place(who, await quote(who, code, o), {}, o), 201);
const orderCount = async () => Number((await rows("select count(*) as n from core.orders"))[0].n);

describe("CMD-10: preparing and approving a code", () => {
  it("is prepared as a draft, by operations or admin, with the code normalised", async () => {
    const made = ok(await prepare(terms({ code: "  bien venue " })), 201);
    expect(made).toMatchObject({
      code: "BIENVENUE",
      kind: "percent",
      percent: 10,
      amount_millimes: null,
      max_discount_millimes: 50_000,
      state: "draft",
      uses: 0,
      discounted_millimes: 0,
      created_by: ops.id,
      created_by_name: "Test Promo",
      approved_by: null,
      stopped_by: null,
    });
    ok(await prepare(terms(), admin), 201);
    for (const who of [mgmt, agent, accountant])
      expect((await prepare(terms(), who)).status).toBe(403);
  });

  it("refuses a bad code, a taken one, a past day and limits that cannot hold", async () => {
    expect(refusal(await prepare(terms({ code: "-abc-" })))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["code:invalid"],
    ]);
    const first = ok(await prepare(terms({ code: "DOUBLE" })), 201);
    expect(refusal(await prepare(terms({ code: "double" })))).toEqual([
      422,
      "RULE_REFUSED",
      ["code:codeTaken"],
    ]);
    // a stopped code frees its text
    ok(await stop(first.id));
    ok(await prepare(terms({ code: "DOUBLE" })), 201);
    expect(refusal(await prepare(terms({ starts_on: "2030-03-09" })))).toEqual([
      422,
      "RULE_REFUSED",
      ["starts_on:pastDate"],
    ]);
    expect(
      refusal(await prepare(terms({ starts_on: "2030-04-02", ends_on: "2030-04-01" }))),
    ).toEqual([422, "RULE_REFUSED", ["ends_on:invalid"]]);
    expect(refusal(await prepare(terms({ max_uses: 1, max_uses_per_customer: 2 })))).toEqual([
      422,
      "RULE_REFUSED",
      ["max_uses_per_customer:invalid"],
    ]);
  });

  it("is approved by management, never by its author, once", async () => {
    const author = await person("admin");
    const made = ok(await prepare(terms(), author), 201);
    for (const who of [ops, admin, agent]) expect((await approve(made.id, who)).status).toBe(403);
    // the author, now in management: still the author
    await q("update core.accounts set role = 'management' where id = $1", [author.id]);
    const self = await approve(made.id, author);
    expect([self.status, self.body.error.code]).toEqual([403, "SAME_ACTOR"]);
    expect((await read(made.id)).state).toBe("draft");
    const done = ok(await approve(made.id));
    expect(done).toMatchObject({ state: "active", approved_by: mgmt.id });
    expect(refusal(await approve(made.id))).toEqual([409, "STATE_CONFLICT", ["status:notDraft"]]);
    expect((await approve(randomUUID())).status).toBe(404);
  });

  it("is stopped for good, from draft too, and the same key answers the same", async () => {
    const made = ok(await prepare(terms()), 201);
    const key = randomUUID();
    const url = `/v1/promo-codes/${made.id}/stop`;
    const first = ok(await call("POST", url, { who: mgmt, key }));
    expect(first).toMatchObject({ state: "stopped", stopped_by: mgmt.id, approved_by: null });
    expect(ok(await call("POST", url, { who: mgmt, key }))).toEqual(first);
    expect(refusal(await stop(made.id, admin))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:alreadyStopped"],
    ]);
    expect(refusal(await approve(made.id))).toEqual([409, "STATE_CONFLICT", ["status:notDraft"]]);
    expect((await stop(made.id, agent)).status).toBe(403);
  });

  it("is listed newest first by the four roles only, with its state", async () => {
    // newer than every code before it
    clock += 1000;
    const later = await live(terms({ starts_on: "2030-05-01" }));
    expect(later.state).toBe("scheduled");
    for (const who of [mgmt, ops, accountant, admin]) {
      const page = ok(await call("GET", "/v1/promo-codes?limit=1", { who }));
      expect(page.items[0].id).toBe(later.id);
      const next = ok(
        await call("GET", `/v1/promo-codes?limit=1&cursor=${page.next_cursor}`, { who }),
      );
      expect(next.items[0].id).not.toBe(later.id);
    }
    for (const who of [agent, logistics, await person("individual"), await person("merchant")])
      expect((await call("GET", "/v1/promo-codes", { who })).status).toBe(403);
    clock = Date.parse("2031-01-01T12:00:00Z");
    expect((await read(later.id)).state).toBe("ended");
  });

  it("keeps an audit row of each step (R805)", async () => {
    const made = ok(await prepare(terms()), 201);
    ok(await approve(made.id));
    ok(await stop(made.id, admin));
    const audit = await rows(
      "select action, actor_id, actor_role, details from gestion.audit_events where entity = 'promoCode' and entity_id = $1 order by at, id",
      [made.id],
    );
    expect(audit.map((a) => [a.action, a.actor_id, a.actor_role])).toEqual([
      ["promoCodePrepared", ops.id, "operations"],
      ["promoCodeApproved", mgmt.id, "management"],
      ["promoCodeStopped", admin.id, "admin"],
    ]);
    expect(audit[2].details.after).toMatchObject({ code: made.code, status: "stopped" });
  });
});

describe("CMD-10 R204: the price", () => {
  it("takes the percent on base, distance and weight only, under the ceiling", async () => {
    const who = await person("individual");
    await q(
      "update core.pricing_settings set vat_millimes = 1000, stamp_millimes = 600, rain_active = true, rain_surcharge_millimes = 900, rain_ceiling_millimes = 900",
    );
    try {
      const code = await live();
      const made = await quote(who, ` ${code.code.toLowerCase()} `, {
        fragile: true,
        packaging: true,
      });
      // transport = base 8 000 + distance 500 + 1 started kg 1 000 = 9 500; 10 % = 950
      expect(made.promo_code).toBe(code.code);
      expect(lineOf(made.lines, "discount")).toBe(-950);
      // + fragile 700 + packaging 2 000 + rain 900 + VAT 1 000 + stamp 600, none of them discounted
      expect(made.total_millimes).toBe(9500 + 700 + 2000 + 900 - 950 + 1000 + 600);
      expect(ok(await call("GET", `/v1/quotes/${made.id}`)).promo_code).toBe(code.code);
      const order = ok(await place(who, made, {}, { fragile: true, packaging: true }), 201);
      expect(order).toMatchObject({ promo_code: code.code, total_millimes: made.total_millimes });
      expect(ok(await call("GET", `/v1/orders/${order.id}`, { who })).promo_code).toBe(code.code);

      const capped = await live(terms({ percent: 50, max_discount_millimes: 2000 }));
      // 50 % of 9 500 = 4 750, ceiling 2 000
      expect(lineOf((await quote(who, capped.code)).lines, "discount")).toBe(-2000);
    } finally {
      await q(
        "update core.pricing_settings set vat_millimes = null, stamp_millimes = null, rain_active = false",
      );
    }
  });

  it("a fixed amount never goes below the transport; COD does not go with a code, since it needs the contract that closes the codes (R104)", async () => {
    const merchant = await person("merchant");
    const code = await live(amountTerms(1_000_000));
    const made = await quote(merchant, code.code, { fragile: true });
    // transport 9 500 fully off; the 700 of fragile stays
    expect(lineOf(made.lines, "discount")).toBe(-9500);
    expect(made.total_millimes).toBe(700);
    const parcel = {
      type: "small",
      parcels: [{ weight_g: 3000 }],
      content: "Documents",
      fragile: true,
      packaging: false,
    };
    const cod = await place(merchant, made, { parcel: { ...parcel, cod_millimes: [45_000] } });
    expect([cod.status, cod.body.error.fields]).toEqual([
      422,
      [{ name: "parcel.cod_millimes", reason: "contractRequired" }],
    ]);
    const order = ok(await place(merchant, made, { parcel }), 201);
    expect(order).toMatchObject({ total_millimes: 700, cod_total_millimes: 0 });
  });

  it("the usage counts the orders not canceled and adds their discounts; a cancellation gives the use back", async () => {
    const [first, second] = [await person("individual"), await person("individual")];
    const code = await live(terms({ max_uses: 1, max_uses_per_customer: 1 }));
    const order = await orderWith(first, code.code);
    expect(await read(code.id)).toMatchObject({
      uses: 1,
      discounted_millimes: 950,
      state: "usedUp",
    });
    expect(refusal(await askQuote(second, code.code))).toEqual(INVALID);
    ok(
      await call("POST", `/v1/orders/${order.id}/cancel`, {
        who: first,
        body: { accepted_fee: "none" },
      }),
    );
    expect(await read(code.id)).toMatchObject({
      uses: 0,
      discounted_millimes: 0,
      state: "active",
    });
    await orderWith(second, code.code);
  });
});

describe("CMD-10: who may not use a code", () => {
  it("every cause gives the same answer, byte for byte", async () => {
    const who = await person("individual");
    const draft = ok(await prepare(terms()), 201);
    const scheduled = await live(terms({ starts_on: "2030-03-11" }));
    const stopped = await live();
    ok(await stop(stopped.id));
    const used = await live(terms({ max_uses: 1, max_uses_per_customer: 1 }));
    await orderWith(await person("individual"), used.code);
    const own = await live(terms({ max_uses_per_customer: 1 }));
    await orderWith(who, own.code);
    const merchant = await person("merchant");
    const open = await live();
    await contract(merchant);
    const answers = [
      await askQuote(who, "NOPE-0000"),
      await askQuote(who, "x"),
      await askQuote(who, draft.code),
      await askQuote(who, scheduled.code),
      await askQuote(who, stopped.code),
      await askQuote(who, used.code),
      await askQuote(who, own.code),
      await askQuote(merchant, open.code),
    ];
    clock = Date.parse("2031-01-01T12:00:00Z");
    answers.push(await askQuote(who, open.code));
    const bytes = answers.map((a) => JSON.stringify({ ...a.body.error, trace_id: null }));
    expect(refusal(answers[0]!)).toEqual(INVALID);
    for (const [i, b] of bytes.entries()) {
      expect(answers[i]!.status, `${i}`).toBe(422);
      expect(b, `${i}`).toBe(bytes[0]);
    }
  });

  it("the first and last days are Tunis days", async () => {
    const who = await person("individual");
    const code = await live(terms({ starts_on: "2030-04-10", ends_on: "2030-04-12" }));
    // Tunis is UTC+1: 10 April starts on the 9th at 23:00 UTC, 12 April ends at 23:00 UTC
    for (const [at, status] of [
      ["2030-04-09T22:59:59.999Z", 422],
      ["2030-04-09T23:00:00.000Z", 201],
      ["2030-04-12T22:59:59.999Z", 201],
      ["2030-04-12T23:00:00.000Z", 422],
    ] as const) {
      clock = Date.parse(at);
      expect((await askQuote(who, code.code)).status, at).toBe(status);
    }
  });

  it("a code that ends between the quote and the order is held with the price (R205)", async () => {
    const who = await person("individual");
    const code = await live(terms({ ends_on: "2030-04-12" }));
    clock = Date.parse("2030-04-12T22:55:00Z");
    const made = await quote(who, code.code);
    clock = Date.parse("2030-04-12T23:05:00Z");
    expect(ok(await place(who, made), 201).promo_code).toBe(code.code);
  });

  it("stopped, contracted or used up between the quote and the order: 422 and nothing written", async () => {
    const who = await person("individual");
    const merchant = await person("merchant");
    const stopped = await live();
    const forMerchant = await live();
    const last = await live(terms({ max_uses: 1, max_uses_per_customer: 1 }));
    const quotes = [
      [who, await quote(who, stopped.code)],
      [merchant, await quote(merchant, forMerchant.code)],
      [who, await quote(who, last.code)],
    ] as const;
    ok(await stop(stopped.id));
    await contract(merchant);
    await orderWith(await person("individual"), last.code);
    const before = await orderCount();
    for (const [client, made] of quotes)
      expect(refusal(await place(client, made))).toEqual(INVALID);
    expect(await orderCount()).toBe(before);
  });

  it("two orders at once on the last use: one order, one refusal", async () => {
    const [first, second] = [await person("individual"), await person("individual")];
    const code = await live(terms({ max_uses: 1, max_uses_per_customer: 1 }));
    const quotes = [await quote(first, code.code), await quote(second, code.code)];
    // Both orders pass the early check, then wait on the row lock of the code: the count is read again after it.
    const lock = new pg.Client({ connectionString: testDb.url("postgres") });
    await lock.connect();
    let answers: { status: number; body: Json }[];
    try {
      await lock.query("begin");
      await lock.query("select 1 from core.promo_codes where id = $1 for update", [code.id]);
      const sent = [place(first, quotes[0]!), place(second, quotes[1]!)];
      let waiting = 0;
      for (let tries = 0; waiting < 2 && tries < 200; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        waiting = Number((await rows("select count(*) as n from pg_locks where not granted"))[0].n);
      }
      // both are inside their write: without this, a queue of one after the other would prove nothing (RV-12)
      expect(waiting).toBe(2);
      await lock.query("commit");
      answers = await Promise.all(sent);
    } finally {
      await lock.end();
    }
    expect(answers.map((a) => a.status).sort()).toEqual([201, 422]);
    expect(refusal(answers.find((a) => a.status === 422)!)).toEqual(INVALID);
    expect(
      (
        await rows("select count(*)::int as n from core.orders where promo_code_id = $1", [code.id])
      )[0].n,
    ).toBe(1);
  });

  it("R202: the same call sent twice is stopped by its own key, never told that the code is used up", async () => {
    const who = await person("individual");
    const code = await live(terms({ max_uses: 1, max_uses_per_customer: 1 }));
    const order = ok(await place(who, await quote(who, code.code)), 201);
    // The second write of the same call, as the insert sees it once the first one has committed: a new number, the same scope.
    const again = (scope: string) =>
      rows(
        `insert into core.orders select (jsonb_populate_record(o, jsonb_build_object('id', gen_random_uuid(),
           'tracking_number', 'FG-2222-2222', 'idempotency_scope', ${scope}))).* from core.orders o where o.id = $1`,
        [order.id],
      );
    await expect(again("o.idempotency_scope")).rejects.toMatchObject({ code: "23505" });
    // another call with the same code is refused by the limit
    await expect(again("o.idempotency_scope || 'x'")).rejects.toMatchObject({ code: "PM001" });
  });

  it("the limit of one customer: a company, an account, and a phone order for it", async () => {
    const who = await person("individual");
    const code = await live(terms({ max_uses_per_customer: 1 }));
    const held = await quote(who, code.code);
    await orderWith(who, code.code);
    expect(refusal(await place(who, held))).toEqual(INVALID);
    // the staff pricing for this customer are told the same, and for another one the code works
    expect(refusal(await askQuote(agent, code.code, { customer: who.id }))).toEqual(INVALID);
    const other = await person("individual");
    const made = await quote(agent, code.code, { customer: other.id });
    const body = orderBody(made, other.phone, { customer_id: other.id });
    expect(ok(await call("POST", "/v1/orders", { who: agent, body }), 201).promo_code).toBe(
      code.code,
    );
    expect(refusal(await askQuote(other, code.code))).toEqual(INVALID);
    // a quote with no customer counts nothing for anybody: the insert checks the owner of the order
    const anonymous = await quote(undefined, code.code);
    expect(refusal(await place(other, anonymous))).toEqual(INVALID);
  });

  it("a phone order stopped since its quote is refused", async () => {
    const who = await person("individual");
    const code = await live();
    const made = await quote(agent, code.code, { customer: who.id });
    ok(await stop(code.id));
    const body = orderBody(made, who.phone, { customer_id: who.id });
    expect(refusal(await call("POST", "/v1/orders", { who: agent, body }))).toEqual(INVALID);
  });

  it("a guest: one use per phone, and the proof is not spent by the refusal", async () => {
    const code = await live(terms({ max_uses_per_customer: 1 }));
    const phone = nextPhone();
    const proof = async () => {
      await nextCodeMinute(redis);
      ok(await call("POST", "/v1/phone-checks", { body: { phone, purpose: "order" } }), 202);
      for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
      const res = await call("POST", "/v1/phone-checks/verify", {
        body: { phone, purpose: "order", code: sms.codeFor(phone) },
      });
      return ok(res).phone_check_id as string;
    };
    const guest = (made: Json, id: string) =>
      call("POST", "/v1/orders", { body: orderBody(made, phone, { phone_check_id: id }) });
    const first = await quote(undefined, code.code);
    const second = await quote(undefined, code.code);
    expect(ok(await guest(first, await proof()), 201).promo_code).toBe(code.code);
    clock += 2 * 60_000;
    const id = await proof();
    const before = await orderCount();
    expect(refusal(await guest(second, id))).toEqual(INVALID);
    expect(await orderCount()).toBe(before);
    // the same proof still orders without the code
    ok(await guest(await quote(undefined), id), 201);
  });

  it("many wrong codes at once: 10 are answered, the others get 429", async () => {
    const who = await person("individual");
    const all = await Promise.all(
      Array.from({ length: 30 }, (_, i) => askQuote(who, `RAFALE-${1000 + i}`)),
    );
    expect(all.filter((a) => a.status === 422)).toHaveLength(10);
    expect(all.filter((a) => a.status === 429)).toHaveLength(20);
  });

  it("10 wrong codes in 15 minutes close quotes with a code, not the others", async () => {
    const who = await person("individual");
    const code = await live();
    // good codes are not counted
    for (let i = 0; i < 12; i += 1) await quote(who, code.code);
    for (let i = 0; i < 10; i += 1)
      expect(refusal(await askQuote(who, `FAUX-${1000 + i}`))).toEqual(INVALID);
    for (const tried of ["FAUX-9999", code.code]) {
      const res = await askQuote(who, tried);
      expect([res.status, res.body.error.code]).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    }
    await quote(who);
    // another account, and a guest by address, have their own count
    await quote(await person("individual"), code.code);
    const ip = "10.77.0.1";
    for (let i = 0; i < 10; i += 1)
      expect((await askQuote(undefined, `FAUX-${i}AAAA`, {}, ip)).status).toBe(422);
    expect((await askQuote(undefined, code.code, {}, ip)).status).toBe(429);
    expect((await askQuote(undefined, code.code, {}, "10.77.0.2")).status).toBe(201);
  });
});

describe("CMD-10: the life of an order with a code", () => {
  it("an edit re-prices with the terms of the order, the code stopped or not", async () => {
    const who = await person("individual");
    const code = await live();
    const order = await orderWith(who, code.code);
    // 3 000 g: transport 9 500, discount 950
    expect(order.total_millimes).toBe(8550);
    ok(await stop(code.id));
    const res = await call("PATCH", `/v1/orders/${order.id}`, {
      who: ops,
      body: { accepted_total_millimes: null, parcel: { parcels: [{ weight_g: 6000 }] } },
    });
    // 6 000 g: 4 started kg, transport 8 000 + 500 + 4 000 = 12 500; 10 % = 1 250
    expect(ok(res).total_millimes).toBe(11_250);
    const applied = ok(
      await call("PATCH", `/v1/orders/${order.id}`, {
        who: ops,
        body: { accepted_total_millimes: 11_250, parcel: { parcels: [{ weight_g: 6000 }] } },
      }),
    );
    expect(lineOf(applied.lines, "discount")).toBe(-1250);
    expect(ok(await call("GET", `/v1/orders/${order.id}`, { who })).promo_code).toBe(code.code);
  });

  it("a weighing moves the weight line only: the discount stays (R208)", async () => {
    const merchant = await person("merchant");
    const code = await live();
    const order = await orderWith(merchant, code.code);
    await q("update core.parcels set status = 'taken' where order_id = $1", [order.id]);
    await q("update core.orders set status = 'picked_up' where id = $1", [order.id]);
    const parcel = (await rows("select id from core.parcels where order_id = $1", [order.id]))[0]
      .id;
    ok(
      await call("POST", `/v1/parcels/${parcel}/weight`, {
        who: agent,
        body: { from: "taken", weight_g: 6000 },
      }),
    );
    const read1 = ok(await call("GET", `/v1/orders/${order.id}`, { who: merchant }));
    // 3 more started kg = 3 000 more; the discount stays at 950
    expect(read1.weight_price).toMatchObject({ status: "pending", total_millimes: 11_550 });
    ok(
      await call("POST", `/v1/orders/${order.id}/weight-price`, {
        who: merchant,
        body: { decision: "accept", total_millimes: 11_550 },
      }),
    );
    const after = ok(await call("GET", `/v1/orders/${order.id}`, { who: merchant }));
    expect(lineOf(after.lines, "weight")).toBe(4000);
    expect(lineOf(after.lines, "discount")).toBe(-950);
  });

  const deliver = async (id: string) => {
    await q("update core.parcels set status = 'handed_over' where order_id = $1", [id]);
    await q("update core.orders set status = 'delivered' where id = $1", [id]);
    const invoice = (
      await rows("select id from gestion.invoices where source_order_id = $1", [id])
    ).map((r) => r.id as string);
    expect(invoice).toHaveLength(1);
    return invoice[0]!;
  };

  it("the invoice sums to the order to the millime and says the discount", async () => {
    const who = await person("individual");
    await q("update core.pricing_settings set vat_millimes = 1000, stamp_millimes = 600");
    try {
      const code = await live();
      const order = await orderWith(who, code.code);
      const invoice = ok(await call("GET", `/v1/invoices/${await deliver(order.id)}`, { who }));
      // transport 9 500 - 950 = 8 550 net; + VAT 1 000 + stamp 600 = 10 150
      expect(invoice.lines).toEqual([
        expect.objectContaining({ kind: "freight", net_millimes: 8550, discount_millimes: 950 }),
      ]);
      expect(invoice.net_millimes).toBe(8550);
      expect(invoice.total_millimes).toBe(10_150);
      expect(order.total_millimes).toBe(10_150);
    } finally {
      await q("update core.pricing_settings set vat_millimes = null, stamp_millimes = null");
    }
  });

  it("no code: the invoice line says no discount", async () => {
    const who = await person("individual");
    const order = ok(await place(who, await quote(who)), 201);
    expect(order.promo_code).toBeNull();
    const invoice = ok(await call("GET", `/v1/invoices/${await deliver(order.id)}`, { who }));
    expect(invoice.lines[0].discount_millimes).toBeNull();
  });

  it("ESP-05 FIN-09: a total of 0 is ordered, delivered and invoiced, settled from the start in the list, its filter, the amount due and the export", async () => {
    const who = await person("individual");
    const code = await live(amountTerms(1_000_000));
    const order = await orderWith(who, code.code);
    expect(order.total_millimes).toBe(0);
    const id = await deliver(order.id);
    const invoice = ok(await call("GET", `/v1/invoices/${id}`, { who }));
    expect(invoice).toMatchObject({
      total_millimes: 0,
      due_millimes: 0,
      status: "paid",
      overdue: false,
    });
    expect(invoice.lines).toEqual([
      expect.objectContaining({ net_millimes: 0, discount_millimes: 9500 }),
    ]);
    // settled without a payment: no row, so no receipt and nothing in the payments export; the invoice still goes to TTN (R604)
    expect(await rows("select id from gestion.payments where invoice_id = $1", [id])).toEqual([]);
    expect(
      await rows("select status from gestion.ttn_submissions where invoice_id = $1", [id]),
    ).toEqual([{ status: "queued" }]);
    // an ordinary invoice beside it: only that one is owed
    const plain = ok(await place(who, await quote(who)), 201);
    const owed = await deliver(plain.id);
    const ids = async (status: string) =>
      ok(await call("GET", `/v1/invoices?status=${status}`, { who })).items.map((i: Json) => i.id);
    expect(await ids("unpaid")).toEqual([owed]);
    expect(await ids("paid")).toEqual([id]);
    expect(ok(await call("GET", "/v1/me/balance", { who }))).toEqual({
      return_balance_millimes: 0,
      amount_due_millimes: plain.total_millimes,
    });
    const [day] = await rows(
      "select to_char(issued_at at time zone 'Africa/Tunis', 'YYYY-MM-DD') as d from gestion.invoices where id = $1",
      [id],
    );
    const file = await app.inject({
      method: "GET",
      url: `/v1/accounting-export?kind=invoices&from=${day!.d}&to=${day!.d}`,
      remoteAddress: nextIp(),
      headers: { origin: ORIGIN, cookie: `session=${accountant.cookie}` },
    });
    expect(file.statusCode, file.body).toBe(200);
    const line = (number: string) => file.body.split("\r\n").find((l) => l.startsWith(number));
    expect(line(invoice.number)).toMatch(/;0;0;paid;/);
    const other = ok(await call("GET", `/v1/invoices/${owed}`, { who }));
    expect(line(other.number)).toMatch(/;9500;9500;unpaid;/);
  });

  it("the code of an order never changes, and a code is never deleted or edited (RV-21)", async () => {
    const who = await person("individual");
    const code = await live();
    const order = await orderWith(who, code.code);
    await expect(
      q("update core.orders set promo_code_id = null where id = $1", [order.id]),
    ).rejects.toThrow(/never change/);
    await expect(q("delete from core.promo_codes where id = $1", [code.id])).rejects.toThrow(
      /never deleted/,
    );
    await expect(
      q("update core.promo_codes set max_uses = 5 where id = $1", [code.id]),
    ).rejects.toThrow(/draft to approved/);
    // RV-23: a percent code with no ceiling is refused by the table itself
    await expect(
      q(
        `insert into core.promo_codes (code, kind, percent, starts_on, ends_on, max_uses, max_uses_per_customer, created_by)
         values ('NOCEILING', 'percent', 10, '2030-03-10', '2030-03-11', 1, 1, $1)`,
        [ops.id],
      ),
    ).rejects.toThrow(/promo_codes_terms/);
  });
});

/** A contract of the merchant's company, approved (R104). */
async function contract(merchant: Who): Promise<void> {
  const made = ok(
    await call("POST", "/v1/contracts", {
      who: ops,
      body: {
        company_id: merchant.company,
        credit_limit_millimes: 5_000_000,
        payment_terms_days: 30,
        cod_cycle: "weekly",
      },
    }),
    201,
  );
  ok(await call("POST", `/v1/contracts/${made.id}/approve`, { who: ops }));
}
