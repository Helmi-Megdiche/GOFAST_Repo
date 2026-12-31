import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SmsSender } from "../auth/sms.ts";
import { Keys } from "../auth/crypto.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DELIVERY_CODE_SEAL_INFO, sealDeliveryCode } from "../driver/delivery-code-seal.ts";
import { runTrackingSms } from "../orders/tracking-sms.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-38 SUI-02 R406: the recipient's personal link, over HTTP, against a real database and Redis.

const ORIGIN = "https://gofast.example";
const WEB = "https://app.gofast.example";
const SECRET = "s".repeat(40);

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const sealKey = new Keys(SECRET).derive(DELIVERY_CODE_SEAL_INFO);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(16).toString("base64url");
let ip = "10.30.0.1";
let seq = 0;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 4);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, pricingOptions(deps), ordersOptions({ ...deps, webUrl: WEB }));
  app = await createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers },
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

const open = (tok: string) =>
  app.inject({ method: "GET", url: `/v1/recipient-links/${tok}`, remoteAddress: ip });

type Parcel = { status: string; cod?: number; code?: string | null; codeExpiresInH?: number };
/** An order of a merchant (company) or of an individual, with its parcels, codes and one live link. Returns the token. */
async function seed(
  opts: {
    status?: string;
    owner?: "company" | "account";
    freightPayer?: "sender" | "recipient";
    total?: number;
    parcels?: Parcel[];
    endedHoursAgo?: number;
    linkExpiresInH?: number;
    locale?: "fr" | "ar" | "en";
    tracking?: string;
    instructions?: string;
  } = {},
) {
  seq += 1;
  const company = randomUUID();
  const account = randomUUID();
  const owner = opts.owner ?? "company";
  if (owner === "company") {
    await q(`insert into core.companies (id, legal_name) values ($1, $2)`, [
      company,
      `Boutique Lien ${seq}`,
    ]);
  } else {
    await q(
      `insert into core.accounts (id, kind, role, full_name, phone_e164) values ($1, 'customer', 'individual', 'Client Lien', $2)`,
      [account, `+2162077${String(1000 + seq)}`],
    );
  }
  const ownerCol = owner === "company" ? "owner_company_id" : "owner_account_id";
  const ownerId = owner === "company" ? company : account;
  const pickup = randomUUID();
  const dropAddr = randomUUID();
  const recipient = randomUUID();
  await q(`insert into core.addresses (id, ${ownerCol}, line) values ($1, $2, 'Rue Départ Test')`, [
    pickup,
    ownerId,
  ]);
  await q(
    `insert into core.addresses (id, ${ownerCol}, line, landmark) values ($1, $2, '34 Avenue Test', $3)`,
    [dropAddr, ownerId, "Près de la mosquée test"],
  );
  await q(
    `insert into core.recipients (id, ${ownerCol}, name, phone_e164, address_id) values ($1, $2, 'Destinataire Test', '+21620999001', $3)`,
    [recipient, ownerId, dropAddr],
  );
  const order = randomUUID();
  const tracking = opts.tracking ?? `FG-LK${String(seq).padStart(2, "0")}-${String(1000 + seq)}`;
  await q(
    `insert into core.orders (id, tracking_number, ${ownerCol}, service, payment_mode, freight_payer, recipient_locale, total_millimes, pickup_address_id, recipient_id)
     values ($1, $2, $3, 'standard', 'cashDelivery', $4, $5, $6, $7, $8)`,
    [
      order,
      tracking,
      ownerId,
      opts.freightPayer ?? "sender",
      opts.locale ?? "ar",
      opts.total ?? 8000,
      pickup,
      recipient,
    ],
  );
  if (opts.instructions !== undefined)
    await q(`update core.orders set delivery_instructions = $2 where id = $1`, [
      order,
      opts.instructions,
    ]);
  const codes: Record<number, string> = {};
  let pos = 0;
  for (const p of opts.parcels ?? [{ status: "in_transit", code: "4821" }]) {
    pos += 1;
    const id = randomUUID();
    await q(
      `insert into core.parcels (id, order_id, position, size, weight_declared_g, proof_level, cod_millimes)
       values ($1, $2, $3, 'small', 800, $4, $5)`,
      [
        id,
        order,
        pos,
        p.cod ? "codeOrAgentPhoneWithSignatureAndPhoto" : "codeOrPhotoWithPosition",
        p.cod ?? 0,
      ],
    );
    await q(`update core.parcels set status = $2 where id = $1`, [id, p.status]);
    if (p.code !== null && p.code !== undefined) {
      codes[pos] = p.code;
      await q(
        `insert into core.delivery_codes (parcel_id, code_hash, code_sealed, expires_at) values ($1, 'hash-not-the-code', $2, now() + make_interval(hours => $3))`,
        [id, sealDeliveryCode(sealKey, p.code), p.codeExpiresInH ?? 24],
      );
    }
  }
  if (opts.status && opts.status !== "received")
    await q(`update core.orders set status = $2 where id = $1`, [order, opts.status]);
  if (opts.endedHoursAgo !== undefined)
    await q(`update core.orders set ended_at = now() - make_interval(hours => $2) where id = $1`, [
      order,
      opts.endedHoursAgo,
    ]);
  const tok = token();
  await q(
    `insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, $3, now() + make_interval(hours => $4))`,
    [order, sha(tok), opts.locale ?? "ar", opts.linkExpiresInH ?? 24],
  );
  return { tok, order, tracking };
}

describe("T11 R406 SUI-02: the gate of the recipient link", () => {
  it("T11 SUI-02 a random token is 404, a malformed one 400, too many misses 429 with Retry-After", async () => {
    ip = "10.30.1.1";
    const miss = await open(token());
    expect(miss.statusCode).toBe(404);
    expect(miss.headers["cache-control"]).toBe("no-store");
    const bad = await open("nope");
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toContain("nope");
    let last = miss;
    for (let i = 0; i < 20; i += 1) last = await open(token());
    expect(last.statusCode).toBe(429);
    expect(Number(last.headers["retry-after"])).toBeGreaterThan(0);
    // another IP is not affected, and a live link of the blocked IP is refused as well
    const live = await seed();
    expect((await open(live.tok)).statusCode).toBe(429);
    ip = "10.30.1.2";
    expect((await open(live.tok)).statusCode).toBe(200);
  });

  it("T11 R406 an expired link and a link of an order ended 25 h ago are 404", async () => {
    ip = "10.30.2.1";
    const expired = await seed({ linkExpiresInH: -1 });
    const ended25 = await seed({
      status: "delivered",
      endedHoursAgo: 25,
      parcels: [{ status: "handed_over" }],
    });
    const ended23 = await seed({
      status: "delivered",
      endedHoursAgo: 23,
      parcels: [{ status: "handed_over" }],
    });
    const a = await open(expired.tok);
    const b = await open(ended25.tok);
    const unknown = await open(token());
    expect([a.statusCode, b.statusCode]).toEqual([404, 404]);
    // one answer for the three: the body does not tell why
    const shape = (r: { body: string }) => {
      const { error } = JSON.parse(r.body) as { error: Record<string, unknown> };
      return { ...error, trace_id: undefined };
    };
    expect(shape(a)).toEqual(shape(unknown));
    expect(shape(b)).toEqual(shape(unknown));
    // the check can fail: 23 h after the end the link still opens
    expect((await open(ended23.tok)).statusCode).toBe(200);
  });
});

describe("SUI-02: what the page shows", () => {
  it("SUI-02 a live link shows the status, eta, amount due, address and each parcel's code; a handed-over parcel's code is null", async () => {
    ip = "10.30.3.1";
    const s = await seed({
      status: "in_transit",
      instructions: "Sonner deux fois, 3e étage",
      freightPayer: "recipient",
      total: 8000,
      parcels: [
        { status: "in_transit", cod: 5000, code: "4821" },
        { status: "handed_over", cod: 0, code: "7305" },
        { status: "canceled", cod: 9000, code: "1111" },
      ],
    });
    const res = await open(s.tok);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    expect(body).toEqual({
      tracking_number: s.tracking,
      status: "in_transit",
      eta_at: null,
      eta_from: null,
      history: [],
      locale: "ar",
      sender_name: expect.stringMatching(/^Boutique Lien /),
      // the COD of the parcels not canceled (5000) plus the freight the recipient pays (8000)
      amount_due_millimes: 13_000,
      address: "34 Avenue Test",
      landmark: "Près de la mosquée test",
      instructions: "Sonner deux fois, 3e étage",
      parcels: [
        { position: 1, status: "in_transit", delivery_code: "4821", no_try_left: false },
        { position: 2, status: "handed_over", delivery_code: null, no_try_left: false },
      ],
      // SUI-03: nothing failed, picked or shared
      last_failure: null,
      slot_offer: null,
      chosen_slot: null,
      position_shared_at: null,
      // ESP-07: nothing to rate yet
      rating: null,
      // LIV-08: no cash entered by a driver
      cash_receipts: [],
    });
    const text = res.body;
    for (const secret of [
      "+2162",
      "hash-not-the-code",
      "sealed",
      "7305",
      "Rue Départ Test",
      "Destinataire Test",
    ])
      expect(text).not.toContain(secret);
  });

  it("SUI-02 an individual sender has no sender name, a sender who pays the freight leaves 0 to pay, no landmark is null", async () => {
    ip = "10.30.3.2";
    const s = await seed({
      owner: "account",
      freightPayer: "sender",
      parcels: [{ status: "in_transit" }],
      tracking: "FG-INDV-0001",
    });
    await q(
      `update core.addresses set landmark = '' where id = (select address_id from core.recipients where id = (select recipient_id from core.orders where id = $1))`,
      [s.order],
    );
    const body = (await open(s.tok)).json();
    expect(body).toMatchObject({
      sender_name: null,
      amount_due_millimes: 0,
      landmark: null,
      instructions: "",
      parcels: [{ position: 1, status: "in_transit", delivery_code: null, no_try_left: false }],
    });
  });

  it("SUI-02 a delivered order's link shows nothing left to pay", async () => {
    ip = "10.30.3.6";
    const s = await seed({
      status: "delivered",
      freightPayer: "recipient",
      total: 8000,
      parcels: [{ status: "handed_over", cod: 5000 }],
    });
    const body = (await open(s.tok)).json();
    expect(body.amount_due_millimes).toBe(0);
  });

  it("SUI-02 a partly handed-over order only asks for what is still to pay", async () => {
    ip = "10.30.3.7";
    const s = await seed({
      status: "in_transit",
      freightPayer: "recipient",
      total: 8000,
      parcels: [
        { status: "handed_over", cod: 3000 },
        { status: "returning", cod: 2000 },
        { status: "in_transit", cod: 5000 },
      ],
    });
    const body = (await open(s.tok)).json();
    // only the parcel still on its way (5000) plus the freight, the order not being over
    expect(body.amount_due_millimes).toBe(13_000);
  });

  it("SUI-02 a code past its expiry is null", async () => {
    ip = "10.30.3.3";
    const s = await seed({
      parcels: [
        { status: "in_transit", code: "2468", codeExpiresInH: -1 },
        { status: "in_transit", code: "1357", codeExpiresInH: 5 },
      ],
    });
    const body = (await open(s.tok)).json();
    expect(body.parcels.map((p: { delivery_code: string | null }) => p.delivery_code)).toEqual([
      null,
      "1357",
    ]);
  });

  it("SUI-02 a returning parcel's code is null, a delivery_failed one keeps it", async () => {
    ip = "10.30.3.5";
    const s = await seed({
      parcels: [
        { status: "returning", code: "8642" },
        { status: "delivery_failed", code: "9753" },
      ],
    });
    const body = (await open(s.tok)).json();
    expect(body.parcels.map((p: { delivery_code: string | null }) => p.delivery_code)).toEqual([
      null,
      "9753",
    ]);
  });

  it("R501 SUI-02 a parcel with no try left: no code, nothing to pay for it, nor the freight once nobody comes", async () => {
    ip = "10.30.3.6";
    const s = await seed({
      freightPayer: "recipient",
      total: 8000,
      parcels: [
        { status: "delivery_failed", cod: 5000, code: "4821" },
        { status: "in_transit", cod: 9000, code: "7305" },
      ],
    });
    const spent = (position: number) =>
      q(
        `update core.parcels p set attempts = o.delivery_attempts_max, status = 'delivery_failed'
           from core.orders o where o.id = p.order_id and o.tracking_number = $1 and p.position = $2`,
        [s.tracking, position],
      );
    const view = async () => {
      const body = (await open(s.tok)).json();
      const codes = body.parcels.map((x: { delivery_code: string | null }) => x.delivery_code);
      return [body.amount_due_millimes, codes];
    };
    expect(await view()).toEqual([22_000, ["4821", "7305"]]);
    await spent(1);
    expect(await view()).toEqual([17_000, [null, "7305"]]);
    await spent(2);
    expect(await view()).toEqual([0, [null, null]]);
    // and it stays so when their return starts
    await q(
      `update core.parcels p set status = 'returning' from core.orders o where o.id = p.order_id and o.tracking_number = $1`,
      [s.tracking],
    );
    expect(await view()).toEqual([0, [null, null]]);
  });

  it("R405 the public tracking still shows no code", async () => {
    ip = "10.30.3.4";
    const s = await seed({ parcels: [{ status: "in_transit", code: "9753" }] });
    const res = await app.inject({
      method: "GET",
      url: `/v1/tracking/${s.tracking}`,
      remoteAddress: ip,
    });
    expect(res.statusCode).toBe(200);
    // as a whole value: a random id or a time can hold these digits
    expect(res.body).not.toMatch(/(?<![\w.-])9753(?![\w.-])/);
    expect(res.body).not.toContain("code");
  });
});

describe("SUI-02: the tracking SMS carries the recipient link", () => {
  it("SUI-02 the tracking SMS carries a recipient link that opens", async () => {
    ip = "10.30.4.1";
    const s = await seed({
      locale: "ar",
      tracking: "FG-SMSL-0001",
      parcels: [{ status: "in_transit", code: "3141" }],
    });
    await q(`insert into core.outbox (topic, payload) values ('sms.tracking', $1::jsonb)`, [
      JSON.stringify({ template: "tracking", order_id: s.order }),
    ]);
    const sender = new CaptureSms();
    for (let i = 0; i < 5 && (await runTrackingSms(workerDb, sender, WEB)) > 0; i += 1);
    const mine = sender.sent.filter((m) => m.text.includes("FG-SMSL-0001"));
    expect(mine).toHaveLength(1);
    const found = mine[0]!.text.match(
      new RegExp(`${WEB}/ar/d/([A-Za-z0-9_-]{22})(?![A-Za-z0-9_-])`),
    );
    expect(found, mine[0]!.text).not.toBeNull();
    const tok = found![1]!;
    expect(mine[0]!.text).not.toContain("/suivi");
    // the database keeps the hash of the token, never the token
    const rows = (
      await q(
        `select token_hash, locale, expires_at - now() as left from core.recipient_links where order_id = $1 and token_hash = $2`,
        [s.order, sha(tok)],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].locale).toBe("ar");
    expect(
      (await q(`select 1 from core.recipient_links where token_hash = $1`, [tok])).rowCount,
    ).toBe(0);
    // the link opens, and shows the code of the parcel
    const res = await open(tok);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      tracking_number: "FG-SMSL-0001",
      parcels: [{ delivery_code: "3141" }],
    });
  });
});
