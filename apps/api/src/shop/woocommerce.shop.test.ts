/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHmac, randomUUID } from "node:crypto";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { approveContract } from "../int/approve-contract.ts";
import { account } from "../int/cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "../int/harness.ts";
import { runWebhooks } from "../merchants/webhooks/run-webhooks.ts";
import { HttpsWebhookSender } from "../merchants/webhooks/sender.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { ADMIN, API_HOST, hidden, Shop, SHOP_HOST, type Visitor, words } from "./shop.ts";

// PRO-08 done test: a customer buys in a WooCommerce shop, the order comes in at GOFAST, and its status goes back.
// Real: WordPress, WooCommerce, the plugin from its zip, the API over HTTPS, its database, the webhook worker and its sender (TLS and
// signature included). Simulated: the two names and their certificate (the sender is told that the shop's private address is public), the
// clock of the queue (it runs when a test says so), and the driver (a status is written as the database writes it for a real one).

const ORIGIN = `https://${API_HOST}`;
const SECRET = "s".repeat(40);
const KEY = Buffer.alloc(32, 9);
const SETTINGS = "/wp-admin/admin.php?page=gofast-delivery";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
let shop: Shop;
let admin: Visitor;
let liveKey: string;
let testKey: string;
let otherKey: string;
let company: string;
const q = async (text: string, values: unknown[] = []) =>
  (await testDb.superClient.query(text, values)).rows as any[];
const square = (lon: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} 36, ${lon + 0.1} 36, ${lon + 0.1} 36.1, ${lon} 36.1, ${lon} 36))', 4326))::geography`;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 4);
  await q(
    `insert into core.zones (name, name_ar, name_en, governorate, area, active) values
       ('Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10)}, true),
       ('Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1)}, true)`,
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
    merchantsOptions({
      db: appDb,
      redis,
      imports: { redis, authSecret: SECRET },
      webhookSecretKey: KEY,
      webUrl: ORIGIN,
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
  await app.listen(0, "127.0.0.1");

  company = (
    await q("insert into core.companies (legal_name) values ('Boutique Fictive') returning id")
  )[0].id;
  const id = await account(testDb, "merchant");
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, id],
  );
  const [person] = await q(
    `update core.accounts set phone_verified_at = now() where id = $1
     returning extract(epoch from sessions_valid_from)::text as v`,
    [id],
  );
  const cookie = await new SessionStore(redis).create(id, false, person.v);
  const newKey = async (mode: string) => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/me/api-keys",
      payload: { name: "Boutique", mode },
      headers: { cookie: `session=${cookie}`, origin: ORIGIN },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().secret as string;
  };
  // R104: a live key and COD need an approved contract
  await approveContract(testDb, company);
  liveKey = await newKey("live");
  testKey = await newKey("test");
  otherKey = await newKey("live");

  shop = await new Shop((app.getHttpServer().address() as AddressInfo).port).start();
  admin = await shop.signIn();
});
afterAll(async () => {
  await shop?.stop();
  await app?.close();
  await appDb?.close();
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

// ---- the merchant --------------------------------------------------------------------------------------------------------------------------
const connect = async (key: string) => {
  const page = (await admin.get(SETTINGS)).body;
  return admin.submit("/wp-admin/admin-post.php", {
    action: "gofast_connect",
    _wpnonce: hidden(page, "gofast_connect"),
    gofast_key: key,
  });
};
const choices = (over: Record<string, string> = {}): [string, string][] => [
  ...Object.entries({
    pickup_address: '12 Rue de l\'Atelier "Fictif"',
    pickup_city: "Alpha",
    pickup_landmark: "",
    pickup_from: "00:00",
    pickup_to: "23:59",
    lead_hours: "1",
    service: "standard",
    payment_mode: "cashPickup",
    parcel_type: "small",
    default_weight_g: "700",
    auto: "1",
    ...over,
  }).map(([k, v]): [string, string] => [`gofast[${k}]`, v]),
  ...[1, 2, 3, 4, 5, 6, 7].map((d): [string, string] => ["gofast[pickup_days][]", String(d)]),
];
const saveChoices = async (over?: Record<string, string>) => {
  const page = (await admin.get(SETTINGS)).body;
  return admin.submit("/wp-admin/admin-post.php", [
    ["action", "gofast_save"],
    ["_wpnonce", hidden(page, "gofast_save")],
    ...choices(over),
  ]);
};
/** Opens the order in WordPress and saves it with one of its actions, as the button does. */
const orderAction = async (id: number, action: string, fields: Record<string, string> = {}) => {
  const url = `/wp-admin/admin.php?page=wc-orders&action=edit&id=${id}`;
  const { body } = await admin.get(url);
  const [, form] = /<form name="order"([\s\S]*?)<\/form>/.exec(body) ?? [];
  expect(form, "the order page").toBeTruthy();
  // The fields the page has, so that saving changes nothing else.
  const sent: [string, string][] = [];
  for (const [tag] of form!.matchAll(/<input[^>]*>/g)) {
    const at = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1];
    if (at("name") && !["checkbox", "radio", "submit", "button"].includes(at("type") ?? ""))
      sent.push([decode(at("name")!), decode(at("value") ?? "")]);
  }
  for (const [, name, inner] of form!.matchAll(
    /<select[^>]* name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g,
  )) {
    const chosen = /<option[^>]*value="([^"]*)"[^>]*selected/.exec(inner!)?.[1];
    if (chosen !== undefined) sent.push([name!, decode(chosen)]);
  }
  const over = { wc_order_action: action, ...fields };
  const r = await admin.submit(url, [
    ...sent.filter(([name]) => !(name in over)),
    ...Object.entries(over),
  ]);
  expect(r.status).toBe(200);
  return r.body;
};
const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

// ---- the customer --------------------------------------------------------------------------------------------------------------------------
let product = 0;
/** A purchase on the public shop, through the checkout WooCommerce's own pages use. */
async function buy(
  over: { city?: string; phone?: string; pay?: string; quantity?: number; note?: string } = {},
): Promise<number> {
  if (!product)
    product = Number(
      await shop.php(`$p = new WC_Product_Simple(); $p->set_name('Robe d\\'été "Lin"'); $p->set_regular_price('48.500');
        $p->set_weight('0.4'); $p->save(); echo $p->get_id();`),
    );
  const api = "/wp-json/wc/store/v1";
  const cart = await shop.request("GET", `${api}/cart`);
  const headers = {
    "cart-token": String(cart.headers["cart-token"]),
    nonce: String(cart.headers.nonce), // WooCommerce 9 still asks for it
    "content-type": "application/json",
  };
  const add = await shop.request(
    "POST",
    `${api}/cart/add-item`,
    headers,
    JSON.stringify({ id: product, quantity: over.quantity ?? 1 }),
  );
  expect(add.status, add.body).toBe(201);
  const who = {
    first_name: "Sami",
    last_name: "Destinataire",
    address_1: "1 Rue du Destinataire",
    address_2: "",
    city: over.city ?? "bravo",
    state: "Ariana",
    postcode: "2080",
    country: "TN",
    phone: over.phone ?? "20 999 101",
  };
  const paid = await shop.request(
    "POST",
    `${api}/checkout`,
    headers,
    JSON.stringify({
      billing_address: { ...who, email: "sami@client.example" },
      shipping_address: who,
      payment_method: over.pay ?? "cod",
      customer_note: over.note ?? "",
    }),
  );
  expect(paid.status, paid.body).toBe(200);
  return JSON.parse(paid.body).order_id;
}

// ---- reading both sides --------------------------------------------------------------------------------------------------------------------
type InShop = {
  status: string;
  notes: string[];
  state: string;
  id: string;
  tracking: string;
  gofast: string;
  reason: string;
  test: string;
  request: string;
};
const inShop = async (id: number): Promise<InShop> =>
  JSON.parse(
    await shop.php(`$o = wc_get_order(${id}); $m = fn($k) => (string) $o->get_meta('_gofast_' . $k);
      echo wp_json_encode(['status' => $o->get_status(), 'notes' => array_map(fn($n) => $n->content, wc_get_order_notes(['order_id' => ${id}])),
        'state' => $m('state'), 'id' => $m('order_id'), 'tracking' => $m('tracking'), 'gofast' => $m('status'), 'reason' => $m('reason'),
        'test' => $m('test'), 'request' => $m('request')]);`),
  );
const gofastOrders = async () =>
  Number(
    (await q("select count(*) as n from core.orders where owner_company_id = $1", [company]))[0].n,
  );
const codAtGofast = async (id: string) =>
  Number(
    (await q("select sum(cod_millimes) as n from core.parcels where order_id = $1", [id]))[0].n,
  );
/** The merchant changes the number of articles on the order. */
const setQuantity = (id: number, quantity: number) =>
  shop.php(`$o = wc_get_order(${id}); foreach ($o->get_items() as $i) { $i->set_quantity(${quantity}); $i->set_subtotal(48.5 * ${quantity});
    $i->set_total(48.5 * ${quantity}); $i->save(); } $o->calculate_totals(); $o->save();`);
/** Everything GOFAST keeps of an order, as text. */
const atGofast = async (id: string) =>
  JSON.stringify(
    (
      await q(
        `select row_to_json(o) as o, row_to_json(r) as r, row_to_json(a) as a,
           (select json_agg(p) from core.parcels p where p.order_id = o.id) as p
         from core.orders o join core.recipients r on r.id = o.recipient_id left join core.addresses a on a.id = r.address_id
         where o.id = $1`,
        [id],
      )
    )[0],
  );
const waitingActions = async (id: number) =>
  JSON.parse(
    await shop.php(`echo wp_json_encode(array_map(fn($a) => $a->get_schedule()->get_date()->getTimestamp() - time(),
      array_values(as_get_scheduled_actions(['hook' => 'gofast_send_order', 'args' => [${id}], 'status' => 'pending']))));`),
  ) as number[];

/** The driver moves the order at GOFAST; the worker tells the shop, over TLS and signed. */
async function move(gofastId: string, to: string, at = new Date()) {
  const [{ status: from }] = await q("select status from core.orders where id = $1", [gofastId]);
  await q(
    `update core.orders set status = $2::text,
       canceled_at = case when $2::text = 'canceled' then now() end,
       cancel_fee = case when $2::text = 'canceled' then 'none' end where id = $1`,
    [gofastId, to],
  );
  await q(
    "insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at) values ($1, 'order', $1, $2, $3, $4)",
    [gofastId, from, to, at],
  );
}
const sender = new HttpsWebhookSender({
  resolve: async () => [{ address: "127.0.0.1", family: 4 }],
  isPublic: () => true,
  request: (options, onResponse) =>
    https.request({ ...options, port: shop.port, ca: shop.ca }, onResponse),
});
async function tell() {
  // the events of one order go one after the other
  for (let i = 0; i < 6; i++) await runWebhooks(workerDb, sender, KEY);
  const left = await q("select * from core.webhook_deliveries where state <> 'sent'");
  expect(left, "every event was received by the shop").toEqual([]);
}
const signed = (body: string, over: { secret?: string; at?: number; id?: string } = {}) => {
  const id = over.id ?? randomUUID();
  const at = String(over.at ?? Math.floor(Date.now() / 1000));
  const key = Buffer.from((over.secret ?? "").replace("whsec_", ""), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${at}.${body}`).digest("base64");
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": at,
    "webhook-signature": `v1,${signature}`,
  };
};
const secretInShop = () => shop.php("echo get_option('gofast_connection')['webhook_secret'];");
const EVENTS = "/wp-json/gofast/v1/events";

// ---- the price after weighing (R208) -------------------------------------------------------------------------------------------------------
/** An agent weighs the parcel heavier than declared: the database asks the merchant for a new price, or asks again. */
async function weigh(gofastId: string, extra: number) {
  const [{ id: parcel }] = await q(
    "update core.parcels set status = 'taken', weight_measured_g = 5000 where order_id = $1 returning id",
    [gofastId],
  );
  const agent = await account(testDb, "agent");
  await appDb.withActor({ userId: agent, accountId: agent, role: "agent" }, (tx) =>
    tx.execute(sql`select core.price_parcel_weight(${parcel}::uuid, ${extra}::bigint, now())`),
  );
}
const totalAtGofast = async (id: string) =>
  Number((await q("select total_millimes as n from core.orders where id = $1", [id]))[0].n);
const priceAtGofast = async (id: string) =>
  (
    await q(
      "select status from core.order_weight_prices where order_id = $1 order by seq desc limit 1",
      [id],
    )
  )[0]?.status as string | undefined;
const tnd = (millimes: number) =>
  `${Math.floor(millimes / 1000)},${String(millimes % 1000).padStart(3, "0")} TND`;
const orderPage = async (id: number) =>
  (await admin.get(`/wp-admin/admin.php?page=wc-orders&action=edit&id=${id}`)).body;
/** An order picked up by the driver, then weighed; the webhook tells the shop, whose queue reads the order. */
async function weighedOrder(extra: number) {
  const id = await buy();
  await shop.runQueue();
  const { id: gofastId } = await inShop(id);
  await move(gofastId, "picked_up");
  await tell();
  const before = await totalAtGofast(gofastId);
  await weigh(gofastId, extra);
  await tell();
  await shop.runQueue();
  const waiting = await shop.php(`echo wc_get_order(${id})->get_meta('_gofast_new_price');`);
  expect(waiting, "the shop holds the new price").toContain(`"total":${before + extra}`);
  return { id, gofastId, before };
}

// ---- the tests, in the order a merchant lives them -----------------------------------------------------------------------------------------
describe("PRO-08 a WooCommerce shop", () => {
  // #639: GOFAST takes 60 calls a minute from one company, and this file makes about 80. On a fast machine the 61st came within the minute,
  // was refused, and the shop asked again 10 minutes later. Each test has its own minute (partner-api.int.test.ts proves the limit).
  beforeEach(() => redis.del(`rl:partner:${company}:live`, `rl:partner:${company}:test`));

  it("PRO-08: refuses what is not a key and a key GOFAST does not know", async () => {
    expect(words((await connect("bonjour")).body)).toContain("This is not an Apex Delivery key");
    expect(words((await connect(`fg_live_${"0".repeat(64)}`)).body)).toContain(
      "Apex Delivery refuses the key",
    );
    expect(await q("select 1 from core.webhooks")).toEqual([]);
  });

  it("PRO-08: a key is all it takes: the address for the statuses is added at GOFAST by itself, once", async () => {
    const page = (await connect(liveKey)).body;
    expect(words(page)).toContain("Connected. The orders are real deliveries.");
    expect(page).not.toContain(liveKey);
    // pasted again: no second address
    const secret = await secretInShop();
    expect(words((await connect(liveKey)).body)).toContain("Connected.");
    expect(await secretInShop()).toBe(secret);
    const hooks = await q("select mode, url from core.webhooks");
    expect(hooks).toEqual([{ mode: "live", url: `https://${SHOP_HOST}${EVENTS}` }]);
  });

  it("PRO-08: sends nothing before the pickup address is known, then offers the délégations GOFAST serves", async () => {
    const early = await buy();
    expect((await inShop(early)).state).toBe("");
    expect(words((await saveChoices({ pickup_from: "18:00", pickup_to: "09:00" })).body)).toContain(
      "Not saved: choose at least one day",
    );
    const page = (await saveChoices()).body;
    expect(page).toContain("Settings saved.");
    expect(page).toMatch(/<option value="Alpha"\s+selected='selected'>/);
    expect(page).toContain("12 Rue de l&#039;Atelier &quot;Fictif&quot;");
  });

  let sent: InShop;
  let first = 0;
  it("PRO-08: an order paid on delivery comes in at GOFAST with the amount to collect", async () => {
    first = await buy({ quantity: 2, note: 'Sonner "deux" fois \\ étage 3' });
    expect(await inShop(first)).toMatchObject({ status: "processing", state: "queued" });
    expect(await gofastOrders()).toBe(0);
    await shop.runQueue();
    sent = await inShop(first);
    expect(sent).toMatchObject({
      status: "processing",
      state: "sent",
      gofast: "received",
      test: "no",
      request: "",
    });
    expect(await waitingActions(first)).toEqual([]);
    const res = await app.inject({
      method: "GET",
      url: `/v1/partner/orders/${sent.id}`,
      headers: { authorization: `Bearer ${liveKey}` },
    });
    expect(res.json()).toMatchObject({
      tracking_number: sent.tracking,
      recipient_name: "Sami Destinataire",
      service: "standard",
      payment_mode: "cashPickup",
      cod_total_millimes: 97_000,
      parcels: [{ weight_g: 800, cod_millimes: 97_000 }],
    });
    const row = await atGofast(sent.id);
    for (const text of ["+21620999101", "1 Rue du Destinataire, 2080", "2 x Robe d'été"])
      expect(row).toContain(text);
    expect(row).toContain(JSON.stringify('Sonner "deux" fois \\ étage 3').slice(1, -1));
  });

  it("PRO-08: its status goes back, step by step, and delivered completes the shop's order", async () => {
    await tell();
    for (const status of ["confirmed", "assigned", "picked_up", "in_transit"])
      await move(sent.id, status);
    await tell();
    expect(await inShop(first)).toMatchObject({ status: "processing", gofast: "in_transit" });
    await move(sent.id, "delivered");
    await tell();
    const now = await inShop(first);
    expect(now).toMatchObject({ status: "completed", gofast: "delivered" });
    expect(now.notes.join("\n")).toContain("Apex Delivery: On the way.");
  });

  it("PRO-08: an order that is not GOFAST's to deliver is left alone", async () => {
    const before = await gofastOrders();
    const id = Number(
      await shop.php(`$o = wc_create_order(); $p = new WC_Product_Simple(); $p->set_name('Carte cadeau'); $p->set_virtual(true);
        $p->set_regular_price('10'); $p->save(); $o->add_product($p); $o->set_billing_country('TN'); $o->set_status('processing'); $o->save();
        echo $o->get_id();`),
    );
    await shop.runQueue().catch(() => undefined);
    expect((await inShop(id)).state).toBe("");
    expect(await gofastOrders()).toBe(before);
  });

  it("PRO-08: an answer that gets lost never makes a second delivery", async () => {
    const before = await gofastOrders();
    const id = await buy({ pay: "bacs" });
    expect((await inShop(id)).state).toBe(""); // not paid yet
    await shop.php(`wc_get_order(${id})->update_status('processing');`);
    shop.fault = "lose";
    await shop.runQueue();
    shop.fault = null;
    expect(await gofastOrders()).toBe(before + 1);
    expect((await inShop(id)).state).toBe("queued");
    const [delay] = await waitingActions(id);
    expect(delay).toBeGreaterThan(30);
    expect(delay).toBeLessThanOrEqual(60);
    // the status moved while the shop did not know its order: the event is not taken, the read after the retry is
    await move(
      (await q("select id from core.orders order by created_at desc limit 1"))[0].id,
      "confirmed",
    );
    await tell();
    await shop.php(`GoFast\\WooCommerce\\Sender::run(${id});`);
    expect(await inShop(id)).toMatchObject({ state: "sent", gofast: "confirmed" });
    expect(await gofastOrders()).toBe(before + 1);
    expect(await waitingActions(id)).toEqual([]);
  });

  it("PRO-08: waits as long as GOFAST asks when there are too many requests", async () => {
    const id = await buy({ quantity: 3 });
    shop.fault = "busy";
    await shop.runQueue();
    shop.fault = null;
    const [delay] = await waitingActions(id);
    expect(delay).toBeGreaterThanOrEqual(3);
    expect(delay).toBeLessThanOrEqual(37);
    // nothing was received: what the merchant corrects in the meantime is what GOFAST gets
    await setQuantity(id, 1);
    await shop.php(`GoFast\\WooCommerce\\Sender::run(${id});`);
    const now = await inShop(id);
    expect(now.state).toBe("sent");
    expect(now.notes.join()).not.toContain("changed after it was sent");
    expect(await codAtGofast(now.id)).toBe(48_500);
  });

  it("PRO-08: an order changed while its answer was lost is said to the merchant, as is a later refund", async () => {
    const id = await buy({ quantity: 3 });
    shop.fault = "lose";
    await shop.runQueue();
    shop.fault = null;
    await setQuantity(id, 1);
    await shop.php(`GoFast\\WooCommerce\\Sender::run(${id});`);
    const now = await inShop(id);
    expect(await codAtGofast(now.id)).toBe(145_500);
    const said = (notes: string[]) =>
      notes.filter((n) => n.includes("the driver will collect 145,500 TND"));
    expect(said(now.notes)).toHaveLength(1);
    await shop.php(`wc_create_refund(['order_id' => ${id}, 'amount' => '10']);`);
    expect(said((await inShop(id)).notes)).toHaveLength(2);
  });

  it("PRO-08: an order closed while it is on its way is said to the merchant", async () => {
    const id = await buy();
    shop.meanwhile = () => shop.php(`wc_get_order(${id})->update_status('cancelled');`);
    await shop.runQueue();
    const now = await inShop(id);
    expect(now).toMatchObject({ state: "sent", status: "cancelled" });
    expect(now.notes.join()).toContain("Cancel the delivery in your Apex Delivery space.");
  });

  it("PRO-08: a lost answer is not asked again with another key, which may be of another company", async () => {
    const id = await buy();
    shop.fault = "lose";
    await shop.runQueue();
    shop.fault = null;
    const before = await gofastOrders();
    await shop.php(`$c = get_option('gofast_connection'); update_option('was', $c); $c['key'] = '${otherKey}';
      update_option('gofast_connection', $c, false); GoFast\\WooCommerce\\Sender::run(${id});`);
    expect((await inShop(id)).state).toBe("unknown");
    await shop.php(
      "update_option('gofast_connection', get_option('was'), false); delete_option('was');",
    );
    expect(await gofastOrders()).toBe(before);
  });

  it("PRO-08: an order whose sending was interrupted goes back in the queue, an old one is said", async () => {
    const [id, old] = [await buy(), await buy()];
    await shop.php(`foreach ([${id}, ${old}] as $i) as_unschedule_all_actions('gofast_send_order', [$i], 'gofast');
      $o = wc_get_order(${old}); $o->set_date_created(time() - 80000); $o->save();`);
    expect(await waitingActions(id)).toEqual([]);
    await shop.wpCli("cron", "event", "run", "gofast_find_interrupted");
    expect(await waitingActions(id)).toHaveLength(1);
    expect(await inShop(old)).toMatchObject({ state: "refused", reason: "interrupted" });
    await shop.php(`GoFast\\WooCommerce\\Sender::run(${id});`);
    expect((await inShop(id)).state).toBe("sent");
  });

  it("PRO-08: an order with no country is in the country of the shop", async () => {
    const id = await buy({ pay: "bacs" });
    await shop.php(`$o = wc_get_order(${id}); $o->set_billing_country(''); $o->set_shipping_country(''); $o->save();
      $o->update_status('processing');`);
    await shop.runQueue();
    expect((await inShop(id)).state).toBe("sent");
  });

  it("PRO-08: a copy of the shop at another address sends nothing", async () => {
    const before = await gofastOrders();
    // Copying a shop writes the new address everywhere in the database.
    const kept = await shop.php("echo wp_json_encode(get_option('gofast_connection'));");
    expect(kept.replaceAll("\\/", "/")).not.toContain(SHOP_HOST);
    const [id, connected] = (
      await shop.php(`add_filter('option_siteurl', fn() => 'https://staging.example'); $o = wc_get_order(${await buy({ pay: "bacs" })});
        $o->update_status('processing'); echo $o->get_id(), ' ', GoFast\\WooCommerce\\Settings::connection() ? 'yes' : 'no';`)
    ).split(" ");
    expect(connected).toBe("no");
    expect(await inShop(Number(id))).toMatchObject({ state: "refused", reason: "notConnected" });
    expect(await gofastOrders()).toBe(before);
  });

  it("PRO-08: after 20 hours without an answer a person looks before it is sent again", async () => {
    const id = await buy();
    shop.fault = "lose";
    await shop.runQueue();
    shop.fault = null;
    const before = await gofastOrders();
    await shop.php(`$o = wc_get_order(${id}); $r = json_decode($o->get_meta('_gofast_request'), true); $r['at'] -= 72001;
      $o->update_meta_data('_gofast_request', wp_json_encode($r)); $o->save_meta_data(); GoFast\\WooCommerce\\Sender::run(${id});`);
    expect((await inShop(id)).state).toBe("unknown");
    await orderAction(id, "gofast_send");
    expect((await inShop(id)).state).toBe("unknown");
    expect(await gofastOrders()).toBe(before);
    await orderAction(id, "gofast_send", { gofast_checked: "1" });
    expect((await inShop(id)).state).toBe("sent");
    expect(await gofastOrders()).toBe(before + 1);
  });

  it("PRO-08: a city GOFAST does not know is said on the order, and the merchant picks the délégation", async () => {
    const id = await buy({ city: "Ville Inconnue" });
    await shop.runQueue();
    expect(await inShop(id)).toMatchObject({
      status: "processing",
      state: "refused",
      reason: "recipient.city:outOfZone",
    });
    const page = await orderAction(id, "gofast_send", { gofast_city: "Bravo" });
    const now = await inShop(id);
    expect(now.state).toBe("sent");
    expect(page).toContain(now.tracking);
    const row = await atGofast(now.id);
    expect(row).toContain("Ville Inconnue");
    // sent once: the page no longer offers it
    expect(page).not.toContain('value="gofast_send"');
    const before = await gofastOrders();
    await shop.php(`GoFast\\WooCommerce\\Sender::send_now(${id}, true);`);
    expect(await gofastOrders()).toBe(before);
  });

  it("PRO-08: a phone that is not Tunisian is refused before any call", async () => {
    const id = await buy({ phone: "+33612345678" });
    shop.calls.length = 0;
    await shop.runQueue();
    expect(await inShop(id)).toMatchObject({ state: "refused", reason: "phone" });
    expect(shop.calls).toEqual([]);
  });

  it("PRO-08: only GOFAST's own fresh signature changes an order, and never backwards", async () => {
    const id = await buy();
    await shop.runQueue();
    await tell();
    const order = await inShop(id);
    const body = (status: string, at = new Date().toISOString()) =>
      JSON.stringify({
        type: "order.status_changed",
        timestamp: at,
        data: {
          order_id: order.id,
          tracking_number: order.tracking,
          status,
          previous_status: null,
          test: false,
        },
      });
    const secret = await secretInShop();
    const post = (text: string, headers: Record<string, string>) =>
      shop.request("POST", EVENTS, headers, text).then((r) => r.status);
    const good = body("delivered");
    const now = Math.floor(Date.now() / 1000);
    expect(await post(good, { "content-type": "application/json" })).toBe(401);
    expect(
      await post(good, signed(good, { secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` })),
    ).toBe(401);
    expect(await post(body("lost"), signed(good, { secret }))).toBe(401);
    expect(await post(good, signed(good, { secret, at: now - 301 }))).toBe(401);
    expect(await post(good, signed(good, { secret, at: now + 302 }))).toBe(401);
    expect((await inShop(id)).gofast).toBe("received");

    const transit = body("in_transit");
    const headers = signed(transit, { secret });
    expect(
      await post(transit, {
        ...headers,
        "webhook-signature": `v1,AAAA ${headers["webhook-signature"]}`,
      }),
    ).toBe(200);
    const older = body("confirmed", new Date(Date.now() - 3_600_000).toISOString());
    expect(await post(older, signed(older, { secret }))).toBe(200);
    expect((await inShop(id)).gofast).toBe("in_transit");
    // the same event twice: one note
    expect(await post(transit, headers)).toBe(200);
    expect((await inShop(id)).notes.filter((n) => n.includes("On the way"))).toHaveLength(1);
    // an order of the company made elsewhere is received and left alone
    const other = transit.replace(order.id, "00000000-0000-4000-8000-000000000000");
    expect(await post(other, signed(other, { secret }))).toBe(200);
  });

  it("SEC8 PRO-08: an event is taken once; one that could not be taken is taken when it comes again", async () => {
    const id = await buy();
    await shop.runQueue();
    await tell();
    const order = await inShop(id);
    const secret = await secretInShop();
    const body = (type: string, more = {}) =>
      JSON.stringify({
        type,
        timestamp: new Date().toISOString(),
        data: { order_id: order.id, ...more },
      });
    const post = async (text: string, headers: Record<string, string>) => {
      const r = await shop.request("POST", EVENTS, headers, text);
      return [r.status, JSON.parse(r.body).taken];
    };

    const weighed = body("order.weight_price_changed");
    const headers = signed(weighed, { secret });
    expect(await post(weighed, headers)).toEqual([200, true]);
    shop.calls.length = 0;
    await shop.runQueue();
    expect(shop.calls.length).toBeGreaterThan(0);
    shop.calls.length = 0;
    expect(await post(weighed, headers)).toEqual([200, false]);
    // The id counts, whatever the time it is signed at.
    const id2 = headers["webhook-id"];
    const later = Math.floor(Date.now() / 1000) + 1;
    expect(await post(weighed, signed(weighed, { secret, id: id2, at: later }))).toEqual([
      200,
      false,
    ]);
    await shop.runQueue();
    expect(shop.calls).toEqual([]);
    // Another event of the same content is another event.
    expect(await post(weighed, signed(weighed, { secret }))).toEqual([200, true]);
    // It is remembered for 10 minutes.
    const left = Number(
      await shop.php(
        `echo (int) get_option('_transient_timeout_gofast_event_' . md5('${id2}')) - time();`,
      ),
    );
    expect(left).toBeGreaterThan(500);
    expect(left).toBeLessThanOrEqual(600);

    // The order is busy: 503, and the same delivery is taken once it is free.
    const transit = body("order.status_changed", { status: "in_transit" });
    const again = signed(transit, { secret });
    const held = shop.php(
      `global $wpdb; $wpdb->get_var("SELECT GET_LOCK('gofast_" . substr(md5(DB_NAME . $wpdb->prefix), 0, 12) . "_${id}', 5)"); sleep(12); echo 'free';`,
    );
    await new Promise((r) => setTimeout(r, 4_000));
    expect(await post(transit, again)).toEqual([503, false]);
    expect(await held).toBe("free");
    expect(await post(transit, again)).toEqual([200, true]);
    expect((await inShop(id)).gofast).toBe("in_transit");
  });

  it("PRO-08: a delivery made with no network comes late, and is not lost after a status read by hand", async () => {
    const id = await buy();
    await shop.runQueue();
    const { id: gofastId } = await inShop(id);
    await move(gofastId, "in_transit");
    await tell();
    const handedOver = new Date();
    await new Promise((r) => setTimeout(r, 2_100));
    await orderAction(id, "gofast_refresh");
    await move(gofastId, "delivered", handedOver);
    await tell();
    await shop.runQueue();
    expect(await inShop(id)).toMatchObject({ status: "completed", gofast: "delivered" });
  });

  it("PRO-08: an order canceled at GOFAST can be sent again", async () => {
    const id = await buy();
    await shop.runQueue();
    const old = await inShop(id);
    await move(old.id, "canceled");
    await tell();
    expect((await inShop(id)).status).toBe("on-hold");
    await orderAction(id, "gofast_send");
    const now = await inShop(id);
    expect(now).toMatchObject({ state: "sent", gofast: "received" });
    expect(now.id).not.toBe(old.id);
  });

  it("PRO-08: a return puts the order on hold; an order the merchant closed is not reopened", async () => {
    const [a, b] = [await buy(), await buy()];
    await shop.runQueue();
    const [x, y] = [await inShop(a), await inShop(b)];
    await shop.php(`wc_get_order(${b})->update_status('cancelled');`);
    expect((await inShop(b)).notes.join()).toContain(
      "Cancel the delivery in your Apex Delivery space.",
    );
    await move(x.id, "returned");
    await move(y.id, "delivered");
    await tell();
    expect(await inShop(a)).toMatchObject({ status: "on-hold", gofast: "returned" });
    expect(await inShop(b)).toMatchObject({ status: "cancelled", gofast: "delivered" });
  });

  it("PRO-08: the merchant can read the status by hand when an event was missed", async () => {
    const id = await buy();
    await shop.runQueue();
    const { id: gofastId } = await inShop(id);
    await q("update core.orders set status = 'confirmed' where id = $1", [gofastId]);
    await orderAction(id, "gofast_refresh");
    expect((await inShop(id)).gofast).toBe("confirmed");
  });

  it("PRO-08: the order number of the shop goes to GOFAST, and the tracking number is a link", async () => {
    const id = await buy();
    await shop.runQueue();
    const { id: gofastId, tracking } = await inShop(id);
    expect(await q("select shop_reference from core.orders where id = $1", [gofastId])).toEqual([
      { shop_reference: String(id) },
    ]);
    const link = `<a href="${ORIGIN}/fr/suivi?n=${tracking}" target="_blank" rel="noopener"><span dir="ltr">${tracking}</span></a>`;
    expect(await orderPage(id)).toContain(link);
    expect((await admin.get("/wp-admin/admin.php?page=wc-orders")).body).toContain(link);
  });

  it("PRO-08 R208: a price after weighing waits for the merchant, who accepts it from the order", async () => {
    const { id, gofastId, before } = await weighedOrder(3000);
    const total = before + 3000;
    const waits = `the price of the delivery changes from ${tnd(before)} to ${tnd(total)}`;
    expect((await inShop(id)).notes.filter((n) => n.includes(waits))).toHaveLength(1);
    expect((await inShop(id)).status).toBe("processing");
    const page = await orderPage(id);
    for (const text of ["New price to accept", tnd(before), tnd(total)])
      expect(words(page)).toContain(text);
    expect(page).toContain('value="gofast_accept_price"');
    expect(page).toContain('value="gofast_refuse_price"');
    expect(await totalAtGofast(gofastId)).toBe(before);

    const after = await orderAction(id, "gofast_accept_price");
    expect(await totalAtGofast(gofastId)).toBe(total);
    expect(await priceAtGofast(gofastId)).toBe("accepted");
    expect((await inShop(id)).notes.join()).toContain(
      `The new Apex Delivery price is accepted: ${tnd(total)}.`,
    );
    expect((await inShop(id)).status).toBe("processing");
    expect(after).not.toContain('value="gofast_accept_price"');
    expect(words(after)).toContain(tnd(total));
  });

  it("PRO-08 R208: a refused price charges nothing more, and can still be accepted", async () => {
    const { id, gofastId, before } = await weighedOrder(3000);
    const page = await orderAction(id, "gofast_refuse_price");
    expect(await priceAtGofast(gofastId)).toBe("refused");
    expect(await totalAtGofast(gofastId)).toBe(before);
    expect((await inShop(id)).notes.join()).toContain("The new price is refused.");
    expect(page).toContain('value="gofast_accept_price"');
    expect(page).not.toContain('value="gofast_refuse_price"');
    expect(page).toContain("<strong>New price refused</strong>");
    expect(page).not.toContain("New price to accept");
  });

  it("PRO-08 R208: a price that moved since the page was opened, or was not on it, changes nothing", async () => {
    const { id, gofastId, before } = await weighedOrder(3000);
    // the page was opened at the first price, then the parcel was weighed again
    await weigh(gofastId, 4000);
    await orderAction(id, "gofast_accept_price", { gofast_price_seen: String(before + 3000) });
    expect(await totalAtGofast(gofastId)).toBe(before);
    expect(await priceAtGofast(gofastId)).toBe("pending");
    const { notes } = await inShop(id);
    expect(notes.join()).toContain("The price changed since you opened the order.");
    expect(notes.join()).toContain(`to ${tnd(before + 4000)}`);
    await orderAction(id, "gofast_accept_price", { gofast_price_seen: "" });
    expect(await totalAtGofast(gofastId)).toBe(before);
    expect((await inShop(id)).notes.join()).toContain("the new price was not on the page");
  });

  it("PRO-08: works the same when WooCommerce keeps its orders as posts", async () => {
    await shop.wpCli("wc", "hpos", "compatibility-mode", "enable");
    await shop.wpCli("wc", "hpos", "sync");
    await shop.wpCli("wc", "hpos", "disable");
    await shop.wpCli("wc", "hpos", "compatibility-mode", "disable");
    const id = await buy({ note: 'Appeler "avant" \\ merci' });
    await shop.runQueue();
    const { id: gofastId, state } = await inShop(id);
    expect(state).toBe("sent");
    await move(gofastId, "delivered");
    await tell();
    expect(await inShop(id)).toMatchObject({ status: "completed", gofast: "delivered" });
    const list = (await admin.get("/wp-admin/edit.php?post_type=shop_order")).body;
    expect(list).toContain((await inShop(id)).tracking);
    await shop.wpCli("wc", "hpos", "compatibility-mode", "enable");
    await shop.wpCli("wc", "hpos", "sync");
    await shop.wpCli("wc", "hpos", "enable");
  });

  it("PRO-08, EX13: with a test key an order is priced and delivered by nobody, then sent for real with a live key", async () => {
    expect(words((await connect(testKey)).body)).toContain("Connected with a test key.");
    // the address of the live key went with it
    expect(await q("select mode from core.webhooks")).toEqual([{ mode: "test" }]);
    const before = await gofastOrders();
    const id = await buy();
    await shop.runQueue();
    const tried = await inShop(id);
    expect(tried).toMatchObject({ state: "sent", test: "yes", status: "processing" });
    expect(tried.tracking).toMatch(/^TEST-/);
    await tell();
    expect(await gofastOrders()).toBe(before);
    await connect(liveKey);
    await orderAction(id, "gofast_send");
    expect(await inShop(id)).toMatchObject({ state: "sent", test: "no" });
    expect(await gofastOrders()).toBe(before + 1);
  });

  it("PRO-08: French and Arabic merchants read their language", async () => {
    // Only the choice of the person: this container holds no French WordPress.
    const page = (locale: string) =>
      shop.php(`add_filter('determine_locale', fn() => '${locale}'); GoFast\\WooCommerce\\Text::load(); wp_set_current_user(1);
        require_once ABSPATH . 'wp-admin/includes/admin.php'; GoFast\\WooCommerce\\Settings_Page::render();`);
    expect(await page("fr_BE")).toContain("Enlèvement et offre");
    expect(await page("ar")).toContain("الاستلام والعرض");
    expect(await page("en_US")).toContain("Pickup and offer");
  });

  it("PRO-08: a person without the right to manage the shop changes nothing, nor does another site", async () => {
    await shop.wpCli(
      "user",
      "create",
      "client",
      "client@client.example",
      "--role=customer",
      "--user_pass=client-de-test",
    );
    const customer = await shop.signIn("client", "client-de-test");
    const asCustomer = await customer.post("/wp-admin/admin-post.php", {
      action: "gofast_disconnect",
    });
    expect(asCustomer.status).toBe(403);
    for (const action of ["gofast_connect", "gofast_disconnect", "gofast_save"]) {
      expect((await admin.post("/wp-admin/admin-post.php", { action })).status).toBe(403);
      const nobody = await shop.request(
        "POST",
        "/wp-admin/admin-post.php",
        { "content-type": "application/x-www-form-urlencoded" },
        `action=${action}`,
      );
      expect(nobody.status).toBeGreaterThanOrEqual(400);
    }
    expect(words((await admin.get(SETTINGS)).body)).toContain(
      "Connected. The orders are real deliveries.",
    );
  });

  it("PRO-08: no secret in the logs, no PHP warning of ours, and removing the plugin takes everything back", async () => {
    const secrets = [liveKey, testKey, await secretInShop(), ADMIN.password];
    const logs = await shop.exec([
      "sh",
      "-c",
      "cat /var/www/html/wp-content/debug.log /var/www/html/wp-content/uploads/wc-logs/* 2>/dev/null || true",
    ]);
    const table = await shop.php(
      `global $wpdb; echo wp_json_encode($wpdb->get_results("select message from {$wpdb->prefix}woocommerce_log"));`,
    );
    for (const secret of secrets) expect(logs + table).not.toContain(secret);
    expect(logs + table).not.toContain("Destinataire");
    expect(logs.split("\n").filter((line) => line.includes("gofast-delivery/"))).toEqual([]);

    await shop.wpCli("plugin", "deactivate", "gofast-delivery");
    await shop.wpCli("plugin", "uninstall", "gofast-delivery");
    expect(await q("select 1 from core.webhooks")).toEqual([]);
    expect(
      await shop.php(
        "echo wp_json_encode([get_option('gofast_connection'), get_option('gofast_settings')]);",
      ),
    ).toBe("[false,false]");
  });
});
