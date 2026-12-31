/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { SAMPLES } from "../files/samples.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { xlsxOf } from "../merchants/import/xlsx-fixture.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ORDER_LIMITS } from "../orders/orders.service.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { approveContract } from "./approve-contract.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";
import { addPriceList, removePriceLists } from "./price-grid.ts";

// MER5 (PRO-02, T08, EX08): the order import over HTTP, against a real database and Redis: the lines go through the code of
// createQuote and createOrder.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 6);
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
    merchantsOptions({ db: appDb, redis, imports: { redis, authSecret: SECRET } }),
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
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Who = { id: string; company: string; phone: string; cookie: string };
/** `approved`: with a contract (R104), so with COD and no cap on the lines (SEC3). */
async function merchant(name = "Boutique Fictive", verified = true, approved = true): Promise<Who> {
  const id = await account(testDb, "merchant");
  const company = (
    await q("insert into core.companies (legal_name) values ($1) returning id", [name])
  ).rows[0].id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, id],
  );
  if (approved) await approveContract(testDb, company);
  if (verified) await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  const row = (
    await q(
      "select phone_e164, extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0];
  const cookie = await new SessionStore(redis).create(id, false, row.v as string);
  return { id, company, phone: row.phone_e164 as string, cookie };
}

const hoursAhead = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const PICKUP = { pickup_start_at: hoursAhead(24), pickup_end_at: hoursAhead(26) };
const fields = (over: Record<string, string> = {}): Record<string, string> => ({
  service: "standard",
  parcel_type: "small",
  payment_mode: "cashPickup",
  pickup_address: "12 Rue de la Boutique Fictive",
  pickup_zone_id: ZONES.alpha,
  ...PICKUP,
  ...over,
});
const HEADER = "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd;Repère;Instructions";
const csvOf = (...lines: string[]) => Buffer.from([HEADER, ...lines].join("\r\n"), "utf8");
const GOOD = "Sami Test;20999101;1 Rue Test;alpha;Livres;1,5;;;";
const GOOD_COD =
  "Nour Test;+216 20 999 102;2 Rue Test;  CITE BRAVO ;Vêtements;0.750;12,345;Près du café;Sonner";

type Res = { statusCode: number; json: () => any };
type Opts = { key?: string; name?: string; file?: Buffer | null };
const send = (
  who: Who | null,
  file: Buffer | null,
  over: Record<string, string> = {},
  o: Opts = {},
) => {
  const form = multipartForm(
    fields(over),
    file ? [{ filename: o.name ?? "commandes.csv", type: "text/csv", bytes: file }] : [],
  );
  return app.inject({
    method: "POST",
    url: "/v1/order-imports",
    remoteAddress: "10.40.0.1",
    payload: form.payload,
    headers: {
      ...form.headers,
      ...(who ? { cookie: `session=${who.cookie}`, origin: ORIGIN } : {}),
      "idempotency-key": o.key ?? randomUUID(),
    },
  }) as unknown as Promise<Res>;
};
const read = (who: Who, id: string) =>
  app.inject({
    method: "GET",
    url: `/v1/order-imports/${id}`,
    headers: { cookie: `session=${who.cookie}` },
  }) as unknown as Promise<Res>;
const ordersOf = async (who: Who) =>
  (
    await q("select * from core.orders where owner_company_id = $1 order by created_at, id", [
      who.company,
    ])
  ).rows as any[];
const problem = (r: Res) => [
  r.statusCode,
  r.json().error?.fields?.map((f: any) => `${f.name}:${f.reason}`),
];

describe("T08 PRO-02: the good lines pass and every bad line is explained", () => {
  const file = csvOf(
    GOOD, // 2
    ";123;;Nulle Part;Livres;abc;1,2345;;", // 3
    "", // 4: empty, skipped
    GOOD_COD, // 5
    "Lina Test;20999103;3 Rue Test;Bravo town;Meubles;9999;;;", // 6: too heavy
    "Omar Test;20999104;4 Rue Test;ألفا;Bijoux;1;999999;;", // 7: COD above the ceiling
  );

  it("T08: the good lines become orders, each bad line says which column and why, one never stops the others", async () => {
    const m = await merchant("Societe Import");
    const res = await send(m, file, {}, { name: "été.csv" });
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const report = res.json();
    expect(report).toMatchObject({
      file_name: "été.csv",
      dry_run: false,
      line_count: 5,
      valid_count: 2,
      refused_count: 3,
    });
    const orders = await ordersOf(m);
    expect(orders).toHaveLength(2);
    expect(report.lines.map((l: any) => [l.line, l.status, l.errors])).toEqual([
      [2, "created", []],
      [
        3,
        "refused",
        [
          { name: "name", reason: "required" },
          { name: "phone", reason: "invalid" },
          { name: "address", reason: "required" },
          { name: "city", reason: "outOfZone" },
          { name: "weight_kg", reason: "notNumber" },
          { name: "cod_tnd", reason: "notNumber" },
        ],
      ],
      [5, "created", []],
      [6, "refused", [{ name: "weight_kg", reason: "tooHeavy" }]],
      [7, "refused", [{ name: "cod_tnd", reason: "codAboveCeiling" }]],
    ]);
    expect(report.lines[1]).toMatchObject({
      recipient_name: null,
      city: "Nulle Part",
      price_millimes: null,
      order_id: null,
      tracking_number: null,
    });
    for (const line of [report.lines[0], report.lines[2]]) {
      const order = orders.find((o) => o.id === line.order_id);
      expect(order.tracking_number).toBe(line.tracking_number);
      expect(Number(order.total_millimes)).toBe(line.price_millimes);
      expect(order).toMatchObject({
        sender_name: "Societe Import",
        sender_phone: m.phone,
        payment_mode: "cashPickup",
        service: "standard",
      });
    }
    expect(report.total_millimes).toBe(
      report.lines[0].price_millimes + report.lines[2].price_millimes,
    );
    const second = (
      await q(
        `select p.weight_declared_g, p.cod_millimes, o.arrival_zone_id, o.delivery_instructions, r.phone_e164
           from core.orders o join core.parcels p on p.order_id = o.id join core.recipients r on r.id = o.recipient_id
          where o.id = $1`,
        [report.lines[2].order_id],
      )
    ).rows[0];
    expect(second).toMatchObject({
      weight_declared_g: 750,
      arrival_zone_id: ZONES.bravo,
      delivery_instructions: "Sonner",
      phone_e164: "+21620999102",
    });
    expect(Number(second.cod_millimes)).toBe(12345);
    // the outbox SMS of createOrder, one for each order
    const sms = await q(
      "select count(*)::int as n from core.outbox where topic = 'sms.tracking' and payload->>'order_id' = any($1)",
      [orders.map((o) => o.id)],
    );
    expect(sms.rows[0].n).toBe(2);
    // CLX1: no confirmation e-mail per line of a file (PROVISIONAL).
    const mail = await q(
      "select count(*)::int as n from core.outbox where topic = 'email.orderConfirmation'",
    );
    expect(mail.rows[0].n).toBe(0);
    const confirmations = await q(
      "select count(*)::int as n from core.outbox where topic = 'sms.orderCreated'",
    );
    expect(confirmations.rows[0].n).toBe(0);
    expect((await read(m, report.id)).json()).toEqual(report);
  });

  it("T08 R202: the same key and file answers the same report and creates nothing more; another file is KEY_REUSED", async () => {
    const m = await merchant();
    const key = randomUUID();
    const first = await send(m, file, {}, { key });
    const again = await send(m, file, {}, { key });
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json()).toEqual(first.json());
    expect(await ordersOf(m)).toHaveLength(2);
    const other = await send(m, csvOf(GOOD), {}, { key });
    expect([other.statusCode, other.json().error.code]).toEqual([409, "KEY_REUSED"]);
    expect(await ordersOf(m)).toHaveLength(2);
  });

  it("T08 R202: a call that fails after the orders were written is taken up again by the same key: no line twice", async () => {
    const m = await merchant();
    const key = randomUUID();
    await q(
      `create function public.boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$`,
    );
    await q(
      "create trigger boom before insert on core.order_imports for each row execute function public.boom()",
    );
    const failed = await send(m, csvOf(GOOD, GOOD_COD), {}, { key });
    await q("drop trigger boom on core.order_imports");
    await q("drop function public.boom()");
    expect(failed.statusCode).toBe(500);
    const before = await ordersOf(m);
    expect(before).toHaveLength(2);
    const retried = await send(m, csvOf(GOOD, GOOD_COD), {}, { key });
    expect(retried.statusCode, JSON.stringify(retried.json())).toBe(201);
    expect(retried.json().lines.map((l: any) => l.order_id)).toEqual(before.map((o) => o.id));
    expect(await ordersOf(m)).toHaveLength(2);
  });

  /** A first send that wrote its first order and died on the second: the merchant got a 500. */
  async function lostSend(m: Awaited<ReturnType<typeof merchant>>, key: string, fields = {}) {
    await q(
      `create function public.boom() returns trigger language plpgsql as $$ begin
         if exists (select 1 from core.orders where owner_company_id = new.owner_company_id) then raise exception 'boom'; end if;
         return new; end $$`,
    );
    await q(
      "create trigger boom before insert on core.orders for each row execute function public.boom()",
    );
    const failed = await send(m, csvOf(GOOD, GOOD_COD), fields, { key });
    await q("drop trigger boom on core.orders");
    await q("drop function public.boom()");
    expect(failed.statusCode).toBe(500);
    const written = await ordersOf(m);
    expect(written).toHaveLength(1);
    return written[0];
  }

  it("R202 RV-39: a retry that the file rules would refuse now still names the orders the first send created", async () => {
    const m = await merchant();
    const key = randomUUID();
    const kept = await lostSend(m, key);
    await q("update core.accounts set phone_verified_at = null where id = $1", [m.id]);
    const retried = await send(m, csvOf(GOOD, GOOD_COD), {}, { key });
    expect(retried.statusCode, JSON.stringify(retried.json())).toBe(201);
    const lines = retried.json().lines;
    expect(lines.find((l: any) => l.order_id === kept.id)).toMatchObject({ status: "created" });
    expect(lines.filter((l: any) => l.status === "refused").map((l: any) => l.errors)).toEqual([
      [{ name: "order", reason: "phoneNotVerified" }],
    ]);
    expect(await ordersOf(m)).toHaveLength(1);
    // Nothing written under another key: the same state is a refusal of the whole file.
    const other = await send(m, csvOf(GOOD, GOOD_COD), {});
    expect(problem(other)).toEqual([422, ["account:phoneNotVerified"]]);
  });

  it("R202 RV-05: a retry whose total changed creates nothing more and reports the orders that exist", async () => {
    // The standard price without packaging moves for everyone, and moves back at the end.
    const raise = async (by: number) => {
      const current = (
        await q(
          `select millimes::int as millimes from core.prices where price_list_id = core.price_scope_current(null, now())
             and service_code = 'standard' and zone_id is null and not with_packaging`,
        )
      ).rows[0].millimes as number;
      return addPriceList(q, [{ service: "standard", millimes: current + by }]);
    };
    const m = await merchant();
    const key = randomUUID();
    const total = (await send(m, csvOf(GOOD, GOOD_COD), { dry_run: "true" })).json().total_millimes;
    const fields = { accepted_total_millimes: String(total) };
    await lostSend(m, key, fields);
    const raised = await raise(500);
    const retried = await send(m, csvOf(GOOD, GOOD_COD), fields, { key });
    await removePriceLists(q, [raised]);
    expect(retried.statusCode, JSON.stringify(retried.json())).toBe(201);
    expect(retried.json()).toMatchObject({ valid_count: 1, refused_count: 1 });
    expect(retried.json().lines.flatMap((l: any) => l.errors)).toEqual([
      { name: "order", reason: "quoteChanged" },
    ]);
    expect(await ordersOf(m)).toHaveLength(1);
  });

  it("T08 P03: a dry run checks and prices every line and creates nothing; its total is what the real send must accept", async () => {
    const m = await merchant();
    const dry = await send(m, file, { dry_run: "true", accepted_total_millimes: "1" });
    expect(dry.statusCode, JSON.stringify(dry.json())).toBe(201);
    const report = dry.json();
    expect(report).toMatchObject({ dry_run: true, valid_count: 2, refused_count: 3 });
    expect(report.lines.map((l: any) => [l.status, l.order_id, l.price_millimes !== null])).toEqual(
      [
        ["valid", null, true],
        ["refused", null, false],
        ["valid", null, true],
        ["refused", null, false],
        ["refused", null, false],
      ],
    );
    expect(await ordersOf(m)).toHaveLength(0);
    expect((await read(m, report.id)).json()).toEqual(report);

    const wrong = await send(m, file, {
      accepted_total_millimes: String(report.total_millimes + 1),
    });
    expect(problem(wrong)).toEqual([422, ["accepted_total_millimes:quoteChanged"]]);
    expect(await ordersOf(m)).toHaveLength(0);
    const text = await send(m, file, { accepted_total_millimes: "12.5" });
    expect(problem(text)).toEqual([400, ["accepted_total_millimes:type"]]);
    const real = await send(m, file, { accepted_total_millimes: String(report.total_millimes) });
    expect(real.statusCode, JSON.stringify(real.json())).toBe(201);
    expect(real.json().total_millimes).toBe(report.total_millimes);
    expect(await ordersOf(m)).toHaveLength(2);
  });

  it("T08: an Excel file is read from its first bytes, whatever its name", async () => {
    const m = await merchant();
    const xlsx = xlsxOf([
      ["name", "phone", "address", "city", "content", "weight_kg", "cod_tnd"],
      [
        { shared: "Sami Test" },
        20999101,
        "1 Rue Test",
        "Alpha",
        "Livres",
        { raw: "1.1000000000000001" },
        5.5,
      ],
    ]);
    const res = await send(m, xlsx, {}, { name: "liste.bin" });
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect(res.json()).toMatchObject({ valid_count: 1, refused_count: 0 });
    const p = (
      await q(
        "select p.weight_declared_g, p.cod_millimes from core.parcels p where p.order_id = $1",
        [res.json().lines[0].order_id],
      )
    ).rows[0];
    expect([p.weight_declared_g, Number(p.cod_millimes)]).toEqual([1100, 5500]);
  });

  it("T08: a service with no price refuses each line on `order`, and the lines are not limited per address", async () => {
    const m = await merchant();
    // express has no price from now on
    await addPriceList(q, [{ service: "express", millimes: null }], {
      validFrom: new Date(Date.now() - 1000),
    });
    const none = await send(m, csvOf(GOOD), { service: "express", dry_run: "true" });
    expect(none.json().lines[0].errors).toEqual([{ name: "order", reason: "priceUnavailable" }]);
    // more lines than the per-IP limit of the public quote (120 a minute)
    const many = await send(m, csvOf(...Array.from({ length: 130 }, () => GOOD)), {
      dry_run: "true",
    });
    expect(many.json()).toMatchObject({ valid_count: 130, refused_count: 0 });
  }, 60_000);

  it("R206: the lines of an import are priced on the grid of the merchant's contract", async () => {
    const m = await merchant("Boutique Fictive", true, false);
    const general = (await send(m, csvOf(GOOD), { dry_run: "true" })).json().total_millimes;
    const author = await account(testDb, "operations");
    const contract = (
      await q(
        `insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by)
           values ($1, 0, 30, 'weekly', $2) returning id`,
        [m.company, author],
      )
    ).rows[0].id as string;
    await q(
      "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() - interval '1 minute' where id = $1",
      [contract, author],
    );
    await addPriceList(q, [{ service: "standard", millimes: general - 1000 }], {
      contractId: contract,
      validFrom: new Date(Date.now() - 1000),
    });
    const res = await send(m, csvOf(GOOD), {});
    expect(res.json()).toMatchObject({
      total_millimes: general - 1000,
      lines: [{ status: "created", price_millimes: general - 1000 }],
    });
  });

  it("T08 #733: each line counts as an order of the day; past the limit a line is refused and the others stay", async () => {
    const m = await merchant();
    const before = new Set(await redis.keys("rl:orders-day:*"));
    expect((await send(m, csvOf(GOOD))).json()).toMatchObject({ valid_count: 1 });
    const key = (await redis.keys("rl:orders-day:*")).filter((k) => !before.has(k));
    expect(key).toHaveLength(1);
    expect(await redis.get(key[0]!)).toBe("1");
    await redis.set(key[0]!, ORDER_LIMITS.company.limit - 1, "KEEPTTL");
    const report = (await send(m, csvOf(GOOD, GOOD))).json();
    expect(report.lines.map((l: any) => [l.status, l.errors])).toEqual([
      ["created", []],
      ["refused", [{ name: "order", reason: "dailyLimit" }]],
    ]);
    expect(await ordersOf(m)).toHaveLength(2);
  });

  it("R104 T08: on account only with an approved contract", async () => {
    const m = await merchant("Boutique Fictive", true, false);
    const refused = await send(m, csvOf(GOOD), { payment_mode: "account" });
    expect(problem(refused)).toEqual([422, ["payment_mode:contractRequired"]]);
    const ops = await account(testDb, "operations");
    const contract = (
      await q(
        `insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by)
         values ($1, 5000000, 30, 'weekly', $2) returning id`,
        [m.company, ops],
      )
    ).rows[0].id as string;
    await q(
      "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
      [contract, ops],
    );
    const ok = await send(m, csvOf(GOOD), { payment_mode: "account" });
    expect(ok.json()).toMatchObject({ valid_count: 1 });
    expect((await ordersOf(m))[0].payment_mode).toBe("account");
  });
});

describe("PRO-02: a refusal of the whole file writes nothing", () => {
  const written = async () =>
    (
      await q(
        "select (select count(*) from core.orders)::int as o, (select count(*) from core.order_imports)::int as i",
      )
    ).rows[0];
  const big = (size: number) => {
    const head = csvOf(GOOD);
    return Buffer.concat([head, Buffer.alloc(size - head.length, "\n")]);
  };

  it("400 on the file and on the missing columns", async () => {
    const m = await merchant();
    const before = await written();
    const cases: [Buffer | null, string[]][] = [
      [null, ["file:required"]],
      [SAMPLES["image/png"], ["file:invalidType"]],
      [SAMPLES["application/pdf"], ["file:invalidType"]],
      [Buffer.alloc(0), ["file:empty"]],
      [csvOf(), ["file:empty"]],
      [Buffer.from([0x6e, 0x6f, 0x6d, 0x0a, 0xff, 0xfe]), ["file:unreadable"]],
      [Buffer.from("PK\x03\x04 broken"), ["file:unreadable"]],
      [csvOf(...Array.from({ length: 1001 }, () => GOOD)), ["file:tooManyLines"]],
      [big(10 * 1024 * 1024 + 1), ["file:tooLarge"]],
      [
        Buffer.from("nom;adresse\nSami;Rue"),
        [
          "columns.phone:required",
          "columns.city:required",
          "columns.content:required",
          "columns.weight_kg:required",
        ],
      ],
    ];
    for (const [file, fields] of cases)
      expect(problem(await send(m, file)), fields[0]).toEqual([400, fields]);
    const many = await send(m, csvOf(...Array.from({ length: 1001 }, () => GOOD)));
    expect(many.json().error.fields[0].details).toEqual({ max: 1000 });
    expect(await written()).toEqual(before);
    // the limit of this route is 10 MB, not the 5 MB of the other uploads
    const ten = await send(m, big(10 * 1024 * 1024), { dry_run: "true" });
    expect(ten.statusCode, JSON.stringify(ten.json())).toBe(201);
  }, 60_000);

  it("400 on a text field, 422 on the shared fields", async () => {
    const m = await merchant();
    const unverified = await merchant("Non Verifie", false);
    const before = await written();
    expect(problem(await send(m, csvOf(GOOD), { service: "scheduled" }))).toEqual([
      400,
      ["service:enum"],
    ]);
    expect(problem(await send(m, csvOf(GOOD), { pickup_address: "a\u0000b" }))).toEqual([
      400,
      ["pickup_address:invalid"],
    ]);
    expect(problem(await send(m, csvOf(GOOD), { pickup_zone_id: randomUUID() }))).toEqual([
      422,
      ["pickup_zone_id:outOfZone"],
    ]);
    expect(problem(await send(m, csvOf(GOOD), { pickup_end_at: PICKUP.pickup_start_at }))).toEqual([
      422,
      ["pickup_start_at:slotInvalid"],
    ]);
    expect(problem(await send(unverified, csvOf(GOOD)))).toEqual([
      422,
      ["account:phoneNotVerified"],
    ]);
    expect(await written()).toEqual(before);
  });
});

describe("EX08: only the merchant's own company", () => {
  it("EX08: another company's report is 404 like an unknown id; no session is 401, a customer 403", async () => {
    const a = await merchant();
    const b = await merchant();
    const report = (await send(a, csvOf(GOOD), { dry_run: "true" })).json();
    expect((await read(a, report.id)).statusCode).toBe(200);
    for (const id of [report.id, randomUUID()]) {
      const res = await read(b, id);
      expect([res.statusCode, res.json().error.code]).toEqual([404, "NOT_FOUND"]);
    }
    expect((await send(null, csvOf(GOOD))).statusCode).toBe(401);
  });

  it("EX08 RV-21: the app login writes no report, reads only its company's, and the definer refuses another company's order", async () => {
    const a = await merchant();
    const b = await merchant();
    const report = (await send(a, csvOf(GOOD))).json();
    const as = (who: Who) => ({
      userId: who.id,
      accountId: who.company,
      role: "merchant" as const,
    });
    const { sql } = await import("drizzle-orm");
    const count = (who: Who) =>
      appDb.withActor(as(who), async (tx) => {
        const r = await tx.execute(
          sql`select (select count(*) from core.order_imports)::int as i, (select count(*) from core.order_import_lines)::int as l`,
        );
        return r.rows[0];
      });
    expect(await count(a)).toEqual({ i: 1, l: 1 });
    expect(await count(b)).toEqual({ i: 0, l: 0 });
    await expect(
      appDb.withActor(as(a), (tx) =>
        tx.execute(sql`update core.order_imports set total_millimes = 0`),
      ),
    ).rejects.toThrow();
    const line = [
      {
        line: 2,
        status: "created",
        price_millimes: 1,
        order_id: report.lines[0].order_id,
        tracking_number: "x",
        errors: [],
      },
    ];
    await expect(
      appDb.withActor(as(b), (tx) =>
        tx.execute(
          sql`select core.record_order_import(${randomUUID()}::uuid, 'x', false, now(), ${JSON.stringify(line)}::jsonb, '[]'::jsonb, null::jsonb)`,
        ),
      ),
    ).rejects.toThrow();
    expect(await count(b)).toEqual({ i: 0, l: 0 });
  });
});

describe("RA13 R504 R505: a file announces the later fees of its orders", () => {
  const NAMES = ["retry_fee_millimes", "return_fee_millimes", "travel_fee_millimes"] as const;
  type Fees = Record<(typeof NAMES)[number], number>;
  const inForce = async (): Promise<Fees> => {
    const row = (await q(`select ${NAMES.join(", ")} from core.pricing_settings`)).rows[0] as any;
    return Object.fromEntries(NAMES.map((n) => [n, Number(row[n])])) as Fees;
  };
  const set = (fees: Fees) =>
    q(
      `update core.pricing_settings set retry_fee_millimes = $1, return_fee_millimes = $2, travel_fee_millimes = $3`,
      NAMES.map((n) => fees[n]),
    );
  /** The settings as they were, whatever the test did. */
  const restoring = async (work: (before: Fees) => Promise<void>) => {
    const before = await inForce();
    try {
      await work(before);
    } finally {
      await set(before);
    }
  };
  const moved = (f: Fees): Fees => ({
    retry_fee_millimes: f.retry_fee_millimes + 700,
    return_fee_millimes: f.return_fee_millimes + 800,
    travel_fee_millimes: f.travel_fee_millimes + 900,
  });
  const accepted = (report: any): Record<string, string> => ({
    accepted_total_millimes: String(report.total_millimes),
    ...Object.fromEntries(NAMES.map((n) => [`accepted_${n}`, String(report.announced_fees[n])])),
  });
  const kept = (order: any) => Object.fromEntries(NAMES.map((n) => [n, Number(order[n])]));
  const file = csvOf(GOOD, GOOD_COD);

  it("RA13 R504 R505: the dry run shows the fees of the settings and the stored report names them", () =>
    restoring(async (before) => {
      await set(moved(before));
      const m = await merchant();
      const report = (await send(m, file, { dry_run: "true" })).json();
      expect(report.announced_fees).toEqual(moved(before));
      expect((await read(m, report.id)).json()).toEqual(report);
    }));

  it.each(NAMES)(
    "RA13 R504 R505: %s changed between the check and the import is 422, nothing created",
    (name) =>
      restoring(async (before) => {
        const m = await merchant();
        const dry = (await send(m, file, { dry_run: "true" })).json();
        await set({ ...before, [name]: before[name] + 250 });
        const refused = await send(m, file, accepted(dry));
        expect(problem(refused)).toEqual([422, [`accepted_${name}:quoteChanged`]]);
        expect(await ordersOf(m)).toHaveLength(0);
        const again = (await send(m, file, { dry_run: "true" })).json();
        expect(again.announced_fees[name]).toBe(before[name] + 250);
        const real = await send(m, file, accepted(again));
        expect(real.statusCode, JSON.stringify(real.json())).toBe(201);
        expect(await ordersOf(m)).toHaveLength(2);
      }),
  );

  it("RA13 R504 R505: an imported order keeps the fees shown when the settings change afterwards", () =>
    restoring(async (before) => {
      const m = await merchant();
      const dry = (await send(m, file, { dry_run: "true" })).json();
      const report = (await send(m, file, accepted(dry))).json();
      await set(moved(before));
      const orders = await ordersOf(m);
      expect(orders).toHaveLength(2);
      for (const order of orders) expect(kept(order)).toEqual(before);
      expect((await read(m, report.id)).json().announced_fees).toEqual(before);
    }));

  it("RA13 R504 R505 R202: after a lost answer and new fees, the retry keeps the old ones and refuses the rest once", () =>
    restoring(async (before) => {
      const m = await merchant();
      const key = randomUUID();
      const dry = (await send(m, file, { dry_run: "true" })).json();
      await q(
        `create function public.boom() returns trigger language plpgsql as $$ begin
           if exists (select 1 from core.orders where owner_company_id = new.owner_company_id) then raise exception 'boom'; end if;
           return new; end $$`,
      );
      await q(
        "create trigger boom before insert on core.orders for each row execute function public.boom()",
      );
      const failed = await send(m, file, accepted(dry), { key });
      await q("drop trigger boom on core.orders");
      await q("drop function public.boom()");
      expect(failed.statusCode).toBe(500);
      await set(moved(before));
      const retried = await send(m, file, accepted(dry), { key });
      expect(retried.statusCode, JSON.stringify(retried.json())).toBe(201);
      expect(retried.json().announced_fees).toEqual(before);
      expect(retried.json().lines.map((l: any) => [l.status, l.errors])).toEqual([
        ["created", []],
        ["refused", [{ name: "order", reason: "quoteChanged" }]],
      ]);
      expect(await ordersOf(m)).toHaveLength(1);
    }));

  it("RA13 R504 R505: with no accepted fields the import takes the fees in force, which the report names", () =>
    restoring(async (before) => {
      await set(moved(before));
      const m = await merchant();
      const res = await send(m, file);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect(res.json().announced_fees).toEqual(moved(before));
      for (const order of await ordersOf(m)) expect(kept(order)).toEqual(moved(before));
    }));

  it.each(NAMES)("RA13 R504 R505: accepted_%s as 12.5 is 400 `type`", async (name) => {
    const m = await merchant();
    const res = await send(m, file, { [`accepted_${name}`]: "12.5" });
    expect(problem(res)).toEqual([400, [`accepted_${name}:type`]]);
  });

  it("RA13 R504 R505: a report from before reads null fees; a partial set cannot be stored", async () => {
    const m = await merchant();
    const report = (await send(m, file, { dry_run: "true" })).json();
    await expect(
      q("update core.order_imports set retry_fee_millimes = null where id = $1", [report.id]),
    ).rejects.toThrow(/order_imports_fees/);
    await q(
      `update core.order_imports set retry_fee_millimes = null, return_fee_millimes = null, travel_fee_millimes = null
         where id = $1`,
      [report.id],
    );
    expect((await read(m, report.id)).json().announced_fees).toBeNull();
  });

  it("RA13 R504 R505: a dry run with every line refused still names the fees", async () => {
    const m = await merchant();
    const res = await send(m, csvOf(";123;;Nulle Part;Livres;abc;;;"), { dry_run: "true" });
    expect(res.json()).toMatchObject({ valid_count: 0, refused_count: 1 });
    expect(res.json().announced_fees).toEqual(await inForce());
  });
});

describe("FE-03 PRO-02: the weight limit of a parcel type", () => {
  it("FE-03: a line above the limit of the import's parcel type is refused tooHeavy, a line at it is created", async () => {
    const m = await merchant("Societe Limite");
    await q("update core.pricing_settings set parcel_small_max_weight_g = 1500");
    try {
      const res = await send(m, csvOf(GOOD, "Lina Test;20999103;3 Rue Test;alpha;Livres;1,6;;;"));
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect((res.json() as any).lines.map((l: any) => [l.status, l.errors])).toEqual([
        ["created", []],
        ["refused", [{ name: "weight_kg", reason: "tooHeavy" }]],
      ]);
    } finally {
      await q("update core.pricing_settings set parcel_small_max_weight_g = null");
    }
  });
});

/** A pickup point of the company, as PRO-03 stores it. */
const addPoint = (
  company: string,
  o: { line?: string; landmark?: string; pin?: { x: number; y: number }; archived?: boolean } = {},
) =>
  q(
    `insert into core.addresses (owner_company_id, label, line, landmark, location, is_pickup_point, archived_at)
       values ($1, 'Depot', $2, $3, ST_SetSRID(ST_MakePoint($4::float8, $5::float8), 4326)::geography, true, $6)`,
    [
      company,
      o.line ?? "12 Rue de la Boutique Fictive",
      o.landmark ?? "",
      o.pin?.x ?? null,
      o.pin?.y ?? null,
      o.archived ? new Date().toISOString() : null,
    ],
  );
const pickupPins = async (who: Who) =>
  (
    await q(
      `select ST_X(a.location::geometry) as x, ST_Y(a.location::geometry) as y, o.total_millimes::int as total
         from core.orders o join core.addresses a on a.id = o.pickup_address_id where o.owner_company_id = $1`,
      [who.company],
    )
  ).rows as { x: number | null; y: number | null; total: number }[];

describe("PRO-02 PRO-03 CMD-02: the pin of the pickup point the file sends from", () => {
  const PIN = { x: 10.05, y: 36.05 };
  type Setup = (m: Who) => Promise<unknown>;
  const run = async (setup: Setup, over: Record<string, string> = {}) => {
    const m = await merchant();
    await setup(m);
    const res = await send(m, csvOf(GOOD, GOOD_COD), over);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const rows = await pickupPins(m);
    expect(rows).toHaveLength(2);
    return rows;
  };

  it("every order of the file carries the pin of the point with that address and landmark, at the same price", async () => {
    const without = await run(async () => undefined);
    const withPin = await run((m) => addPoint(m.company, { pin: PIN }), {
      pickup_address: "  12 Rue de la Boutique Fictive ",
    });
    expect(without.map((r) => r.x)).toEqual([null, null]);
    expect(withPin.map((r) => ({ x: r.x, y: r.y }))).toEqual([PIN, PIN]);
    expect(withPin.map((r) => r.total).sort()).toEqual(without.map((r) => r.total).sort());
  });

  const NONE: [string, Setup, Record<string, string>?][] = [
    ["the pin lies in another zone", (m) => addPoint(m.company, { pin: { x: 10.15, y: 36.05 } })],
    ["another landmark", (m) => addPoint(m.company, { pin: PIN, landmark: "Porte bleue" })],
    [
      "twins with different pins",
      async (m) => {
        await addPoint(m.company, { pin: PIN });
        await addPoint(m.company, { pin: { x: 10.06, y: 36.05 } });
      },
    ],
    [
      "one twin pinned, the other not",
      async (m) => {
        await addPoint(m.company, { pin: PIN });
        await addPoint(m.company);
      },
    ],
    ["an archived point", (m) => addPoint(m.company, { pin: PIN, archived: true })],
    ["another company's point", async () => addPoint((await merchant()).company, { pin: PIN })],
  ];
  it.each(NONE)("no pin: %s", async (_, setup) => {
    expect((await run(setup)).map((r) => r.x)).toEqual([null, null]);
  });
});

describe("PRO-02: lines already ordered, and the example line of the template", () => {
  const warned = (r: Res) => r.json().lines.map((l: any) => [l.status, l.already_ordered]);

  it("warns on a line like an order of the last 24 hours (phone, address, COD), in the dry run and the real import", async () => {
    const m = await merchant();
    const first = await send(m, csvOf(GOOD_COD));
    expect(warned(first)).toEqual([["created", null]]);
    const tracking = first.json().lines[0].tracking_number as string;
    const again = csvOf(
      GOOD_COD,
      GOOD_COD.replace("12,345", "12,346"), // another COD
      GOOD_COD.replace("2 Rue Test", "22 Rue Test"), // another address
      GOOD_COD.replace("999 102", "999 107"), // another phone
    );
    const dry = await send(m, again, { dry_run: "true" });
    expect(warned(dry)).toEqual([
      ["valid", tracking],
      ["valid", null],
      ["valid", null],
      ["valid", null],
    ]);
    expect((await read(m, dry.json().id)).json()).toEqual(dry.json());
    // a warning only: the order is created
    expect(warned(await send(m, csvOf(GOOD_COD)))).toEqual([["created", tracking]]);
    // another company's orders are not seen
    expect(warned(await send(await merchant(), csvOf(GOOD_COD), { dry_run: "true" }))).toEqual([
      ["valid", null],
    ]);
  });

  it("an older or a canceled order does not warn", async () => {
    const m = await merchant();
    const sent = await send(m, csvOf(GOOD, GOOD_COD));
    const [old, canceled] = sent.json().lines.map((l: any) => l.order_id as string);
    await q("set session_replication_role = replica");
    await q("update core.orders set created_at = now() - interval '25 hours' where id = $1", [old]);
    await q("set session_replication_role = origin");
    await q(
      "update core.orders set status = 'canceled', canceled_at = now(), cancel_fee = 'none' where id = $1",
      [canceled],
    );
    expect(warned(await send(m, csvOf(GOOD, GOOD_COD), { dry_run: "true" }))).toEqual([
      ["valid", null],
      ["valid", null],
    ]);
  });

  it("refuses the example line of the template left as it is", async () => {
    const m = await merchant();
    const res = await send(
      m,
      csvOf("EXEMPLE - à supprimer;+216 20 000 000;1 Rue de l'Exemple;alpha;Vêtements;1,5;0;;"),
      { dry_run: "true" },
    );
    expect(res.json().lines[0]).toMatchObject({
      status: "refused",
      errors: [{ name: "name", reason: "exampleLine" }],
      already_ordered: null,
    });
  });
});
