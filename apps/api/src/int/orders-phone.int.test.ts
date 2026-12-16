import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-221 (P2c): the phone order (BO-04) over HTTP, against a real database and Redis: createOrder with `customer_id` for Agent, Operations and
// Admin (DR04), the 404 that is one answer (R105), 422 phoneNotVerified (R102), the quote rules of the customer flow (R204-R206, R104), the
// replay (R202), and what the customer sees afterwards. The SQL and the rights are in orders-phone-db.int.test.ts. All names and phones are fake.

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [randomUUID(), randomUUID()],
  );
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, pricingOptions(deps), ordersOptions(deps));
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

type Res = { statusCode: number; json: () => any; headers: Record<string, unknown> }; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (
  method: "GET" | "POST",
  url: string,
  opts: { body?: unknown; cookie?: string; key?: string } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: "10.222.0.1",
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.cookie ? { cookie: `session=${opts.cookie}`, origin: ORIGIN } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
    },
  }) as unknown as Promise<Res>;

let phoneSeq = 0;
const phones = new Map<string, string>(); // account id -> its stored phone: a phone order's sender phone is the customer's (R102)
type Who = { id: string; cookie: string; phone: string };
/** A signed-in account. A customer is an individual with a verified phone (unless `verified` is false); a merchant has a company. */
async function person(
  role: string,
  o: { name?: string; verified?: boolean; merchant?: boolean } = {},
): Promise<Who & { company: string | null }> {
  const customer = role === "individual" || role === "merchant";
  phoneSeq += 1;
  const phone = `+2162277${String(1000 + phoneSeq)}`;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ($1, $2, $3, $4, ${
        o.verified === false || !customer ? "null" : "now()"
      }) returning id`,
      [
        role === "merchant" ? "merchant" : customer ? "customer" : "staff",
        role,
        o.name ?? "Test",
        phone,
      ],
    )
  ).rows[0].id as string;
  phones.set(id, phone);
  let company: string | null = null;
  if (role === "merchant") {
    company = (
      await q("insert into core.companies (legal_name) values ('Boutique Test Phone') returning id")
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'owner')",
      [company, id],
    );
  }
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await q(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  return {
    id,
    phone,
    company,
    cookie: await new SessionStore(redis).create(id, !customer, validFrom, driver),
  };
}

const quoteBody = () => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: 1000 }],
  departure: { text: "12 Rue Test Phone", pin: { x: 10.05, y: 36.05 } },
  arrival: { text: "34 Avenue Test Phone", pin: { x: 10.15, y: 36.05 } },
});
const newQuote = async () => {
  const res = await call("POST", "/v1/quotes", { body: quoteBody() });
  expect(res.statusCode).toBe(201);
  return res.json();
};
const window = (fromH: number, toH: number) => {
  const now = Date.now();
  return {
    start_at: new Date(now + fromH * 3_600_000).toISOString(),
    end_at: new Date(now + toH * 3_600_000).toISOString(),
  };
};
/** The body of a phone order: the sender phone is the customer's own (R102: staff hold no SMS proof for another one), and no proof is sent. */
const phoneBody = (
  quote: { id: string; total_millimes: number },
  customerId: string | undefined,
  over: Record<string, unknown> = {},
) => ({
  quote_id: quote.id,
  accepted_total_millimes: quote.total_millimes,
  ...(customerId ? { customer_id: customerId } : {}),
  sender: {
    name: "Expediteur Test Phone",
    phone: (customerId && phones.get(customerId)) || "+21620999111",
    address: { text: "12 Rue Test Phone", pin: { x: 10.05, y: 36.05 } },
    slot: window(24, 26),
  },
  recipient: {
    name: "Destinataire Test Phone",
    phone: "+21620999001",
    address: { text: "34 Avenue Test Phone", pin: { x: 10.15, y: 36.05 } },
    sms_locale: "fr",
  },
  parcel: {
    type: "small",
    parcels: [{ weight_g: 1000 }],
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
const orderCount = async () => Number((await q("select count(*) as n from core.orders")).rows[0].n);

describe("BO-04 DR04 GH-221: staff place an order for an existing customer", () => {
  it.each(["agent", "operations", "admin"] as const)(
    "BO-04 DR04: %s creates the order: 201, owned by the customer, channel phone, the staff member is the actor of its events",
    async (role) => {
      const staff = await person(role, { name: `Staff ${role}` });
      const client = await person("individual", { name: "Client Test Phone" });
      const quote = await newQuote();
      const res = await place(staff, phoneBody(quote, client.id));
      expect(res.statusCode).toBe(201);
      const order = res.json();
      expect(order).toMatchObject({ status: "confirmed", total_millimes: quote.total_millimes });
      const stored = (
        await q(
          "select owner_account_id, owner_company_id, created_by, sender_phone from core.orders where id = $1",
          [order.id],
        )
      ).rows[0];
      expect(stored).toEqual({
        owner_account_id: client.id,
        owner_company_id: null,
        created_by: staff.id,
        sender_phone: client.phone,
      });
      // the rows of the order are the customer's: the pickup address and the recipient
      expect(
        (
          await q(
            `select a.owner_account_id as a, r.owner_account_id as r from core.orders o
               join core.addresses a on a.id = o.pickup_address_id join core.recipients r on r.id = o.recipient_id where o.id = $1`,
            [order.id],
          )
        ).rows[0],
      ).toEqual({ a: client.id, r: client.id });
      // the history: the staff member made the order and the parcels; the automatic confirmation is the system's
      const events = (
        await q(
          "select to_status, actor_id from core.status_events where order_id = $1 order by seq",
          [order.id],
        )
      ).rows;
      expect(events.map((e) => [e.to_status, e.actor_id])).toEqual([
        ["received", staff.id],
        ["to_collect", staff.id],
        ["confirmed", null],
      ]);
      // no phone proof was asked for or spent, and no SMS code was queued
      expect(
        (await q("select count(*)::int as n from core.outbox where topic = 'sms.code'")).rows[0].n,
      ).toBe(0);
      // the staff reads the channel; the actor of the first event is the staff member
      const detail = (await call("GET", `/v1/orders/${order.id}`, { cookie: staff.cookie })).json();
      expect(detail.staff).toMatchObject({ channel: "phone" });
      expect(detail.events[0].actor).toMatchObject({ kind: "staff", name: `Staff ${role}` });
    },
  );

  it("BO-04 R102 GH-221: a sender phone that is not the customer's account phone is 422 phoneRequired on sender.phone, nothing written", async () => {
    const staff = await person("agent");
    const client = await person("individual");
    const before = await orderCount();
    const body = phoneBody(await newQuote(), client.id);
    const res = await place(staff, {
      ...body,
      sender: { ...body.sender, phone: "+21620999111" },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("RULE_REFUSED");
    expect(res.json().error.fields).toEqual([{ name: "sender.phone", reason: "phoneRequired" }]);
    expect(await orderCount()).toBe(before);
  });

  it("BO-04 R104 GH-221: a merchant account in two companies is refused like an unknown id (404), nothing written", async () => {
    const staff = await person("agent");
    const shop = await person("merchant");
    const second = (
      await q("insert into core.companies (legal_name) values ('Boutique Test Deux') returning id")
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'owner')",
      [second, shop.id],
    );
    const before = await orderCount();
    const res = await place(staff, phoneBody(await newQuote(), shop.id));
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
    expect(await orderCount()).toBe(before);
  });

  it("BO-04 R805 GH-221: a phone order writes one audit row (staff actor, order, customer), with no phone and no name", async () => {
    const staff = await person("operations", { name: "Staff Journal Test" });
    const client = await person("individual", { name: "Client Journal Test" });
    const res = await place(staff, phoneBody(await newQuote(), client.id));
    expect(res.statusCode).toBe(201);
    const rows = (
      await q(
        "select actor_id, actor_role, action, entity, entity_id, details from gestion.audit_events where action = 'order.phone_created' and entity_id = $1",
        [res.json().id],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_id: staff.id,
      actor_role: "operations",
      entity: "order",
      details: { customer_id: client.id },
    });
    const text = JSON.stringify(rows[0]);
    expect(text).not.toContain(client.phone);
    expect(text).not.toContain("+216");
    expect(text).not.toContain("Journal Test");
    // a customer's own order is not a phone order: no row
    const own = await call("POST", "/v1/orders", {
      body: phoneBody(await newQuote(), undefined, {
        sender: { ...phoneBody(await newQuote(), undefined).sender, phone: client.phone },
      }),
      cookie: client.cookie,
      key: randomUUID(),
    });
    expect(own.statusCode).toBe(201);
    expect(
      (
        await q("select count(*)::int as n from gestion.audit_events where entity_id = $1", [
          own.json().id,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("BO-04: the customer finds the order in their own list afterwards, and sees neither the actor nor the channel", async () => {
    const staff = await person("agent");
    const client = await person("individual", { name: "Client Test Liste Phone" });
    const quote = await newQuote();
    const order = (await place(staff, phoneBody(quote, client.id))).json();
    const list = (await call("GET", "/v1/orders", { cookie: client.cookie })).json();
    expect(list.items.map((o: { id: string }) => o.id)).toEqual([order.id]);
    const detail = (await call("GET", `/v1/orders/${order.id}`, { cookie: client.cookie })).json();
    expect(detail.staff).toBeNull();
    for (const e of detail.events) expect(e.actor ?? null).toBeNull();
    expect(JSON.stringify(detail)).not.toContain(staff.id);
  });

  it("BO-04 R104: a merchant customer: the order belongs to its company, and the account payment is 422 contractRequired", async () => {
    const staff = await person("operations");
    const shop = await person("merchant", { name: "Boutique Test Phone" });
    const quote = await newQuote();
    const res = await place(staff, phoneBody(quote, shop.id));
    expect(res.statusCode).toBe(201);
    expect(
      (
        await q(
          "select owner_account_id, owner_company_id, created_by from core.orders where id = $1",
          [res.json().id],
        )
      ).rows[0],
    ).toEqual({ owner_account_id: null, owner_company_id: shop.company, created_by: staff.id });
    // the merchant reads it in their list
    const list = (await call("GET", "/v1/orders", { cookie: shop.cookie })).json();
    expect(list.items.map((o: { id: string }) => o.id)).toContain(res.json().id);
    const before = await orderCount();
    const contract = await place(
      staff,
      phoneBody(await newQuote(), shop.id, { payment_mode: "account" }),
    );
    expect(contract.statusCode).toBe(422);
    expect(contract.json().error.fields).toEqual([
      { name: "payment_mode", reason: "contractRequired" },
    ]);
    expect(await orderCount()).toBe(before);
  });
});

describe("BO-04 DR04 GH-221: who may and who may not", () => {
  it.each([
    "logistics",
    "customer_service",
    "accountant",
    "management",
    "cashier",
    "driver",
  ] as const)("DR04: %s is 403 ACCESS_DENIED on createOrder, nothing is written", async (role) => {
    const who = await person(role);
    const client = await person("individual");
    const quote = await newQuote();
    const before = await orderCount();
    const res = await place(who, phoneBody(quote, client.id));
    expect(res.statusCode).toBe(403);
    expect(await orderCount()).toBe(before);
  });

  it("BO-04: no session is a guest (#181): a body with customer_id and no Origin is refused 403, nothing is written", async () => {
    const client = await person("individual");
    const before = await orderCount();
    const res = await call("POST", "/v1/orders", {
      body: phoneBody(await newQuote(), client.id),
      key: randomUUID(),
    });
    expect(res.statusCode).toBe(403);
    expect(await orderCount()).toBe(before);
  });

  it("BO-04 DR04: a customer and a merchant who send customer_id get 400 VALIDATION_FAILED staffOnly on that field, nothing written", async () => {
    const client = await person("individual");
    const shop = await person("merchant");
    const other = await person("individual");
    const before = await orderCount();
    for (const who of [client, shop]) {
      const res = await place(who, phoneBody(await newQuote(), other.id));
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
      expect(res.json().error.fields).toEqual([{ name: "customer_id", reason: "staffOnly" }]);
    }
    expect(await orderCount()).toBe(before);
  });

  it("BO-04: staff without customer_id get 400 VALIDATION_FAILED on customer_id", async () => {
    const staff = await person("agent");
    const res = await place(staff, phoneBody(await newQuote(), undefined));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.fields).toEqual([{ name: "customer_id", reason: "required" }]);
  });

  it("R105 BO-04: an unknown, a closed, a staff and a driver customer all answer the same 404 NOT_FOUND (the trace id apart)", async () => {
    const staff = await person("agent");
    const closed = await person("individual");
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [closed.id],
    );
    const other = await person("operations");
    const driver = await person("driver");
    const before = await orderCount();
    const answers: string[] = [];
    for (const id of [randomUUID(), closed.id, other.id, driver.id]) {
      const res = await place(staff, phoneBody(await newQuote(), id));
      expect(res.statusCode).toBe(404);
      answers.push(JSON.stringify({ ...res.json().error, trace_id: undefined }));
    }
    expect(answers).toEqual(answers.map(() => answers[0]));
    expect(await orderCount()).toBe(before);
    expect(JSON.parse(answers[0]!).code).toBe("NOT_FOUND");
  });
});

describe("BO-04 R102 R204 R205 R206 GH-221: the rules of the customer flow apply", () => {
  it("R102: a customer whose phone is not verified is 422 RULE_REFUSED phoneNotVerified on customer_id: no bypass for any staff role", async () => {
    const client = await person("individual", { verified: false });
    const before = await orderCount();
    for (const role of ["agent", "operations", "admin"] as const) {
      const staff = await person(role);
      const res = await place(staff, phoneBody(await newQuote(), client.id));
      expect(res.statusCode, role).toBe(422);
      expect(res.json().error.code).toBe("RULE_REFUSED");
      expect(res.json().error.fields).toEqual([
        { name: "customer_id", reason: "phoneNotVerified" },
      ]);
    }
    expect(await orderCount()).toBe(before);
  });

  it("R204: an expired quote is 410 QUOTE_EXPIRED, an unknown one 404, nothing written", async () => {
    const staff = await person("agent");
    const client = await person("individual");
    const quote = await newQuote();
    await q(
      "update core.quotes set quoted_at = now() - interval '20 minutes', expires_at = now() - interval '1 minute' where id = $1",
      [quote.id],
    );
    const before = await orderCount();
    expect((await place(staff, phoneBody(quote, client.id))).statusCode).toBe(410);
    expect(
      (await place(staff, phoneBody({ ...quote, id: randomUUID() }, client.id))).statusCode,
    ).toBe(404);
    expect(await orderCount()).toBe(before);
  });

  it("R205 R206 RV-05: a total that is not the quote's is 422 quoteChanged; the grid of the day moved is 422 quoteChanged too", async () => {
    const staff = await person("agent");
    const client = await person("individual");
    const quote = await newQuote();
    const wrong = await place(
      staff,
      phoneBody(quote, client.id, { accepted_total_millimes: quote.total_millimes + 1 }),
    );
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().error.fields).toEqual([
      { name: "accepted_total_millimes", reason: "quoteChanged" },
    ]);
    // the quote was priced on the grid in force then: move its price date, as a new price list would
    await q(
      "update core.quotes set price_list_valid_from = price_list_valid_from - interval '1 day' where id = $1",
      [quote.id],
    );
    const moved = await place(staff, phoneBody(quote, client.id));
    expect(moved.statusCode).toBe(422);
    expect(moved.json().error.fields).toEqual([{ name: "quote_id", reason: "quoteChanged" }]);
  });
});

describe("BO-04 R202 GH-221: the replay of a phone order", () => {
  it("R202: the same key and body answer the same 201 and create one order; another body, or another customer, is 409 KEY_REUSED", async () => {
    const staff = await person("agent");
    const client = await person("individual");
    const other = await person("individual");
    const quote = await newQuote();
    const body = phoneBody(quote, client.id);
    const key = randomUUID();
    const before = await orderCount();
    const first = await place(staff, body, key);
    const again = await place(staff, body, key);
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json()).toEqual(first.json());
    expect(await orderCount()).toBe(before + 1);
    expect((await place(staff, { ...body, customer_id: other.id }, key)).statusCode).toBe(409);
    expect(await orderCount()).toBe(before + 1);
  });

  it("R202: two calls with the same key at once create one order, both answers are the same", async () => {
    const staff = await person("operations");
    const client = await person("individual");
    const body = phoneBody(await newQuote(), client.id);
    const key = randomUUID();
    const before = await orderCount();
    const [a, b] = await Promise.all([place(staff, body, key), place(staff, body, key)]);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(b.json()).toEqual(a.json());
    expect(await orderCount()).toBe(before + 1);
  });
});
