/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomBytes, randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { approveContract } from "./approve-contract.ts";
import { account } from "./cash-seed.ts";
import { REAL_CAPS, useRealCaps } from "./new-account-caps.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// SEC3 (R104, PRO-07, PRO-02, CMD-03, CMD-06): a company without an approved contract and an account with no delivered order yet, channel by
// channel, over HTTP on a real database. The recurring orders and the linked shops are in their own files.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const { companyOrders, waitingOrders, recipientOrders } = REAL_CAPS;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) =>
  testDb.superClient.query(text, values.length > 0 ? values : undefined);
const square = (lon: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} 36, ${lon + 0.1} 36, ${lon + 0.1} 36.1, ${lon} 36.1, ${lon} 36))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };

beforeAll(async () => {
  useRealCaps();
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1)}, true)`,
    [ZONES.alpha, ZONES.bravo],
  );
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions({ ...deps, limitPerMinute: 10_000 }),
    ordersOptions({ ...deps, webUrl: ORIGIN, guest: auth.csrf }),
    merchantsOptions({
      db: appDb,
      redis,
      webUrl: ORIGIN,
      imports: { redis, authSecret: SECRET },
      webhookSecretKey: randomBytes(32),
    }),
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

type Who = { id: string; phone: string; cookie: string; company: string | null };
type Res = { statusCode: number; json: () => any; body: string };

async function person(role: "individual" | "merchant" | "agent", company?: string): Promise<Who> {
  const id = await account(testDb, role);
  await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  const row = (
    await q(
      "select phone_e164 as phone, extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0];
  const cookie = await new SessionStore(redis).create(id, role === "agent", row.v as string);
  if (role !== "merchant") return { id, phone: row.phone, cookie, company: null };
  const of =
    company ??
    ((await q("insert into core.companies (legal_name) values ('Boutique Fictive') returning id"))
      .rows[0].id as string);
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [of, id],
  );
  return { id, phone: row.phone, cookie, company: of };
}
const merchant = () => person("merchant");
const approve = (m: Who) => approveContract(testDb, m.company!);

const call = (
  who: Who | string | null,
  method: "GET" | "POST" | "DELETE",
  url: string,
  body?: unknown,
  key: string = randomUUID(),
) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.61.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(typeof who === "string"
        ? { authorization: `Bearer ${who}` }
        : {
            origin: ORIGIN,
            ...(who ? { cookie: `session=${who.cookie}` } : {}),
          }),
      ...(method === "POST" ? { "idempotency-key": key } : {}),
    },
  }) as unknown as Promise<Res>;

const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const SLOT = { start_at: at(24), end_at: at(26) };
let phones = 0;
// 2055 is the range of the accounts of cash-seed.ts
const newPhone = () => `+2162056${String(1000 + (phones += 1))}`;

type Opts = {
  recipient?: string;
  cod?: number;
  /** No pin: the order waits for an agent (R209). With pins the system confirms it. */
  waits?: boolean;
  customer?: Who;
};
/** The body of the website's order form, with its quote. */
async function form(who: Who | null, o: Opts = {}) {
  const pin = (x: number) => (o.waits ? {} : { pin: { x, y: 36.05 } });
  const from = { text: "12 Rue Fictive du Test", zone_id: ZONES.alpha, ...pin(10.05) };
  const to = { text: "34 Avenue Fictive", zone_id: ZONES.bravo, ...pin(10.15) };
  const quote = await call(who, "POST", "/v1/quotes", {
    service: "standard",
    parcel_type: "small",
    parcels: [{ weight_g: 1000 }],
    departure: from,
    arrival: to,
    ...(o.customer ? { customer_id: o.customer.id } : {}),
  });
  expect(quote.statusCode, quote.body).toBe(201);
  return {
    quote_id: quote.json().id,
    accepted_total_millimes: quote.json().total_millimes,
    sender: {
      name: "Expéditeur Test",
      phone: (o.customer ?? who)?.phone,
      address: from,
      slot: SLOT,
    },
    recipient: { name: "Destinataire Test", phone: o.recipient ?? newPhone(), address: to },
    parcel: {
      type: "small",
      parcels: [{ weight_g: 1000 }],
      content: "Documents",
      ...(o.cod === undefined ? {} : { cod_millimes: [o.cod] }),
    },
    service: { code: "standard" },
    payment_mode: "cashPickup",
    terms_accepted: true,
    ...(o.customer ? { customer_id: o.customer.id } : {}),
  };
}
const place = async (who: Who, o: Opts = {}) => call(who, "POST", "/v1/orders", await form(who, o));
const placed = async (who: Who, o: Opts = {}) => {
  const res = await place(who, o);
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
};
const many = async (n: number, work: () => Promise<unknown>) => {
  for (let i = 0; i < n; i += 1) await work();
};

const problem = (r: Res) => [
  r.statusCode,
  r.json().error?.fields?.map((f: any) => `${f.name}:${f.reason}`),
];
const NO_COD = [422, ["parcel.cod_millimes:contractRequired"]];
const NO_CONTRACT = [422, ["account:contractRequired"]];
const UNCONFIRMED = [422, ["account:tooManyUnconfirmed"]];
const RECIPIENT = [422, ["recipient.phone:tooManyToRecipient"]];
const ordersOf = async (who: Who) =>
  (
    await q(
      "select count(*)::int as n from core.orders where owner_company_id = $1 or owner_account_id = $2",
      [who.company, who.id],
    )
  ).rows[0].n as number;

describe("SEC3 R104 CMD-06: the website order form", () => {
  it("SEC3 R104: COD waits for the approved contract, and an approved company is not limited", async () => {
    const m = await merchant();
    expect(problem(await place(m, { cod: 5000 }))).toEqual(NO_COD);
    expect(await ordersOf(m)).toBe(0);
    // no COD: the order passes
    await placed(m, { cod: 0 });
    await approve(m);
    const phone = newPhone();
    await many(companyOrders + 1, () => placed(m, { cod: 5000, waits: true, recipient: phone }));
  });

  it("SEC3 R104: a contract that ended without another one closes COD again", async () => {
    const m = await merchant();
    await approve(m);
    await placed(m, { cod: 5000 });
    await q(
      "update core.contracts set status = 'ended', ended_at = now() where company_id = $1 and status = 'approved'",
      [m.company],
    );
    expect(problem(await place(m, { cod: 5000 }))).toEqual(NO_COD);
  });

  it("SEC3 R104: the orders of a day are counted for the company, all its members together, cancelled ones too", async () => {
    const m = await merchant();
    const colleague = await person("merchant", m.company!);
    const first = await placed(m);
    await many(companyOrders - 2, () => placed(m));
    const canceled = await call(m, "POST", `/v1/orders/${first.id}/cancel`, {
      accepted_fee: "none",
    });
    expect(canceled.statusCode, canceled.body).toBe(200);
    await placed(colleague);
    expect(problem(await place(colleague))).toEqual(NO_CONTRACT);
    expect(problem(await place(m))).toEqual(NO_CONTRACT);
    // the day after; the time of an order never changes, so without the triggers
    await q(
      `begin; set local session_replication_role = 'replica';
       update core.orders set created_at = created_at - interval '25 hours' where owner_company_id = '${m.company}'; commit`,
    );
    await placed(m);
  });

  it("SEC3 CMD-06: three orders wait for a confirmation at most, until one is confirmed or one was delivered", async () => {
    for (const who of [await person("individual"), await merchant()]) {
      const first = await placed(who, { waits: true });
      expect(first.status).toBe("received");
      await many(waitingOrders - 1, () => placed(who, { waits: true }));
      expect(problem(await place(who, { waits: true }))).toEqual(UNCONFIRMED);
      // one that the system would confirm at once waits too: the account is not known yet
      expect(problem(await place(who))).toEqual(UNCONFIRMED);
      await q("update core.orders set status = 'confirmed' where id = $1", [first.id]);
      await placed(who, { waits: true });
      expect(problem(await place(who, { waits: true }))).toEqual(UNCONFIRMED);
      await q("update core.orders set status = 'delivered' where id = $1", [first.id]);
      await placed(who, { waits: true });
    }
  });

  it("SEC3 CMD-06: two orders at once cannot both take the last place", async () => {
    for (const who of [await person("individual"), await merchant()]) {
      await many(waitingOrders - 1, () => placed(who, { waits: true }));
      const bodies = await Promise.all([1, 2, 3].map(() => form(who, { waits: true })));
      const answers = await Promise.all(bodies.map((b) => call(who, "POST", "/v1/orders", b)));
      expect(answers.map((r) => r.statusCode).sort()).toEqual([201, 422, 422]);
      expect(await ordersOf(who)).toBe(waitingOrders);
    }
  });

  it("SEC3 CMD-06: five orders of a day to one phone, a delivered order or not; another phone and another account are free", async () => {
    const who = await person("individual");
    const phone = newPhone();
    const first = await placed(who, { recipient: phone });
    await q("update core.orders set status = 'delivered' where id = $1", [first.id]);
    await many(recipientOrders - 1, () => placed(who, { recipient: phone }));
    expect(problem(await place(who, { recipient: phone }))).toEqual(RECIPIENT);
    await placed(who);
    await placed(await person("individual"), { recipient: phone });
  });

  it("SEC3 R202: a replay answers the order made, whatever the caps say now", async () => {
    const who = await person("individual");
    await many(waitingOrders - 1, () => placed(who, { waits: true }));
    const body = await form(who, { waits: true });
    const key = randomUUID();
    const made = await call(who, "POST", "/v1/orders", body, key);
    expect(made.statusCode).toBe(201);
    expect((await call(who, "POST", "/v1/orders", body, key)).json().id).toBe(made.json().id);
    expect(problem(await place(who, { waits: true }))).toEqual(UNCONFIRMED);
  });
});

describe("SEC3 BO-04: the phone orders of staff", () => {
  it("SEC3 BO-04: are neither limited nor counted, COD included", async () => {
    const agent = await person("agent");
    const m = await merchant();
    const phone = newPhone();
    await many(recipientOrders + 1, () =>
      placed(agent, { customer: m, waits: true, cod: 5000, recipient: phone }),
    );
    // none of them takes a place of the merchant's own
    await placed(m, { waits: true, recipient: phone });
  });

  it("SEC3 BO-04: a delivered one makes the account known, though it is never counted", async () => {
    const agent = await person("agent");
    const m = await merchant();
    const { id } = await placed(agent, { customer: m });
    await many(waitingOrders, () => placed(m, { waits: true }));
    expect(problem(await place(m, { waits: true }))).toEqual(UNCONFIRMED);
    await q("update core.orders set status = 'delivered' where id = $1", [id]);
    // the company's day holds its own orders only
    await many(companyOrders - waitingOrders, () => placed(m, { waits: true }));
    expect(problem(await place(m, { waits: true }))).toEqual(NO_CONTRACT);
  });
});

describe("SEC3 PRO-01: a person who joins a company by invitation", () => {
  it("SEC3 PRO-01 R104: an invitation counts for nothing; once accepted, the orders fall under the company's caps, not under those of a new person", async () => {
    const admin = await merchant();
    const phone = newPhone();
    const ok = (r: Res, status: number) => {
      expect(r.statusCode, r.body).toBe(status);
      return r.json();
    };
    const invited = ok(
      await call(admin, "POST", "/v1/me/team", { name: "Invite Fictif", phone, role: "user" }),
      201,
    );
    await many(waitingOrders - 1, () => placed(admin, { waits: true }));
    ok(await call(null, "POST", "/v1/phone-checks", { phone, purpose: "teamJoin" }), 202);
    const { code } = (
      await q(
        "select payload from core.outbox where topic = 'sms.code' and payload ->> 'phone' = $1",
        [phone],
      )
    ).rows[0].payload;
    const proof = ok(
      await call(null, "POST", "/v1/phone-checks/verify", { phone, purpose: "teamJoin", code }),
      200,
    );
    ok(
      await call(null, "POST", "/v1/team-invitations/accept", {
        invitation_id: invited.account_id,
        phone,
        phone_check_id: proof.phone_check_id,
        password: "fake-password-2026",
        locale: "fr",
        terms_accepted: true,
      }),
      201,
    );
    const { id, v } = (
      await q(
        "select id, extract(epoch from sessions_valid_from)::text as v from core.accounts where phone_e164 = $1",
        [phone],
      )
    ).rows[0];
    const joined: Who = {
      id,
      phone,
      company: admin.company,
      cookie: await new SessionStore(redis).create(id, false, v),
    };
    expect(problem(await place(joined, { cod: 5000 }))).toEqual(NO_COD);
    // the last place of the company, then none for either
    await placed(joined, { waits: true });
    expect(problem(await place(joined, { waits: true }))).toEqual(UNCONFIRMED);
    expect(problem(await place(admin, { waits: true }))).toEqual(UNCONFIRMED);
    expect(await ordersOf(admin)).toBe(waitingOrders);
    await approve(admin);
    await placed(joined, { waits: true, cod: 5000 });
  });
});

describe("SEC3 PRO-02: the file import", () => {
  const HEADER = "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd;Repère;Instructions";
  const line = (phone: string, cod = "") =>
    `Sami Test;${phone};1 Rue Test;Bravo;Livres;1,5;${cod};;`;
  const send = (who: Who, lines: string[], dryRun: boolean) => {
    const f = multipartForm(
      {
        service: "standard",
        parcel_type: "small",
        payment_mode: "cashPickup",
        pickup_address: "12 Rue de la Boutique Fictive",
        pickup_zone_id: ZONES.alpha,
        pickup_start_at: SLOT.start_at,
        pickup_end_at: SLOT.end_at,
        dry_run: String(dryRun),
      },
      [
        {
          filename: "commandes.csv",
          type: "text/csv",
          bytes: Buffer.from([HEADER, ...lines].join("\r\n"), "utf8"),
        },
      ],
    );
    return app.inject({
      method: "POST",
      url: "/v1/order-imports",
      remoteAddress: "10.61.0.2",
      payload: f.payload,
      headers: {
        ...f.headers,
        cookie: `session=${who.cookie}`,
        origin: ORIGIN,
        "idempotency-key": randomUUID(),
      },
    }) as unknown as Promise<Res>;
  };
  const said = (r: Res) =>
    r
      .json()
      .lines.map((l: any) => l.errors.map((e: any) => `${e.name}:${e.reason}`).join() || l.status);

  it("SEC3 R104: a line with COD is refused on its column, in the dry run as in the import", async () => {
    const m = await merchant();
    const lines = [line(newPhone(), "12,500"), line(newPhone())];
    expect(said(await send(m, lines, true))).toEqual(["cod_tnd:contractRequired", "valid"]);
    expect(said(await send(m, lines, false))).toEqual(["cod_tnd:contractRequired", "created"]);
    await approve(m);
    expect(said(await send(m, lines, false))).toEqual(["created", "created"]);
  });

  it("SEC3: the lines of a file count one after the other, in the dry run too", async () => {
    const m = await merchant();
    // a phone order that was delivered: the account is known, and none of its places is taken
    const { id } = await placed(await person("agent"), { customer: m });
    await q("update core.orders set status = 'delivered' where id = $1", [id]);
    const phone = newPhone();
    const same = Array.from({ length: recipientOrders + 1 }, () => line(phone));
    expect(said(await send(m, same, true))).toEqual([
      ...Array.from({ length: recipientOrders }, () => "valid"),
      "phone:tooManyToRecipient",
    ]);
    const all = Array.from({ length: companyOrders + 2 }, () => line(newPhone()));
    expect(said(await send(m, all, true))).toEqual([
      ...Array.from({ length: companyOrders }, () => "valid"),
      "order:contractRequired",
      "order:contractRequired",
    ]);
  });

  it("SEC3: the lines past the orders that may wait are refused, in the dry run as in the import", async () => {
    const m = await merchant();
    // no pin in a file: each order waits for an agent
    const all = Array.from({ length: waitingOrders + 1 }, () => line(newPhone()));
    expect(said(await send(m, all, true))).toEqual([
      ...Array.from({ length: waitingOrders }, () => "valid"),
      "order:tooManyUnconfirmed",
    ]);
    expect(said(await send(m, all, false))).toEqual([
      ...Array.from({ length: waitingOrders }, () => "created"),
      "order:tooManyUnconfirmed",
    ]);
    expect(await ordersOf(m)).toBe(waitingOrders);
  });
});

describe("SEC3 PRO-07: the API keys and the partner orders", () => {
  const order = (over: Record<string, unknown> = {}) => ({
    service: "standard",
    parcel_type: "small",
    parcels: [{ weight_g: 1500 }],
    content: "Livres",
    payment_mode: "cashPickup",
    pickup: { address: "12 Rue de la Boutique Fictive", city: "Alpha", ...SLOT },
    recipient: { name: "Sami Test", phone: newPhone(), address: "1 Rue Test", city: "Bravo" },
    ...over,
  });
  const COD = { parcels: [{ weight_g: 1500, cod_millimes: 5000 }] };
  const newKey = (m: Who, mode: "live" | "test") =>
    call(m, "POST", "/v1/me/api-keys", { name: "Ma boutique", mode });

  it("SEC3 PRO-07: a live key is made only with an approved contract; a test key always", async () => {
    const m = await merchant();
    expect(problem(await newKey(m, "live"))).toEqual([422, ["mode:contractRequired"]]);
    expect((await newKey(m, "test")).statusCode).toBe(201);
    expect((await call(m, "GET", "/v1/me/api-keys")).json()).toHaveLength(1);
    await approve(m);
    expect((await newKey(m, "live")).statusCode).toBe(201);
  });

  it("SEC3 PRO-07: a live key of a company without an approved contract opens no partner route", async () => {
    const m = await merchant();
    await approve(m);
    const { secret } = (await newKey(m, "live")).json();
    const made = await call(secret, "POST", "/v1/partner/orders", order(COD));
    expect(made.statusCode, made.body).toBe(201);
    const url = `/v1/partner/orders/${made.json().id}`;
    await q(
      "update core.contracts set status = 'ended', ended_at = now() where company_id = $1 and status = 'approved'",
      [m.company],
    );
    for (const answer of [
      call(secret, "POST", "/v1/partner/orders", order()),
      call(secret, "GET", "/v1/partner/orders"),
      call(secret, "GET", url),
      call(secret, "POST", `${url}/weight-price`, { decision: "accepted" }),
      call(secret, "GET", "/v1/partner/webhooks"),
      call(secret, "POST", "/v1/partner/webhooks", { url: "https://a.boutique.example/h" }),
      call(secret, "DELETE", `/v1/partner/webhooks/${randomUUID()}`),
    ])
      expect(problem(await answer)).toEqual(NO_CONTRACT);
    expect(await ordersOf(m)).toBe(1);
    // the key is not revoked: it works again with the next contract
    await approve(m);
    expect((await call(secret, "GET", url)).statusCode).toBe(200);
  });

  it("SEC3 PRO-07: a test order is refused its COD like a live one, and no cap stops it", async () => {
    const m = await merchant();
    const { secret } = (await newKey(m, "test")).json();
    expect(problem(await call(secret, "POST", "/v1/partner/orders", order(COD)))).toEqual([
      422,
      ["parcels:contractRequired"],
    ]);
    await many(waitingOrders, () => placed(m, { waits: true }));
    const res = await call(secret, "POST", "/v1/partner/orders", order());
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().test).toBe(true);
  });

  it("SEC3 PRO-07: a live webhook is made only with an approved contract and gets events only with one", async () => {
    const m = await merchant();
    const hook = (mode: "live" | "test") =>
      call(m, "POST", "/v1/me/webhooks", { url: "https://a.boutique.example/h", mode });
    expect(problem(await hook("live"))).toEqual([422, ["mode:contractRequired"]]);
    expect((await hook("test")).statusCode).toBe(201);
    await approve(m);
    const live = await hook("live");
    expect(live.statusCode, live.body).toBe(201);
    const events = async () =>
      (
        await q("select count(*)::int as n from core.webhook_deliveries where webhook_id = $1", [
          live.json().webhook.id,
        ])
      ).rows[0].n as number;
    await placed(m, { waits: true });
    const before = await events();
    expect(before).toBeGreaterThan(0);
    await q(
      "update core.contracts set status = 'ended', ended_at = now() where company_id = $1 and status = 'approved'",
      [m.company],
    );
    await placed(m, { waits: true });
    expect(await events()).toBe(before);
  });
});

describe("SEC3 CMD-03: a guest", () => {
  const facts = (
    guest: string | null,
    company: string | null = null,
    as: { user?: string; company?: string } = {},
  ) =>
    appDb.withNoActor(async (tx) => {
      const { sql } = await import("drizzle-orm");
      await tx.execute(
        sql`select set_config('app.user_id', ${as.user ?? ""}, true), set_config('app.company_id', ${as.company ?? ""}, true)`,
      );
      const r = await tx.execute(
        sql`select * from core.new_account_facts(${company}::uuid, ${guest}, '+21620999001', now() - interval '24 hours')`,
      );
      return r.rows[0];
    });

  it("SEC3 CMD-03: the light account of the proved phone is the one that is counted; an unknown phone has no order", async () => {
    const who = await person("individual");
    await placed(who, { waits: true, recipient: "+21620999001" });
    const one = { approved: false, delivered: false, recent: 1, waiting: 1, to_recipient: 1 };
    expect(await facts(who.phone)).toEqual(one);
    expect(await facts(newPhone())).toEqual({ ...one, recent: 0, waiting: 0, to_recipient: 0 });
    // with a session, the session is the account, whatever phone is named
    const other = await person("individual");
    expect(await facts(who.phone, null, { user: other.id })).toMatchObject({ recent: 0 });
  });

  it("SEC3: a session is told nothing of another company", async () => {
    const [m, other] = [await merchant(), await merchant()];
    await expectDbError(
      facts(null, m.company, { user: other.id, company: other.company! }),
      /another company/,
    );
    expect(await facts(null, m.company, { user: m.id, company: m.company! })).toMatchObject({
      approved: false,
    });
  });
});
