/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { purgeTestOrders } from "../merchants/partner/test-orders-purge.ts";
import { meOptions } from "../me/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { approveContract } from "./approve-contract.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";
import { addPriceList } from "./price-grid.ts";

// PRO-07, EX13: the API keys, the test environment and /v1/partner/orders over HTTP, against a real database and Redis.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };

/** Every line the API logged in this file. */
const logged: string[] = [];

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "debug", "verbose", "fatal"] as const)
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Cité Brávo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [ZONES.alpha, ZONES.bravo],
  );
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions({ ...deps, limitPerMinute: 10_000 }),
    ordersOptions({
      ...deps,
      webUrl: ORIGIN,
      guest: auth.csrf,
      proofs: { files: new MemoryFileStore() },
    }),
    meOptions(deps),
    merchantsOptions({ db: appDb, redis, webUrl: ORIGIN, imports: { redis, authSecret: SECRET } }),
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
  vi.restoreAllMocks();
});

type Who = { id: string; company: string; phone: string; cookie: string };
type Res = { statusCode: number; headers: Record<string, any>; json: () => any; body: string };

const sessionOf = async (id: string) => {
  const row = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0];
  return new SessionStore(redis).create(id, false, row.v as string);
};

async function member(company: string, role: "admin" | "user", verified = true): Promise<Who> {
  const id = await account(testDb, "merchant");
  await q("insert into core.company_members (company_id, account_id, role) values ($1, $2, $3)", [
    company,
    id,
    role,
  ]);
  if (verified) await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  const phone = (await q("select phone_e164 from core.accounts where id = $1", [id])).rows[0]
    .phone_e164 as string;
  return { id, company, phone, cookie: await sessionOf(id) };
}

async function merchant(verified = true): Promise<Who> {
  const company = (
    await q("insert into core.companies (legal_name) values ('Boutique Fictive') returning id")
  ).rows[0].id as string;
  return member(company, "admin", verified);
}

/** The company's contract from now on: the one it had (a live key needs one) ends. */
async function contract(m: Who, limit: number): Promise<string> {
  await q(
    "update core.contracts set status = 'ended', ended_at = now() where company_id = $1 and status = 'approved'",
    [m.company],
  );
  const ops = await account(testDb, "operations");
  const id = (
    await q(
      `insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by)
         values ($1, $2, 30, 'weekly', $3) returning id`,
      [m.company, limit, ops],
    )
  ).rows[0].id as string;
  await q(
    "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() - interval '1 minute' where id = $1",
    [id, ops],
  );
  return id;
}

/** A request of the merchant space: the session cookie. */
const web = (
  who: Who | null,
  method: "GET" | "POST" | "DELETE",
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.60.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(who ? { cookie: `session=${who.cookie}`, origin: ORIGIN } : {}),
      ...headers,
    },
  }) as unknown as Promise<Res>;

/** A request of the merchant's software: the key only, no cookie, no Origin. */
const partner = (
  key: string | null,
  method: "GET" | "POST",
  url: string,
  o: { body?: unknown; idem?: string; ip?: string; headers?: Record<string, string> } = {},
) =>
  app.inject({
    method,
    url,
    remoteAddress: o.ip ?? "10.60.1.1",
    ...(o.body === undefined ? {} : { payload: o.body as object }),
    headers: {
      ...(key === null ? {} : { authorization: `Bearer ${key}` }),
      ...(method === "POST" ? { "idempotency-key": o.idem ?? randomUUID() } : {}),
      ...o.headers,
    },
  }) as unknown as Promise<Res>;

type NewKey = { secret: string; id: string };
const newKey = async (who: Who, mode: "live" | "test", name = "Boutique en ligne") => {
  if (mode === "live") await approveContract(testDb, who.company);
  const res = await web(who, "POST", "/v1/me/api-keys", { name, mode });
  expect(res.statusCode, res.body).toBe(201);
  return { secret: res.json().secret as string, id: res.json().key.id as string } as NewKey;
};

const hoursAhead = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const SLOT = { start_at: hoursAhead(24), end_at: hoursAhead(26) };
const order = (over: Record<string, unknown> = {}, pickup: Record<string, unknown> = {}) => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: 1500 }],
  content: "Livres",
  payment_mode: "cashPickup",
  pickup: { address: "12 Rue de la Boutique Fictive", city: "alpha", ...SLOT, ...pickup },
  recipient: {
    name: "Sami Test",
    phone: "+21620999101",
    address: "1 Rue Test",
    city: "  CITE BRAVO ",
  },
  ...over,
});
const send = (key: string, body: unknown = order(), idem?: string) =>
  partner(key, "POST", "/v1/partner/orders", { body, idem });

const problem = (r: Res) => [
  r.statusCode,
  r.json().error?.fields?.map((f: any) => `${f.name}:${f.reason}`),
];
const code = (r: Res) => [r.statusCode, r.json().error?.code];
const count = async (table: string, where = "true", values: unknown[] = []) =>
  (await q(`select count(*)::int as n from ${table} where ${where}`, values)).rows[0].n as number;
const ordersOf = (m: Who) => count("core.orders", "owner_company_id = $1", [m.company]);
const testsOf = (m: Who) => count("core.partner_test_orders", "company_id = $1", [m.company]);

/** The rows of every table of the two schemas, except those a test order is allowed to write. */
async function everything(): Promise<Record<string, number>> {
  const tables = (
    await q(
      `select schemaname || '.' || tablename as t from pg_tables where schemaname in ('core', 'gestion') order by 1`,
    )
  ).rows.map((r) => r.t as string);
  const allowed = ["core.quotes", "core.partner_test_orders", "core.idempotency_keys"];
  const out: Record<string, number> = {};
  for (const t of tables) if (!allowed.includes(t)) out[t] = await count(t);
  return out;
}

const PARTNER_ORDER_FIELDS = [
  "announced_fees",
  "cod_total_millimes",
  "created_at",
  "eta_at",
  "id",
  "parcels",
  "payment_mode",
  "recipient_name",
  "reference",
  "service",
  "status",
  "surcharges",
  "test",
  "total_millimes",
  "tracking_number",
  "tracking_url",
  "weight_price",
];

describe("PRO-07 EX13 the API keys", () => {
  it("PRO-07: the key is shown once; the database keeps its hash and its last 4 characters only", async () => {
    const m = await merchant();
    await approveContract(testDb, m.company);
    const res = await web(m, "POST", "/v1/me/api-keys", { name: "  Ma boutique ", mode: "live" });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { key, secret } = res.json();
    expect(secret).toMatch(/^fg_live_[0-9a-f]{64}$/);
    expect(key).toMatchObject({
      name: "Ma boutique",
      mode: "live",
      last4: secret.slice(-4),
      last_used_at: null,
      revoked_at: null,
    });
    const stored = (await q("select * from core.api_keys where id = $1", [key.id])).rows[0];
    expect(stored.key_hash).toBe(createHash("sha256").update(secret).digest("hex"));

    const list = await web(m, "GET", "/v1/me/api-keys");
    expect(list.json()).toEqual([key]);

    expect((await send(secret)).statusCode).toBe(201);
    expect((await web(m, "GET", "/v1/me/api-keys")).json()[0].last_used_at).not.toBeNull();
    expect((await web(m, "DELETE", `/v1/me/api-keys/${key.id}`)).statusCode).toBe(204);
    const audit = (
      await q(
        "select action, entity, details from gestion.audit_events where entity_id = $1 order by action",
        [key.id],
      )
    ).rows;
    const details = { name: "Ma boutique", mode: "live", last4: secret.slice(-4) };
    expect(audit).toEqual([
      { action: "team.api_key_created", entity: "api_key", details },
      { action: "team.api_key_revoked", entity: "api_key", details },
    ]);
    // the secret is in no row of any table (the key, the audit, the stored answers, the outbox...)
    for (const t of Object.keys(await everything()).concat("core.idempotency_keys"))
      expect(await count(`${t} x`, "strpos(x::text, $1) > 0", [secret.slice(8)]), t).toBe(0);
    for (const k of await redis.keys("*")) expect(k).not.toContain(secret.slice(8));
  });

  it("PRO-07: a `user` of the company reads the keys, and creates or revokes none (403)", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    const user = await member(m.company, "user");
    expect((await web(user, "GET", "/v1/me/api-keys")).json()).toHaveLength(1);
    const create = await web(user, "POST", "/v1/me/api-keys", { name: "x", mode: "test" });
    expect(code(create)).toEqual([403, "ACCESS_DENIED"]);
    expect(code(await web(user, "DELETE", `/v1/me/api-keys/${k.id}`))).toEqual([
      403,
      "ACCESS_DENIED",
    ]);
    expect(
      await count("core.api_keys", "company_id = $1 and revoked_at is null", [m.company]),
    ).toBe(1);
  });

  it("RV-22 PRO-07: a key name PostgreSQL cannot hold (NUL, a lone surrogate) is 400 on name, no key is made (#567)", async () => {
    const m = await merchant();
    for (const name of ["a\u0000", "a\ud83d"]) {
      const res = await web(m, "POST", "/v1/me/api-keys", { name, mode: "test" });
      expect(problem(res)).toEqual([400, ["name:invalid"]]);
    }
    expect(await count("core.api_keys", "company_id = $1", [m.company])).toBe(0);
    expect((await newKey(m, "test", "Boutique 😀")).id).toBeTruthy();
  });

  it("PRO-07: 10 working keys at most; a revoked one leaves its place", async () => {
    const m = await merchant();
    const keys: NewKey[] = [];
    for (let i = 0; i < 10; i++) keys.push(await newKey(m, "test", `Cle ${i}`));
    const eleventh = () => web(m, "POST", "/v1/me/api-keys", { name: "De trop", mode: "test" });
    expect(problem(await eleventh())).toEqual([422, ["name:tooManyKeys"]]);
    await web(m, "DELETE", `/v1/me/api-keys/${keys[0]!.id}`);
    expect((await eleventh()).statusCode).toBe(201);
    const list = (await web(m, "GET", "/v1/me/api-keys")).json();
    expect(list).toHaveLength(11);
    expect(list.at(-1)).toMatchObject({ id: keys[0]!.id });
    expect(list.at(-1).revoked_at).not.toBeNull();
  });

  it("EX13: a revoked key is 401 at once, for every partner route; revoking again is 204", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    const made = await send(k.secret);
    expect(made.statusCode).toBe(201);
    const idem = randomUUID();
    expect((await send(k.secret, order(), idem)).statusCode).toBe(201);
    expect((await web(m, "DELETE", `/v1/me/api-keys/${k.id}`)).statusCode).toBe(204);
    for (const res of [
      // a replay of an answered call too
      await send(k.secret, order(), idem),
      await partner(k.secret, "GET", "/v1/partner/orders"),
      await partner(k.secret, "GET", `/v1/partner/orders/${made.json().id}`),
    ])
      expect(code(res)).toEqual([401, "AUTH_REQUIRED"]);
    expect((await web(m, "DELETE", `/v1/me/api-keys/${k.id}`)).statusCode).toBe(204);
    expect(
      await count("gestion.audit_events", "entity_id = $1 and action = 'team.api_key_revoked'", [
        k.id,
      ]),
    ).toBe(1);
  });

  it("FE-03: a partner order above the weight limit of its parcel type is 422 tooHeavy, and nothing is made", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    await q("update core.pricing_settings set parcel_small_max_weight_g = 1499");
    try {
      expect(problem(await send(k.secret))).toEqual([422, ["parcels.0.weight_g:tooHeavy"]]);
      expect(await ordersOf(m)).toBe(0);
    } finally {
      await q("update core.pricing_settings set parcel_small_max_weight_g = null");
    }
  });

  it("EX13: another company neither lists nor revokes the key: the same 404 as an unknown id", async () => {
    const a = await merchant();
    const b = await merchant();
    const k = await newKey(a, "live");
    expect((await web(b, "GET", "/v1/me/api-keys")).json()).toEqual([]);
    const theirs = await web(b, "DELETE", `/v1/me/api-keys/${k.id}`);
    const unknown = await web(b, "DELETE", `/v1/me/api-keys/${randomUUID()}`);
    expect([theirs.statusCode, unknown.statusCode]).toEqual([404, 404]);
    expect({ ...theirs.json().error, trace_id: 0 }).toEqual({
      ...unknown.json().error,
      trace_id: 0,
    });
    expect((await send(k.secret)).statusCode).toBe(201);
  });

  it("EX13: the key of a removed member stops at once and stays dead after a re-invite", async () => {
    const boss = await merchant();
    const other = await member(boss.company, "admin");
    const k = await newKey(other, "live");
    expect((await send(k.secret)).statusCode).toBe(201);
    const removed = await web(boss, "DELETE", `/v1/me/team/${other.id}`);
    expect(removed.statusCode, removed.body).toBe(204);
    expect(code(await send(k.secret))).toEqual([401, "AUTH_REQUIRED"]);
    const back = await web(
      boss,
      "POST",
      "/v1/me/team",
      { name: "Retour Test", phone: other.phone, role: "admin" },
      { "idempotency-key": randomUUID() },
    );
    expect(back.statusCode, back.body).toBe(201);
    expect(code(await send(k.secret))).toEqual([401, "AUTH_REQUIRED"]);
    expect((await web(boss, "GET", "/v1/me/api-keys")).json()[0].revoked_at).not.toBeNull();
  });

  it("EX13: the key of a closed account is dead and listed as revoked since the closing", async () => {
    const boss = await merchant();
    const other = await member(boss.company, "admin");
    const k = await newKey(other, "live");
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null where id = $1",
      [other.id],
    );
    expect(code(await send(k.secret))).toEqual([401, "AUTH_REQUIRED"]);
    expect((await web(boss, "GET", "/v1/me/api-keys")).json()[0].revoked_at).not.toBeNull();
  });

  it("EX13: a session opens no partner route, and a key opens no other route", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    const cookie = { cookie: `session=${m.cookie}`, origin: ORIGIN };
    const before = await everything();
    for (const res of [
      await partner(null, "GET", "/v1/partner/orders", { headers: cookie }),
      await partner(null, "POST", "/v1/partner/orders", { body: order(), headers: cookie }),
      await partner(null, "GET", `/v1/partner/orders/${randomUUID()}`, { headers: cookie }),
      await partner(k.secret, "GET", "/v1/orders"),
      await partner(k.secret, "GET", "/v1/me"),
      await partner(k.secret, "GET", "/v1/me/api-keys"),
      await partner(k.secret, "GET", "/v1/me/test-orders"),
      await partner(k.secret, "POST", "/v1/me/api-keys", { body: { name: "x", mode: "live" } }),
    ])
      expect(code(res), res.body).toEqual([401, "AUTH_REQUIRED"]);
    // APP-01: createOrder takes a guest too, but a bearer that is no live session (a key is not one) is never a guest
    expect(code(await partner(k.secret, "POST", "/v1/orders", { body: order() }))).toEqual([
      401,
      "AUTH_REQUIRED",
    ]);
    expect(await everything()).toEqual(before);
  });
});

describe("PRO-07 EX13 a live order", () => {
  it("PRO-07: the same price as the web quote and the import; it is a real order of the company", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    const quote = await web(m, "POST", "/v1/quotes", {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 1500 }],
      departure: { text: "12 Rue de la Boutique Fictive", zone_id: ZONES.alpha },
      arrival: { text: "1 Rue Test", zone_id: ZONES.bravo },
      pickup_start_at: SLOT.start_at,
    });
    expect(quote.statusCode, quote.body).toBe(201);
    const form = multipartForm(
      {
        service: "standard",
        parcel_type: "small",
        payment_mode: "cashPickup",
        pickup_address: "12 Rue de la Boutique Fictive",
        pickup_zone_id: ZONES.alpha,
        pickup_start_at: SLOT.start_at,
        pickup_end_at: SLOT.end_at,
        dry_run: "true",
      },
      [
        {
          filename: "c.csv",
          type: "text/csv",
          bytes: Buffer.from(
            "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg\r\nSami Test;20999101;1 Rue Test;Bravo town;Livres;1,5",
          ),
        },
      ],
    );
    const imported = await app.inject({
      method: "POST",
      url: "/v1/order-imports",
      payload: form.payload,
      headers: {
        ...form.headers,
        cookie: `session=${m.cookie}`,
        origin: ORIGIN,
        "idempotency-key": randomUUID(),
      },
    });
    const total = quote.json().total_millimes as number;
    expect(total).toBeGreaterThan(0);
    expect(imported.json().total_millimes).toBe(total);

    const res = await send(k.secret, order({ accepted_total_millimes: total }));
    expect(res.statusCode, res.body).toBe(201);
    const made = res.json();
    expect(Object.keys(made).sort()).toEqual(PARTNER_ORDER_FIELDS);
    expect(made).toMatchObject({
      test: false,
      total_millimes: total,
      cod_total_millimes: 0,
      recipient_name: "Sami Test",
      parcels: [{ index: 1, weight_g: 1500, status: "to_collect", cod_millimes: 0 }],
    });
    const listed = (await web(m, "GET", "/v1/orders")).json().items;
    expect(listed.map((o: any) => [o.id, o.total_millimes])).toEqual([[made.id, total]]);
    expect((await partner(k.secret, "GET", "/v1/partner/orders")).json()).toEqual({
      items: [made],
      next_cursor: null,
    });
    expect((await partner(k.secret, "GET", `/v1/partner/orders/${made.id}`)).json()).toEqual(made);
    const sms = "topic = 'sms.tracking' and payload->>'order_id' = $1";
    expect(await count("core.outbox", sms, [made.id])).toBe(1);
    expect(await count("core.outbox", "topic = 'email.orderConfirmation'")).toBe(0);
  });

  it("PRO-07 R207 R504 R505: the surcharges and the later fees are told as on the web quote, with a test key first; the order keeps them", async () => {
    const m = await merchant();
    const [live, trial] = [await newKey(m, "live"), await newKey(m, "test")];
    const settings =
      "retry_fee_millimes, return_fee_millimes, travel_fee_millimes, demand_surcharge_millimes, demand_ceiling_millimes, demand_active";
    const before = (await q(`select ${settings} from core.pricing_settings`)).rows[0];
    const set = (values: unknown[]) =>
      q(
        `update core.pricing_settings set (${settings}) = ($1::bigint, $2::bigint, $3::bigint, $4::bigint, $5::bigint, $6::boolean)`,
        values,
      );
    const fees = { retry_fee_millimes: 1100, return_fee_millimes: 2200, travel_fee_millimes: 3300 };
    const surcharges = [{ code: "demand", millimes: 700, ceiling_millimes: 900 }];
    try {
      await set([1100, 2200, 3300, 700, 900, true]);
      const quote = (
        await web(m, "POST", "/v1/quotes", {
          service: "standard",
          parcel_type: "small",
          parcels: [{ weight_g: 1500 }],
          departure: { text: "12 Rue de la Boutique Fictive", zone_id: ZONES.alpha },
          arrival: { text: "1 Rue Test", zone_id: ZONES.bravo },
          pickup_start_at: SLOT.start_at,
        })
      ).json();
      expect([quote.surcharges, quote.announced_fees]).toEqual([surcharges, fees]);
      const told = { total_millimes: quote.total_millimes, surcharges, announced_fees: fees };

      const tried = await send(trial.secret);
      expect(tried.json(), tried.body).toMatchObject(told);
      const accepted = {
        accepted_total_millimes: tried.json().total_millimes,
        accepted_retry_fee_millimes: 1100,
        accepted_return_fee_millimes: 2200,
        accepted_travel_fee_millimes: 3300,
      };
      const made = await send(live.secret, order(accepted));
      expect(made.statusCode, made.body).toBe(201);
      expect(made.json()).toMatchObject(told);

      // the settings move: the order keeps its fees, and an amount the shop no longer expects makes no order
      await set([1100, 2500, 3600, null, null, false]);
      for (const url of [`/v1/partner/orders/${made.json().id}`, "/v1/partner/orders"]) {
        const read = (await partner(live.secret, "GET", url)).json();
        expect(read.items?.[0] ?? read).toEqual(made.json());
      }
      for (const k of [live, trial])
        expect(problem(await send(k.secret, order(accepted)))).toEqual([
          422,
          [
            "accepted_total_millimes:quoteChanged",
            "accepted_return_fee_millimes:quoteChanged",
            "accepted_travel_fee_millimes:quoteChanged",
          ],
        ]);
      expect([await ordersOf(m), await testsOf(m)]).toEqual([1, 1]);
    } finally {
      await set(Object.values(before));
    }
  });

  it("PRO-07: COD per parcel, and the grid of the merchant's contract", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    const body = order({
      parcels: [{ weight_g: 500, cod_millimes: 12_345 }, { weight_g: 700 }],
    });
    const general = (await send(k.secret, body)).json();
    expect(general).toMatchObject({
      cod_total_millimes: 12_345,
      parcels: [{ cod_millimes: 12_345 }, { cod_millimes: 0 }],
    });
    const id = await contract(m, 5_000_000);
    await addPriceList(q, [{ service: "standard", millimes: (await generalBase()) - 1000 }], {
      contractId: id,
      validFrom: new Date(Date.now() - 1000),
    });
    const contracted = await send(k.secret, { ...body, payment_mode: "account" });
    expect(contracted.statusCode, contracted.body).toBe(201);
    const quote = await web(m, "POST", "/v1/quotes", {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 500 }, { weight_g: 700 }],
      departure: { text: "12 Rue de la Boutique Fictive", zone_id: ZONES.alpha },
      arrival: { text: "1 Rue Test", zone_id: ZONES.bravo },
      pickup_start_at: SLOT.start_at,
    });
    expect(contracted.json().total_millimes).toBe(quote.json().total_millimes);
    expect(contracted.json().total_millimes).toBeLessThan(general.total_millimes);
  });

  it("PRO-07 R202: the same key and body answer the same order, also in parallel; another body is 409", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    const idem = randomUUID();
    const [one, two] = await Promise.all([
      send(k.secret, order(), idem),
      send(k.secret, order(), idem),
    ]);
    const three = await send(k.secret, order(), idem);
    expect([one.statusCode, two.statusCode, three.statusCode]).toEqual([201, 201, 201]);
    expect(two.json()).toEqual(one.json());
    expect(three.json()).toEqual(one.json());
    expect(await ordersOf(m)).toBe(1);
    const other = await send(k.secret, order({ content: "Autre" }), idem);
    expect(code(other)).toEqual([409, "KEY_REUSED"]);
    expect(await ordersOf(m)).toBe(1);
    // the stored answer lost (a crash after the commit): the order is found by the content of the call
    await q("delete from core.idempotency_keys where account_id = $1", [m.company]);
    const retried = await send(k.secret, order(), idem);
    expect([retried.statusCode, retried.json().id]).toEqual([201, one.json().id]);
    expect(await ordersOf(m)).toBe(1);
  });
});

describe("PRO-07 PRO-03 CMD-02: the pin of the pickup point a partner order leaves from", () => {
  const PIN = { x: 10.05, y: 36.05 };
  type Point = { pin?: { x: number; y: number }; landmark?: string; archived?: boolean };
  const addPoint = (company: string, o: Point) =>
    q(
      `insert into core.addresses (owner_company_id, label, line, landmark, location, is_pickup_point, archived_at)
         values ($1, 'Depot', '12 Rue de la Boutique Fictive', $2,
                 ST_SetSRID(ST_MakePoint($3::float8, $4::float8), 4326)::geography, true, $5)`,
      [
        company,
        o.landmark ?? "",
        o.pin?.x ?? null,
        o.pin?.y ?? null,
        o.archived ? new Date().toISOString() : null,
      ],
    );
  const placed = async (setup: (m: Who) => Promise<unknown>) => {
    const m = await merchant();
    await setup(m);
    const k = await newKey(m, "live");
    const res = await send(k.secret);
    expect(res.statusCode, res.body).toBe(201);
    const a = (
      await q(
        `select ST_X(a.location::geometry) as x, ST_Y(a.location::geometry) as y
           from core.orders o join core.addresses a on a.id = o.pickup_address_id where o.id = $1`,
        [res.json().id],
      )
    ).rows[0] as { x: number | null; y: number | null };
    return { m, pin: a.x === null ? null : a, total: res.json().total_millimes as number };
  };

  it("carries the point's pin at the same price, with a live key and with a test key", async () => {
    const without = await placed(async () => undefined);
    const withPin = await placed((m) => addPoint(m.company, { pin: PIN }));
    expect([without.pin, withPin.pin]).toEqual([null, PIN]);
    expect(withPin.total).toBe(without.total);
    const test = await send((await newKey(withPin.m, "test")).secret);
    expect([test.statusCode, test.json().total_millimes], test.body).toEqual([201, without.total]);
  });

  it.each<[string, (m: Who) => Promise<unknown>]>([
    ["the pin lies in another zone", (m) => addPoint(m.company, { pin: { x: 10.15, y: 36.05 } })],
    ["another landmark", (m) => addPoint(m.company, { pin: PIN, landmark: "Porte bleue" })],
    [
      "twins with different pins",
      async (m) => {
        await addPoint(m.company, { pin: PIN });
        await addPoint(m.company, { pin: { x: 10.06, y: 36.05 } });
      },
    ],
    ["an archived point", (m) => addPoint(m.company, { pin: PIN, archived: true })],
    ["another company's point", async () => addPoint((await merchant()).company, { pin: PIN })],
  ])("no pin: %s", async (_, setup) => {
    expect((await placed(setup)).pin).toBeNull();
  });
});

const generalBase = async () =>
  (
    await q(
      "select millimes::int as millimes from core.prices where price_list_id = core.price_scope_current(null, now()) and service_code = 'standard' and not with_packaging and zone_id is null",
    )
  ).rows[0].millimes as number;

describe("PRO-07 EX13 the test environment", () => {
  it("EX13: a test order writes nothing but itself and its quote", async () => {
    const m = await merchant();
    const live = await newKey(m, "live");
    const k = await newKey(m, "test");
    const real = (await send(live.secret)).json();
    const before = await everything();
    const idem = randomUUID();
    const res = await send(
      k.secret,
      order({ parcels: [{ weight_g: 1500, cod_millimes: 5000 }] }),
      idem,
    );
    expect(res.statusCode, res.body).toBe(201);
    const made = res.json();
    expect(Object.keys(made).sort()).toEqual(PARTNER_ORDER_FIELDS);
    expect(made).toMatchObject({
      test: true,
      status: "received",
      eta_at: null,
      cod_total_millimes: 5000,
    });
    expect(made.tracking_number).toMatch(/^TEST-[A-HJ-NP-Z2-9]{8}$/);
    expect(made.parcels).toEqual([
      {
        index: 1,
        barcode: `${made.tracking_number}-1`,
        weight_g: 1500,
        status: "to_collect",
        cod_millimes: 5000,
      },
    ]);
    expect(await everything()).toEqual(before);
    expect(await testsOf(m)).toBe(1);

    const again = await send(
      k.secret,
      order({ parcels: [{ weight_g: 1500, cod_millimes: 5000 }] }),
      idem,
    );
    expect([again.statusCode, again.json()]).toEqual([201, made]);
    await q("delete from core.idempotency_keys where account_id = $1", [m.company]);
    const retried = await send(
      k.secret,
      order({ parcels: [{ weight_g: 1500, cod_millimes: 5000 }] }),
      idem,
    );
    expect(retried.json()).toEqual(made);
    expect(await testsOf(m)).toBe(1);
    expect(code(await send(k.secret, order(), idem))).toEqual([409, "KEY_REUSED"]);

    // the two environments never see each other, by id or in the lists
    expect(code(await partner(k.secret, "GET", `/v1/partner/orders/${real.id}`))).toEqual([
      404,
      "NOT_FOUND",
    ]);
    expect(code(await partner(live.secret, "GET", `/v1/partner/orders/${made.id}`))).toEqual([
      404,
      "NOT_FOUND",
    ]);
    expect((await partner(k.secret, "GET", "/v1/partner/orders")).json().items).toEqual([made]);
    expect(
      (await partner(live.secret, "GET", "/v1/partner/orders")).json().items.map((o: any) => o.id),
    ).toEqual([real.id]);
    expect((await web(m, "GET", "/v1/me/test-orders")).json()).toEqual([made]);
    expect((await partner(k.secret, "GET", `/v1/partner/orders/${made.id}`)).json()).toEqual(made);
  });

  it("PRO-07: the live and the test keys have their own Idempotency-Keys", async () => {
    const m = await merchant();
    const live = await newKey(m, "live");
    const k = await newKey(m, "test");
    const idem = randomUUID();
    const t = await send(k.secret, order(), idem);
    const l = await send(live.secret, order(), idem);
    expect([t.statusCode, l.statusCode]).toEqual([201, 201]);
    expect([t.json().test, l.json().test]).toEqual([true, false]);
    expect([await ordersOf(m), await testsOf(m)]).toEqual([1, 1]);
  });

  it("EX13: another company's order is the same 404 as an unknown id; its own is 200", async () => {
    const a = await merchant();
    const b = await merchant();
    for (const mode of ["live", "test"] as const) {
      const ka = await newKey(a, mode);
      const kb = await newKey(b, mode);
      const made = (await send(ka.secret)).json();
      const theirs = await partner(kb.secret, "GET", `/v1/partner/orders/${made.id}`);
      const unknown = await partner(kb.secret, "GET", `/v1/partner/orders/${randomUUID()}`);
      expect([theirs.statusCode, unknown.statusCode]).toEqual([404, 404]);
      expect({ ...theirs.json().error, trace_id: 0 }).toEqual({
        ...unknown.json().error,
        trace_id: 0,
      });
      expect((await partner(kb.secret, "GET", "/v1/partner/orders")).json().items).toEqual([]);
      expect((await partner(ka.secret, "GET", `/v1/partner/orders/${made.id}`)).statusCode).toBe(
        200,
      );
    }
    expect((await web(b, "GET", "/v1/me/test-orders")).json()).toEqual([]);
  });

  it("PRO-07: the list pages newest first; a bad cursor is 400", async () => {
    const m = await merchant();
    const k = await newKey(m, "test");
    const ids: string[] = [];
    for (const content of ["un", "deux", "trois"])
      ids.unshift((await send(k.secret, order({ content }))).json().id);
    const first = (await partner(k.secret, "GET", "/v1/partner/orders?limit=2")).json();
    const rest = (
      await partner(k.secret, "GET", `/v1/partner/orders?limit=2&cursor=${first.next_cursor}`)
    ).json();
    expect([...first.items, ...rest.items].map((o: any) => o.id)).toEqual(ids);
    expect(rest.next_cursor).toBeNull();
    const bad = await partner(k.secret, "GET", "/v1/partner/orders?cursor=AAAA");
    expect(problem(bad)).toEqual([400, ["cursor:invalid"]]);
  });

  it("EX13: a test key gets the refusals of a real order, on the same fields, and nothing is written", async () => {
    const keys = new Map<string, [NewKey, NewKey]>();
    const refusals = async (m: Who, body: unknown) => {
      if (!keys.has(m.company))
        keys.set(m.company, [await newKey(m, "live"), await newKey(m, "test")]);
      const [live, test] = keys.get(m.company)!;
      const before = [await ordersOf(m), await testsOf(m)];
      const l = await send(live.secret, body);
      const t = await send(test.secret, body);
      expect(problem(t)).toEqual(problem(l));
      expect([await ordersOf(m), await testsOf(m)]).toEqual(before);
      return problem(l);
    };
    const m = await merchant();
    // a live key has a contract (R104), here with nothing to spend
    expect(await refusals(m, order({ payment_mode: "account" }))).toEqual([
      422,
      ["payment_mode:creditLimitExceeded"],
    ]);
    const none = await newKey(await merchant(), "test");
    expect(problem(await send(none.secret, order({ payment_mode: "account" })))).toEqual([
      422,
      ["payment_mode:contractRequired"],
    ]);
    expect(await refusals(m, order({}, { city: "Nulle Part" }))).toEqual([
      422,
      ["pickup.city:outOfZone"],
    ]);
    expect(
      await refusals(m, order({ recipient: { ...order().recipient, city: "Nulle Part" } })),
    ).toEqual([422, ["recipient.city:outOfZone"]]);
    expect(await refusals(m, order({ accepted_total_millimes: 1 }))).toEqual([
      422,
      ["accepted_total_millimes:quoteChanged"],
    ]);
    expect(await refusals(m, order({ parcels: [{ weight_g: 9_999_999 }] }))).toEqual([
      422,
      ["parcels.0.weight_g:tooHeavy"],
    ]);
    expect(
      await refusals(m, order({}, { start_at: hoursAhead(-5), end_at: hoursAhead(-4) })),
    ).toEqual([422, ["pickup.start_at:slotInvalid"]]);
    expect(
      await refusals(m, order({ parcels: [{ weight_g: 500, cod_millimes: 999_999_999 }] })),
    ).toEqual([422, ["parcels:codAboveCeiling"]]);
    expect(await refusals(m, order({ content: "a\u0000b" }))).toEqual([400, ["content:invalid"]]);
    // #567: a test order is stored as `jsonb`, which refuses half an emoji; a live key answers the same.
    const half = order({ recipient: { ...order().recipient, name: "Client a\ud83d" } });
    expect(await refusals(m, half)).toEqual([400, ["recipient.name:invalid"]]);

    const limited = await merchant();
    await contract(limited, 1);
    expect(await refusals(limited, order({ payment_mode: "account" }))).toEqual([
      422,
      ["payment_mode:creditLimitExceeded"],
    ]);
    expect(await refusals(await merchant(false), order())).toEqual([
      422,
      ["account:phoneNotVerified"],
    ]);
    const suspended = await merchant();
    await q(
      "update core.companies set suspended_at = now(), suspension_reason = 'Essai' where id = $1",
      [suspended.company],
    );
    expect(await refusals(suspended, order())).toEqual([422, ["account:accountSuspended"]]);
  });

  it("PRO-07: the newest 200 test orders of a company are kept, and those over 30 days are purged", async () => {
    const m = await merchant();
    const other = await merchant();
    const k = await newKey(m, "test");
    const fill = (company: string, n: number, age: string) =>
      q(
        `insert into core.partner_test_orders (id, company_id, scope, answer, created_at)
           select gen_random_uuid(), $1, gen_random_uuid()::text, '{}'::jsonb, now() - $3::interval - (i || ' seconds')::interval
             from generate_series(1, $2) i`,
        [company, n, age],
      );
    await fill(m.company, 200, "1 hour");
    await fill(other.company, 3, "31 days");
    const made = (await send(k.secret)).json();
    expect(await testsOf(m)).toBe(200);
    expect(await testsOf(other)).toBe(3);
    expect((await web(m, "GET", "/v1/me/test-orders")).json()[0]).toEqual(made);
    await fill(other.company, 1, "29 days");
    expect(await purgeTestOrders(workerDb)).toBe(3);
    expect([await testsOf(m), await testsOf(other)]).toEqual([200, 1]);
  });
});

describe("PRO-07 the shop's reference and the tracking page (QA5)", () => {
  it("PRO-07: the reference is stored, given back, listed and filtered, with a live key and with a test key; it is not unique", async () => {
    for (const mode of ["live", "test"] as const) {
      const m = await merchant();
      const k = await newKey(m, mode);
      const made: any[] = [];
      for (const reference of ["CMD 1001", "CMD 1001", "CMD 1002", undefined]) {
        const res = await send(k.secret, order(reference === undefined ? {} : { reference }));
        expect(res.statusCode, res.body).toBe(201);
        made.push(res.json());
      }
      expect(made.map((o) => o.reference)).toEqual(["CMD 1001", "CMD 1001", "CMD 1002", null]);
      expect((await partner(k.secret, "GET", `/v1/partner/orders/${made[0].id}`)).json()).toEqual(
        made[0],
      );
      const list = async (query: string) =>
        (await partner(k.secret, "GET", `/v1/partner/orders?${query}`)).json();
      expect((await list("limit=10")).items.map((o: any) => o.id)).toEqual(
        made.map((o) => o.id).reverse(),
      );
      const first = await list("reference=CMD%201001&limit=1");
      const rest = await list(`reference=CMD%201001&limit=1&cursor=${first.next_cursor}`);
      expect([...first.items, ...rest.items]).toEqual([made[1], made[0]]);
      expect(rest.next_cursor).toBeNull();
      // SEC8: a reference is stored without direction controls, and looked for without them.
      const marked = await list("reference=%E2%80%8FCMD%201001&limit=1");
      expect(marked).toEqual(first);
      for (const none of ["cmd%201001", "CMD", "CMD%201003"])
        expect((await list(`reference=${none}`)).items, none).toEqual([]);
      // another company with the same reference sees nothing of this one
      const other = await newKey(await merchant(), mode);
      const theirs = await partner(other.secret, "GET", "/v1/partner/orders?reference=CMD%201001");
      expect(theirs.json().items).toEqual([]);
    }
  });

  it("PRO-07: a blank, too long or unstorable reference is 400 on reference in both modes, in the body and in the query; nothing is made", async () => {
    const m = await merchant();
    for (const mode of ["live", "test"] as const) {
      const k = await newKey(m, mode);
      for (const reference of ["", "   ", "a".repeat(101), "a\u0000b", "a\ud83d", 12, null]) {
        const res = await send(k.secret, order({ reference }));
        expect([res.statusCode, res.json().error?.fields?.[0]?.name], String(reference)).toEqual([
          400,
          "reference",
        ]);
      }
      for (const query of ["", "%20", "a".repeat(101), "a%00b"]) {
        const res = await partner(k.secret, "GET", `/v1/partner/orders?reference=${query}`);
        expect([res.statusCode, res.json().error?.fields?.[0]?.name], query).toEqual([
          400,
          "reference",
        ]);
      }
      expect((await send(k.secret, order({ reference: "a".repeat(100) }))).statusCode).toBe(201);
    }
    expect([await ordersOf(m), await testsOf(m)]).toEqual([1, 1]);
  });

  it("PRO-07 R202: the same Idempotency-Key with another reference is 409", async () => {
    const m = await merchant();
    for (const mode of ["live", "test"] as const) {
      const k = await newKey(m, mode);
      const idem = randomUUID();
      const made = await send(k.secret, order({ reference: "A-1" }), idem);
      expect((await send(k.secret, order({ reference: "A-1" }), idem)).json()).toEqual(made.json());
      expect(code(await send(k.secret, order({ reference: "A-2" }), idem))).toEqual([
        409,
        "KEY_REUSED",
      ]);
    }
    expect([await ordersOf(m), await testsOf(m)]).toEqual([1, 1]);
  });

  it("PRO-07: tracking_url is the public page of the number, never the recipient's link; null for a test order", async () => {
    const m = await merchant();
    const live = await newKey(m, "live");
    const trial = await newKey(m, "test");
    const real = (await send(live.secret)).json();
    expect(real.tracking_url).toBe(`${ORIGIN}/fr/suivi?n=${real.tracking_number}`);
    expect(real.tracking_url).not.toContain("/d/");
    expect(real.weight_price).toBeNull();
    const test = (await send(trial.secret)).json();
    expect([test.tracking_url, test.weight_price, test.reference]).toEqual([null, null, null]);
  });

  it("PRO-07: a test order stored before these fields reads them as null", async () => {
    const m = await merchant();
    const k = await newKey(m, "test");
    const made = (await send(k.secret, order({ reference: "B-1" }))).json();
    await q(
      "update core.partner_test_orders set answer = answer - 'reference' - 'tracking_url' - 'weight_price' where company_id = $1",
      [m.company],
    );
    const old = { ...made, reference: null };
    expect((await partner(k.secret, "GET", `/v1/partner/orders/${made.id}`)).json()).toEqual(old);
    expect((await partner(k.secret, "GET", "/v1/partner/orders")).json().items).toEqual([old]);
    expect((await web(m, "GET", "/v1/me/test-orders")).json()).toEqual([old]);
  });
});

/** The parcel is taken and weighed heavier than declared, by an agent: a price waits for the merchant (R208). */
async function weighed(orderId: string, extra = 3000) {
  await q(
    "update core.parcels set status = 'taken', weight_measured_g = 5000 where order_id = $1",
    [orderId],
  );
  await q("update core.orders set status = 'picked_up' where id = $1", [orderId]);
  const parcel = (await q("select id from core.parcels where order_id = $1", [orderId])).rows[0]
    .id as string;
  const agent = await account(testDb, "agent");
  await appDb.withActor({ userId: agent, accountId: agent, role: "agent" }, (tx) =>
    tx.execute(sql`select core.price_parcel_weight(${parcel}::uuid, ${extra}::bigint, now())`),
  );
}
const answer = (key: string, id: string, decision: "accept" | "refuse", total_millimes: number) =>
  partner(key, "POST", `/v1/partner/orders/${id}/weight-price`, {
    body: { decision, total_millimes },
  });
const pricesOf = async (orderId: string) =>
  (
    await q("select status from core.order_weight_prices where order_id = $1 order by seq", [
      orderId,
    ])
  ).rows.map((r) => r.status as string);

describe("R208 PRO-07 EX13 the price after weighing, by API (QA5)", () => {
  it("R208: the order says the price that waits; refused then accepted, each replayed by state", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    const made = (await send(k.secret, order({ reference: "W-1" }))).json();
    const old = made.total_millimes as number;
    await weighed(made.id);
    const read = async () =>
      (await partner(k.secret, "GET", `/v1/partner/orders/${made.id}`)).json();
    const waiting = await read();
    expect(waiting).toMatchObject({
      total_millimes: old,
      weight_price: {
        status: "pending",
        previous_total_millimes: old,
        total_millimes: old + 3000,
        answered_at: null,
      },
    });
    expect(
      (await partner(k.secret, "GET", "/v1/partner/orders?reference=W-1")).json().items,
    ).toEqual([waiting]);

    expect(problem(await answer(k.secret, made.id, "accept", old))).toEqual([
      422,
      ["total_millimes:quoteChanged"],
    ]);
    const refused = await answer(k.secret, made.id, "refuse", old + 3000);
    expect(refused.statusCode, refused.body).toBe(200);
    expect(refused.json().status).toBe("refused");
    expect((await answer(k.secret, made.id, "refuse", old + 3000)).json()).toEqual(refused.json());

    const accepted = await answer(k.secret, made.id, "accept", old + 3000);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().status).toBe("accepted");
    expect((await answer(k.secret, made.id, "accept", old + 3000)).json()).toEqual(accepted.json());
    expect(await read()).toMatchObject({
      total_millimes: old + 3000,
      weight_price: accepted.json(),
    });
    expect(await pricesOf(made.id)).toEqual(["accepted"]);
    expect(problem(await answer(k.secret, made.id, "refuse", old + 3000))).toEqual([
      409,
      ["decision:notWaiting"],
    ]);
  });

  it("R208: no price waits is 409 notWaiting, for a live order and for a test order", async () => {
    const m = await merchant();
    for (const mode of ["live", "test"] as const) {
      const k = await newKey(m, mode);
      const made = (await send(k.secret)).json();
      expect(problem(await answer(k.secret, made.id, "accept", made.total_millimes))).toEqual([
        409,
        ["decision:notWaiting"],
      ]);
    }
  });

  it("R208: a driver on the delivery: accept is 409 deliveryRunning, nothing written", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    const made = (await send(k.secret)).json();
    await weighed(made.id);
    await q(
      "insert into core.missions (order_id, kind, status, accepted_at) values ($1, 'delivery', 'accepted', now())",
      [made.id],
    );
    expect(problem(await answer(k.secret, made.id, "accept", made.total_millimes + 3000))).toEqual([
      409,
      ["decision:deliveryRunning"],
    ]);
    expect(await pricesOf(made.id)).toEqual(["pending"]);
  });

  it("EX13: another company, the other mode, an unknown id or a revoked key answers no price; nothing is written", async () => {
    const m = await merchant();
    const other = await merchant();
    // the person who made the other key is also a member of the company of the order: the key's company decides
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [m.company, other.id],
    );
    const live = await newKey(m, "live");
    const trial = await newKey(m, "test");
    const theirs = (await newKey(other, "live")).secret;
    const made = (await send(live.secret)).json();
    const test = (await send(trial.secret)).json();
    await weighed(made.id);
    const total = (made.total_millimes as number) + 3000;
    for (const [key, id] of [
      [theirs, made.id],
      [trial.secret, made.id],
      [live.secret, test.id],
      [live.secret, randomUUID()],
    ] as const)
      expect(code(await answer(key, id, "accept", total))).toEqual([404, "NOT_FOUND"]);
    await web(m, "DELETE", `/v1/me/api-keys/${live.id}`);
    expect(code(await answer(live.secret, made.id, "accept", total))).toEqual([
      401,
      "AUTH_REQUIRED",
    ]);
    expect(await pricesOf(made.id)).toEqual(["pending"]);
    const answered = "entity_id = $1 and action in ('weightPriceAccepted', 'weightPriceRefused')";
    expect(await count("gestion.audit_events", answered, [made.id])).toBe(0);
  });
});

describe("PRO-07 EX13 the limits and the logs", () => {
  it("PRO-07: the 61st request of a minute is 429 with Retry-After; the test keys are counted apart", async () => {
    const m = await merchant();
    const live = await newKey(m, "live");
    const second = await newKey(m, "live");
    const k = await newKey(m, "test");
    for (let i = 0; i < 60; i++)
      expect(
        (await partner(i % 2 ? live.secret : second.secret, "GET", "/v1/partner/orders"))
          .statusCode,
      ).toBe(200);
    const over = await partner(live.secret, "GET", "/v1/partner/orders");
    expect(code(over)).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    expect((await partner(k.secret, "GET", "/v1/partner/orders")).statusCode).toBe(200);
  });

  it("EX13: the 21st wrong key from one address is 429; a missing header is not counted, a working key is never blocked", async () => {
    const m = await merchant();
    const k = await newKey(m, "live");
    const call = (key: string | null) =>
      partner(key, "GET", "/v1/partner/orders", { ip: "10.61.0.1" });
    for (let i = 0; i < 25; i++) expect((await call(null)).statusCode).toBe(401);
    for (let i = 0; i < 20; i++)
      expect((await call(i % 2 ? `fg_live_${"0".repeat(64)}` : "faux")).statusCode).toBe(401);
    const over = await call("faux");
    expect(code(over)).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    expect((await call(k.secret)).statusCode).toBe(200);
  });

  it("EX13: no log line holds a key or its hash, the 500 of a failed write included", async () => {
    const m = await merchant();
    const k = await newKey(m, "test");
    await q(
      `create function public.boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$`,
    );
    await q(
      "create trigger boom before insert on core.partner_test_orders for each row execute function public.boom()",
    );
    const before = logged.length;
    const failed = await send(k.secret);
    await q("drop trigger boom on core.partner_test_orders");
    await q("drop function public.boom()");
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain(k.secret.slice(8));
    const lines = logged.slice(before).join("\n");
    expect(lines).toContain("/v1/partner/orders");
    const all = logged.join("\n");
    expect(all).not.toMatch(/fg_(live|test)_[0-9a-f]/);
    expect(all).not.toContain(createHash("sha256").update(k.secret).digest("hex"));
  });
});
