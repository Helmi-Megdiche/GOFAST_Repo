/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHmac, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { ShopifyClient } from "../merchants/shopify/client.ts";
import { runShopify, type ShopifyRunner, shopifyRunner } from "../merchants/shopify/worker.ts";
import type { PartnerOrdersService } from "../merchants/partner/partner-orders.service.ts";
import { merchantsOptions, partnerOrdersService } from "../merchants/wiring.ts";
import { orderServices } from "../orders/wiring.ts";
import { approveContract } from "./approve-contract.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// XC8 (PRO-08): the Shopify app over HTTP and its worker passes, against a real database, Redis and a small fake Shopify.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const APP = { clientId: "client-fake", clientSecret: "secret-fake-secret-fake-secret-fake" };
const SHOP = "boutique.myshopify.com";
const OTHER = "autre.myshopify.com";
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

// A Wednesday, 10:00 in Tunis. The tests move it forward only.
let clock = Date.parse("2027-03-03T09:00:00Z");
const now = () => new Date(clock);
const later = (seconds: number) => (clock += seconds * 1000);

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
let bare: NestFastifyApplication;
let shopify: Server;
let runner: ShopifyRunner;
/** Makes the next `create` succeed and then fail before anything is recorded, as a crash would. */
let crashAfterCreate = false;
const logged: string[] = [];
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

// ---- the fake Shopify -----------------------------------------------------------------------------------------------------------------
type Fake = {
  data: any;
  fulfillments: { id: string; status: string; number: string; events: string[] }[];
};
const orders = new Map<string, Fake>();
const made: { name: string; variables: any }[] = [];
let listed: string[] = [];
/** The list of orders never ends. */
let endless = false;
/** While set, Shopify does not answer the read of an order. */
let held: Promise<void> | null = null;

const shopOrder = (
  id: number,
  over: Record<string, unknown> = {},
  address: Record<string, unknown> = {},
) => {
  orders.set(String(id), {
    data: {
      name: `#${id}`,
      createdAt: new Date(clock - 3_600_000).toISOString(),
      cancelledAt: null,
      requiresShipping: true,
      note: null,
      phone: null,
      displayFinancialStatus: "PAID",
      paymentGatewayNames: ["bogus"],
      totalOutstandingSet: { shopMoney: { amount: "0.0", currencyCode: "TND" } },
      shippingAddress: {
        name: "Sami Test",
        firstName: null,
        lastName: null,
        company: null,
        phone: "20999101",
        address1: `${id} Rue Test`,
        address2: null,
        zip: null,
        city: "Bravo town",
        countryCodeV2: "TN",
        ...address,
      },
      billingAddress: null,
      fulfillmentOrders: {
        nodes: [{ status: "OPEN", deliveryMethod: { methodType: "SHIPPING" } }],
      },
      lineItems: {
        nodes: [
          {
            name: "Livre",
            unfulfilledQuantity: 1,
            requiresShipping: true,
            weight: { unit: "GRAMS", value: 500 },
          },
        ],
      },
      ...over,
    },
    fulfillments: [],
  });
  return id;
};

function answer(name: string, v: any): unknown {
  const id = String(v.id ?? "")
    .split("/")
    .at(-1)!;
  if (name === "FastgoOrder") return { order: orders.get(id)?.data ?? null };
  if (name === "FastgoNewOrders")
    return {
      orders: {
        nodes: listed.map((n) => ({ legacyResourceId: n, updatedAt: now().toISOString() })),
        pageInfo: { hasNextPage: endless, endCursor: endless ? "next" : null },
      },
    };
  if (name === "FastgoFulfillments") {
    const order = orders.get(id)!;
    return {
      order: {
        fulfillments: order.fulfillments.map((f) => ({
          id: f.id,
          status: f.status,
          trackingInfo: [{ number: f.number }],
          events: { nodes: f.events.map((status) => ({ status })) },
        })),
        fulfillmentOrders: {
          nodes: order.fulfillments.length
            ? []
            : [
                {
                  id: `gid://shopify/FulfillmentOrder/${id}`,
                  status: "OPEN",
                  deliveryMethod: { methodType: "SHIPPING" },
                  supportedActions: [{ action: "CREATE_FULFILLMENT" }],
                  assignedLocation: { location: { id: "gid://shopify/Location/1" } },
                },
              ],
        },
      },
    };
  }
  if (name === "FastgoFulfill") {
    const of = v.fulfillment.lineItemsByFulfillmentOrder[0].fulfillmentOrderId.split("/").at(-1);
    const order = orders.get(of)!;
    order.fulfillments.push({
      id: `gid://shopify/Fulfillment/${of}`,
      status: "SUCCESS",
      number: v.fulfillment.trackingInfo.number,
      events: [],
    });
    return { fulfillmentCreate: { fulfillment: { id: "x" }, userErrors: [] } };
  }
  const f = v.fulfillmentEvent;
  orders.get(f.fulfillmentId.split("/").at(-1))!.fulfillments[0]!.events.push(f.status);
  return { fulfillmentEventCreate: { fulfillmentEvent: { id: "x" }, userErrors: [] } };
}

async function startShopify(): Promise<Server> {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json");
    if (req.url!.endsWith("/access_token"))
      return res.end(JSON.stringify({ access_token: "shpat_fake", expires_in: 3600 }));
    const { query, variables } = JSON.parse(body);
    const name = /^(?:query|mutation) (\w+)/.exec(query)![1]!;
    made.push({ name, variables });
    if (name === "FastgoOrder") await held;
    res.end(JSON.stringify({ data: answer(name, variables) }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return server;
}

// ---- setup ------------------------------------------------------------------------------------------------------------------------------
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
  workerDb = new Db(testDb.url("fastgo_worker"), 3);
  const square = (lon: number) =>
    `ST_Multi(ST_GeomFromText('POLYGON((${lon} 36, ${lon + 0.1} 36, ${lon + 0.1} 36.1, ${lon} 36.1, ${lon} 36))', 4326))::geography`;
  await q(
    `insert into core.zones (name, name_ar, name_en, governorate, area, active) values
       ('Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10)}, true), ('Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1)}, true)`,
  );
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merchants = {
    db: appDb,
    redis,
    webUrl: ORIGIN,
    imports: { redis, authSecret: SECRET },
    now,
  };
  const build = (options: ReturnType<typeof merchantsOptions>) =>
    createApp(
      { trustProxy: false },
      {
        ...auth,
        controllers: [...auth.controllers!, ...options.controllers!],
        providers: [...auth.providers!, ...options.providers!],
      },
    );
  app = await build(merchantsOptions({ ...merchants, shopify: APP }));
  bare = await build(merchantsOptions(merchants));
  shopify = await startShopify();
  const port = (shopify.address() as AddressInfo).port;
  const { service, pricing } = orderServices({ db: appDb, redis, authSecret: SECRET, now });
  const partner = partnerOrdersService({
    db: appDb,
    orders: service,
    pricing,
    webUrl: ORIGIN,
    now,
  });
  runner = shopifyRunner({
    worker: workerDb,
    app: appDb,
    partner: {
      create: async (...args: Parameters<PartnerOrdersService["create"]>) => {
        const result = await partner.create(...args);
        if (crashAfterCreate) {
          crashAfterCreate = false;
          throw new Error("crash");
        }
        return result;
      },
    },
    client: new ShopifyClient({
      clientId: APP.clientId,
      keyId: "kid",
      privateKey: pem,
      now: () => clock,
      fetch: (url, init) =>
        fetch(String(url).replace(/^https:\/\//, `http://127.0.0.1:${port}/`), init),
    }),
    webUrl: ORIGIN,
    now,
  });
}, 240_000);
afterAll(async () => {
  await app?.close();
  await bare?.close();
  shopify?.close();
  await appDb?.close();
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
  vi.restoreAllMocks();
});

// ---- helpers ----------------------------------------------------------------------------------------------------------------------------
type Res = { statusCode: number; json: () => any; body: string };
type Merchant = { id: string; company: string; cookie: string };

async function merchant(): Promise<Merchant> {
  const company = (
    await q("insert into core.companies (legal_name) values ('Boutique Fictive') returning id")
  ).rows[0].id as string;
  const id = await account(testDb, "merchant");
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, id],
  );
  await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  const from = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v;
  return { id, company, cookie: await new SessionStore(redis).create(id, false, from as string) };
}
const newKey = async (m: Merchant, mode: "live" | "test") => {
  if (mode === "live") await approveContract(testDb, m.company);
  const res = await app.inject({
    method: "POST",
    url: "/v1/me/api-keys",
    payload: { name: "Shopify", mode },
    headers: { cookie: `session=${m.cookie}`, origin: ORIGIN },
  });
  expect(res.statusCode, res.body).toBe(201);
  return { secret: res.json().secret as string, id: res.json().key.id as string };
};

const token = (shop: string) =>
  new SignJWT({
    iss: `https://${shop}/admin`,
    dest: `https://${shop}`,
    aud: APP.clientId,
    nbf: Math.floor(clock / 1000),
    exp: Math.floor(clock / 1000) + 60,
  })
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode(APP.clientSecret));
const page = async (
  method: "GET" | "PUT" | "POST" | "DELETE",
  url: string,
  body?: unknown,
  shop = SHOP,
) =>
  (await app.inject({
    method,
    url: `/v1/shopify${url}`,
    headers: { authorization: `Bearer ${await token(shop)}` },
    ...(body === undefined ? {} : { payload: body as object }),
  })) as unknown as Res;

const event = async (
  topic: string,
  body: unknown,
  o: { shop?: string; at?: number; hmac?: string; on?: NestFastifyApplication } = {},
) => {
  // spaces on purpose: the signature is over the bytes as sent
  const raw = JSON.stringify(body, null, 1);
  return (await (o.on ?? app).inject({
    method: "POST",
    url: "/v1/shopify/webhooks",
    payload: raw,
    headers: {
      "content-type": "application/json",
      "x-shopify-topic": topic,
      "x-shopify-shop-domain": o.shop ?? SHOP,
      "x-shopify-triggered-at": new Date(o.at ?? clock).toISOString(),
      "x-shopify-hmac-sha256":
        o.hmac ?? createHmac("sha256", APP.clientSecret).update(raw).digest("base64"),
    },
  })) as unknown as Res;
};
const arrive = async (id: number, topic = "orders/create") => {
  const res = await event(topic, { id, admin_graphql_api_id: `gid://shopify/Order/${id}` });
  expect(res.statusCode, res.body).toBe(200);
};
const pass = () => runShopify(runner);
const row = async (id: number, shop = SHOP) =>
  (await q("select * from core.shopify_orders where shop = $1 and shopify_id = $2", [shop, id]))
    .rows[0];
const deliveries = async (reference: string) =>
  (
    await q(
      `select o.id, o.total_millimes, a.line, (select sum(cod_millimes)::int from core.parcels p where p.order_id = o.id) as cod
         from core.orders o join core.recipients r on r.id = o.recipient_id join core.addresses a on a.id = r.address_id
        where o.shop_reference = $1`,
      [reference],
    )
  ).rows;
const settings = {
  automatic: true,
  pickup_address: "12 Rue de la Boutique Fictive",
  pickup_landmark: "",
  pickup_city: "alpha",
  pickup_days: [1, 2, 3, 4, 5, 6],
  pickup_from: "09:00",
  pickup_to: "18:00",
  lead_hours: 2,
  service: "standard",
  parcel_type: "small",
  payment_mode: "cashPickup",
  default_weight_g: 1000,
  cod_payment_name: "Cash on Delivery (COD)",
  notify_customer: true,
};
const move = async (orderId: string, status: string) => {
  later(1);
  const from = (await q("select status from core.orders where id = $1", [orderId])).rows[0].status;
  await q("update core.orders set status = $2 where id = $1", [orderId, status]);
  await q(
    "insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at) values ($1, 'order', $1, $3, $2, $4)",
    [orderId, status, from, now().toISOString()],
  );
};

// ---- the scenarios, in order ------------------------------------------------------------------------------------------------------------
describe("PRO-08 the Shopify app", () => {
  let owner: Merchant;
  let key: { secret: string; id: string };

  it("PRO-08 connects the shop with an API key, and saves the choices", async () => {
    owner = await merchant();
    key = await newKey(owner, "live");
    expect((await page("GET", "/shop")).json()).toEqual({
      shop: SHOP,
      connection: null,
      settings: null,
    });
    expect((await page("PUT", "/settings", settings)).statusCode).toBe(409);
    const wrong = await page("PUT", "/connection", { api_key: `fg_live_${"0".repeat(64)}` });
    expect([wrong.statusCode, wrong.json().error.fields]).toEqual([
      422,
      [{ name: "api_key", reason: "unknownKey" }],
    ]);
    const res = await page("PUT", "/connection", { api_key: key.secret });
    expect(res.json().connection).toEqual({
      company_name: "Boutique Fictive",
      mode: "live",
      key_last4: key.secret.slice(-4),
    });
    expect(
      (await page("PUT", "/settings", { ...settings, pickup_city: "Nulle Part" })).statusCode,
    ).toBe(422);
    expect((await page("PUT", "/settings", { ...settings, pickup_to: "08:00" })).statusCode).toBe(
      422,
    );
    expect((await page("PUT", "/settings", settings)).json().settings).toEqual(settings);
    const connected = (await q("select connected_at from core.shopify_shops")).rows[0].connected_at;
    later(60);
    await page("PUT", "/connection", { api_key: key.secret });
    expect((await q("select connected_at from core.shopify_shops")).rows[0].connected_at).toEqual(
      connected,
    );
  });

  it("PRO-08 refuses an event without the right signature, and everything when the app is not set up", async () => {
    expect((await event("orders/create", { id: 1 }, { hmac: "d3Jvbmc=" })).statusCode).toBe(401);
    expect((await event("app/uninstalled", {}, { hmac: "" })).statusCode).toBe(401);
    expect((await event("orders/create", { id: 1 }, { on: bare })).statusCode).toBe(503);
    const off = await bare.inject({
      method: "GET",
      url: "/v1/shopify/shop",
      headers: { authorization: `Bearer ${await token(SHOP)}` },
    });
    expect(off.statusCode).toBe(503);
    expect((await q("select count(*)::int as n from core.shopify_orders")).rows[0].n).toBe(0);
    expect((await app.inject({ method: "GET", url: "/v1/shopify/shop" })).statusCode).toBe(401);
    // a signed-in merchant's cookie opens nothing here
    const cookie = await app.inject({
      method: "GET",
      url: "/v1/shopify/shop",
      headers: { cookie: `session=${owner.cookie}` },
    });
    expect(cookie.statusCode).toBe(401);
  });

  it("PRO-08 makes exactly one delivery of a paid order, however often Shopify says it", async () => {
    shopOrder(1001);
    await arrive(1001);
    await arrive(1001);
    await arrive(1001, "orders/paid");
    await pass();
    later(3600);
    await pass();
    const found = await deliveries("#1001");
    expect(found).toHaveLength(1);
    expect(found[0]!.cod ?? 0).toBe(0);
    expect(found[0]!.line).toContain("1001 Rue Test");
    expect(await row(1001)).toMatchObject({
      state: "sent",
      reason: null,
      request: null,
      mode: "live",
      name: "#1001",
    });
    const list = (await page("GET", "/orders")).json();
    expect(list.items[0]).toMatchObject({
      name: "#1001",
      state: "sent",
      status: "received",
      test: false,
      total_millimes: Number(found[0]!.total_millimes),
      cod_millimes: 0,
    });
    expect(list.items[0].tracking_url).toBe(
      `${ORIGIN}/fr/suivi?n=${list.items[0].tracking_number}`,
    );
    expect(JSON.stringify(list)).not.toContain("Sami");
  });

  it("PRO-08 still makes one delivery after a crash between create and its record", async () => {
    shopOrder(1002);
    await arrive(1002);
    crashAfterCreate = true;
    await pass();
    expect(await row(1002)).toMatchObject({ state: "queued", request: { sent: true } });
    later(61);
    await pass();
    expect(await deliveries("#1002")).toHaveLength(1);
    expect(await row(1002)).toMatchObject({ state: "sent", request: null });
  });

  it("PRO-08 waits for the payment, and collects dinars at the door", async () => {
    shopOrder(1003, { displayFinancialStatus: "PENDING" });
    await arrive(1003);
    await pass();
    expect(await row(1003)).toMatchObject({ state: "waiting", reason: "notPaid" });
    orders.get("1003")!.data.displayFinancialStatus = "PAID";
    await arrive(1003, "orders/paid");
    await pass();
    expect((await row(1003)).state).toBe("sent");
    shopOrder(1004, {
      displayFinancialStatus: "PENDING",
      paymentGatewayNames: ["Cash on Delivery (COD)"],
      totalOutstandingSet: { shopMoney: { amount: "48.5", currencyCode: "TND" } },
    });
    await arrive(1004);
    await pass();
    expect((await deliveries("#1004"))[0]!.cod).toBe(48_500);
  });

  it("PRO-08 reads the waiting orders again when the name of the payment at the door is corrected", async () => {
    const cod = {
      displayFinancialStatus: "PENDING",
      paymentGatewayNames: ["Paiement à la livraison"],
      totalOutstandingSet: { shopMoney: { amount: "12.0", currencyCode: "TND" } },
    };
    shopOrder(1020, cod);
    shopOrder(1021, { ...cod, paymentGatewayNames: ["Virement"] });
    await arrive(1020);
    await arrive(1021);
    await pass();
    expect(await row(1020)).toMatchObject({ state: "waiting", reason: "notPaid" });
    await page("PUT", "/settings", { ...settings, cod_payment_name: "Paiement à la livraison" });
    await pass();
    expect((await deliveries("#1020")).map((d) => d.cod)).toEqual([12_000]);
    expect(await row(1021)).toMatchObject({ state: "waiting", reason: "notPaid" });
    await page("PUT", "/settings", settings);
    await pass();
  });

  it("PRO-08 finds in the hourly look a payment whose event was missed", async () => {
    orders.get("1021")!.data.displayFinancialStatus = "PAID";
    listed = ["1021"];
    later(3601);
    await pass();
    listed = [];
    await pass();
    expect((await row(1021)).state).toBe("sent");
    const look = made.findLast((m) => m.name === "FastgoNewOrders")!;
    expect(look.variables.query).toMatch(/^created_at:>='[^']+' AND updated_at:>='[^']+' AND /);
  });

  it("PRO-08 makes one delivery when the shop is disconnected and the order sent again during a slow read", async () => {
    shopOrder(1022);
    await arrive(1022);
    let answerNow = () => {};
    held = new Promise((done) => (answerNow = done));
    await runner.tick();
    await page("DELETE", "/connection");
    await page("PUT", "/connection", { api_key: key.secret });
    await page("POST", `/orders/${(await row(1022)).id}/send`, {});
    await runner.tick();
    held = null;
    answerNow();
    await runner.idle();
    later(61);
    await pass();
    expect((await row(1022)).state).toBe("sent");
    expect(await deliveries("#1022")).toHaveLength(1);
  });

  it("PRO-08 refuses an unknown city until a person chooses one", async () => {
    shopOrder(1005, {}, { city: "Kairouan Est" });
    await arrive(1005);
    await pass();
    const refused = await row(1005);
    expect(refused).toMatchObject({
      state: "refused",
      reason: "recipient.city:outOfZone",
      request: null,
    });
    expect(
      (await page("POST", `/orders/${refused.id}/send`, { city: "Nulle Part" })).statusCode,
    ).toBe(422);
    const sent = await page("POST", `/orders/${refused.id}/send`, { city: "Alpha" });
    expect(sent.json()).toMatchObject({ state: "queued", city: "Alpha" });
    await pass();
    expect((await deliveries("#1005"))[0]!.line).toContain("Kairouan Est");
    const again = await page("POST", `/orders/${refused.id}/send`, {});
    expect([again.statusCode, again.json().error.fields]).toEqual([
      409,
      [{ name: "state", reason: "alreadySent" }],
    ]);
    const price = await page("POST", `/orders/${refused.id}/weight-price`, {
      decision: "accept",
      total_millimes: 1,
    });
    expect(price.statusCode).toBe(409);
  });

  it("PRO-08 sends nothing of a canceled order, and says so of one already sent", async () => {
    shopOrder(1006);
    await event("orders/cancelled", { id: 1006 });
    await arrive(1006);
    shopOrder(1007, { displayFinancialStatus: "PENDING" });
    await arrive(1007);
    await pass();
    await event("orders/cancelled", { id: 1007 });
    expect(await row(1006)).toMatchObject({
      state: "skipped",
      reason: "canceledInShop",
      canceled_in_shop: false,
    });
    expect(await row(1007)).toMatchObject({ state: "skipped", reason: "canceledInShop" });
    expect(await deliveries("#1006")).toHaveLength(0);
    await event("orders/cancelled", { id: 1001 });
    expect(await row(1001)).toMatchObject({ state: "sent", canceled_in_shop: true });
  });

  it("PRO-08 keeps an order whose call may have left in unknown, and asks for a check", async () => {
    shopOrder(1008);
    await arrive(1008);
    crashAfterCreate = true;
    await pass();
    await event("orders/cancelled", { id: 1008 });
    expect(await row(1008)).toMatchObject({ state: "queued", canceled_in_shop: true });
    later(61);
    await pass();
    const lost = await row(1008);
    expect(lost).toMatchObject({ state: "refused", reason: "unknown", canceled_in_shop: true });
    const unchecked = await page("POST", `/orders/${lost.id}/send`, {});
    expect(unchecked.json().error.fields).toEqual([{ name: "state", reason: "notChecked" }]);
    orders.get("1008")!.data.cancelledAt = now().toISOString();
    await page("POST", `/orders/${lost.id}/send`, { checked: true });
    await pass();
    expect(await row(1008)).toMatchObject({ state: "skipped", reason: "canceledInShop" });
  });

  it("SEC8 PRO-08: the name of a shop's order is kept clean", async () => {
    shopOrder(1040, { name: `\u202e#1040${"\u0301".repeat(6)}\0${"\u0301".repeat(6)}\u200f` });
    await arrive(1040);
    await pass();
    expect((await row(1040)).name).toBe(`#1040${"\u0301".repeat(8)}`);
  });

  it("PRO-08 erases a kept request once it can no longer be sent again", async () => {
    shopOrder(1023);
    await arrive(1023);
    crashAfterCreate = true;
    await pass();
    await event("orders/cancelled", { id: 1023 });
    later(61);
    await pass();
    expect((await row(1023)).request.body.recipient.name).toBe("Sami Test");
    later(21 * 3600);
    await pass();
    expect(await row(1023)).toMatchObject({ reason: "unknown", request: null });
  });

  it("PRO-08 finds in the hourly look an order whose event was missed", async () => {
    shopOrder(1009);
    listed = ["1009", "1001"];
    later(3601);
    await pass();
    await pass();
    listed = [];
    expect((await row(1009)).state).toBe("sent");
    expect(
      (await q("select count(*)::int as n from core.shopify_orders where shopify_id = 1001"))
        .rows[0].n,
    ).toBe(1);
  });

  it("PRO-08 tells Shopify the statuses once: one fulfillment, then its events", async () => {
    made.length = 0;
    const { order_id, tracking_number } = await row(1002);
    await move(order_id, "confirmed");
    await pass();
    expect(made).toEqual([]);
    expect((await row(1002)).pushed_status).toBe("confirmed");
    await move(order_id, "picked_up");
    await pass();
    expect(orders.get("1002")!.fulfillments).toEqual([
      expect.objectContaining({ number: tracking_number, events: ["CARRIER_PICKED_UP"] }),
    ]);
    expect(made.find((c) => c.name === "FastgoFulfill")!.variables.fulfillment).toMatchObject({
      notifyCustomer: true,
      trackingInfo: { company: "Apex Delivery", url: `${ORIGIN}/fr/suivi?n=${tracking_number}` },
    });
    await move(order_id, "delivered");
    await pass();
    later(9000);
    await pass();
    expect(orders.get("1002")!.fulfillments[0]!.events).toEqual(["CARRIER_PICKED_UP", "DELIVERED"]);
    expect(made.filter((c) => c.name === "FastgoFulfill")).toHaveLength(1);
    expect(await row(1002)).toMatchObject({ pushed_status: "delivered", push_error: null });
  });

  it("PRO-08 shows another shop nothing, and the database no row without a shop", async () => {
    const mine = await row(1002);
    expect((await page("GET", "/orders", undefined, OTHER)).json()).toEqual({
      items: [],
      next_cursor: null,
    });
    expect((await page("GET", "/shop", undefined, OTHER)).json().connection).toBeNull();
    expect((await page("POST", `/orders/${mine.id}/send`, {}, OTHER)).statusCode).toBe(404);
    expect(
      (
        await page(
          "POST",
          `/orders/${mine.id}/weight-price`,
          { decision: "accept", total_millimes: 1 },
          OTHER,
        )
      ).statusCode,
    ).toBe(404);
    const count = sql`select (select count(*) from core.shopify_shops)::int as shops, (select count(*) from core.shopify_orders)::int as orders`;
    const nobody = await appDb.withNoActor((tx) => tx.execute(count));
    expect(nobody.rows[0]).toEqual({ shops: 0, orders: 0 });
    const empty = await appDb.withShop("", (tx) => tx.execute(count));
    expect(empty.rows[0]).toEqual({ shops: 0, orders: 0 });
    const other = await appDb.withShop(OTHER, (tx) =>
      tx.execute(
        sql`select * from core.shopify_actor(${SHOP}, ${now().toISOString()}::timestamptz)`,
      ),
    );
    expect(other.rows).toEqual([]);
  });

  it("PRO-08 lists a page at a time", async () => {
    const first = (await page("GET", "/orders?limit=2")).json();
    expect(first.items).toHaveLength(2);
    const next = (await page("GET", `/orders?limit=2&cursor=${first.next_cursor}`)).json();
    expect(next.items.map((o: any) => o.id)).not.toContain(first.items[0].id);
    expect((await page("GET", "/orders?cursor=zzz")).statusCode).toBe(400);
  });

  it("PRO-08 goes on from the last order seen when a look stops before the end", async () => {
    const looks = () => made.filter((m) => m.name === "FastgoNewOrders");
    listed = ["1009"];
    endless = true;
    later(3601);
    const seen = now().toISOString();
    made.length = 0;
    await pass();
    expect(looks()).toHaveLength(20);
    listed = [];
    endless = false;
    later(3601);
    await pass();
    expect(looks().at(-1)!.variables.query).toContain(`updated_at:>='${seen}'`);
  });

  it("PRO-08 finds the orders placed between a revoked key and the next one of the company", async () => {
    await q("update core.api_keys set revoked_at = now() where id = $1", [key.id]);
    shopOrder(1024);
    await arrive(1024);
    expect(await row(1024)).toBeUndefined();
    const since = async () =>
      (await q("select connected_at from core.shopify_shops where shop = $1", [SHOP])).rows[0]
        .connected_at;
    const before = await since();
    key = await newKey(owner, "live");
    await page("PUT", "/connection", { api_key: key.secret });
    expect(await since()).toEqual(before);
    listed = ["1024"];
    await pass();
    listed = [];
    await pass();
    expect(await row(1024)).toMatchObject({ state: "sent", mode: "live" });
  });

  it("SEC3 R104 PRO-08: a shop of a company without an approved contract gets the refusal of a live key, and sends again after", async () => {
    await q(
      "update core.contracts set status = 'ended', ended_at = now() where company_id = $1 and status = 'approved'",
      [owner.company],
    );
    shopOrder(1031);
    await arrive(1031);
    await pass();
    expect(await row(1031)).toMatchObject({
      state: "refused",
      reason: "account:contractRequired",
      request: null,
    });
    await approveContract(testDb, owner.company);
    await page("POST", `/orders/${(await row(1031)).id}/send`, {});
    await pass();
    expect(await row(1031)).toMatchObject({ state: "sent", mode: "live" });
  });

  it("PRO-08 stops at once when the key is revoked", async () => {
    shopOrder(1010);
    await arrive(1010);
    await q("update core.api_keys set revoked_at = now() where id = $1", [key.id]);
    await pass();
    expect(await row(1010)).toMatchObject({ state: "refused", reason: "notConnected" });
    expect((await page("GET", "/shop")).json().connection).toBeNull();
    const res = await page("POST", `/orders/${(await row(1010)).id}/send`, {});
    expect([res.statusCode, res.json().error.fields]).toEqual([
      409,
      [{ name: "connection", reason: "notConnected" }],
    ]);
    expect((await page("GET", "/orders")).json().items[0].status).toBeNull();
    key = await newKey(owner, "test");
    await page("PUT", "/connection", { api_key: key.secret });
    await page("POST", `/orders/${(await row(1010)).id}/send`, {});
    await pass();
    expect(await row(1010)).toMatchObject({ state: "sent", mode: "test" });
    expect(await deliveries("#1010")).toHaveLength(0);
  });

  it("PRO-08 answers the privacy events", async () => {
    await event("customers/data_request", { shop_domain: SHOP, orders_requested: [1001] });
    expect((await row(1001)).data_requested_at).not.toBeNull();
    shopOrder(1011, {}, { city: "Kairouan Est" });
    await arrive(1011);
    await pass();
    // The signature covers the body only: another shop in the header changes nothing.
    await event("customers/redact", { shop_domain: OTHER, orders_to_redact: [1001] });
    expect((await row(1001)).name).toBe("#1001");
    await event("customers/redact", { shop_domain: SHOP, orders_to_redact: [1001, 1011] });
    expect(await row(1001)).toMatchObject({ name: "", city: null, request: null, state: "sent" });
    expect(await row(1011)).toMatchObject({ name: "", request: null });
  });

  it("PRO-08 disconnects on uninstall unless the shop was connected again since, then erases it", async () => {
    shopOrder(1012);
    await arrive(1012);
    await event("app/uninstalled", {}, { at: Date.parse("2027-03-01T00:00:00Z") });
    expect((await page("GET", "/shop")).json().connection).not.toBeNull();
    await event("app/uninstalled", {});
    expect((await page("GET", "/shop")).json().connection).toBeNull();
    expect(await row(1012)).toMatchObject({ state: "refused", reason: "notConnected" });
    made.length = 0;
    later(7200);
    await pass();
    expect(made).toEqual([]);
    await event("shop/redact", { shop_domain: SHOP });
    expect((await q("select count(*)::int as n from core.shopify_shops")).rows[0].n).toBe(0);
    expect((await q("select count(*)::int as n from core.shopify_orders")).rows[0].n).toBe(0);
    expect(logged.join("\n")).not.toMatch(/shpat_|Sami|20999101|fg_(live|test)_/);
  });

  it("PRO-08 limits the requests of one shop", async () => {
    const bearer = `Bearer ${await token("limite.myshopify.com")}`;
    let last = 200;
    for (let i = 0; i < 121; i++)
      last = (
        await app.inject({
          method: "GET",
          url: "/v1/shopify/shop",
          headers: { authorization: bearer },
        })
      ).statusCode;
    expect(last).toBe(429);
  });
});
