/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import {
  createDecipheriv,
  createECDH,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { importJWK, jwtVerify } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SmsSender } from "../auth/sms.ts";
import { Db } from "../db/index.ts";
import { runRecipientSms } from "../orders/recipient-sms.ts";
import { PROVISIONAL } from "../provisional.ts";
import { FcmSender } from "../push/fcm.ts";
import { type PushSenders, runPushOutbox } from "../push/run-push.ts";
import { WebPushSender } from "../push/sender.ts";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { closingPassword } from "./harness.ts";
import { brandText } from "@fastgo/i18n/brand";

// FE-13 (#177, screen IP02): web push at the departure, the arrival and the delivery. Real database, real driver events, a fake push service
// that really receives the encrypted message. The keys are made here. Fake data only.

const URL_ = "/v1/me/push-subscriptions";
const SUBJECT = "mailto:ops@example.test";
const vapidKeys = createECDH("prime256v1");
vapidKeys.generateKeys();
const vapid = {
  publicKey: vapidKeys.getPublicKey().toString("base64url"),
  // node drops the leading zeros of a key (1 key in 256), and web-push refuses one that is not 32 bytes long
  privateKey: Buffer.concat([Buffer.alloc(32), vapidKeys.getPrivateKey()])
    .subarray(-32)
    .toString("base64url"),
  subject: SUBJECT,
};

type Browser = ReturnType<typeof browser>;
function browser(host = "fcm.googleapis.com") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  const path = `/send/${randomUUID()}`;
  return {
    ecdh,
    auth,
    path,
    endpoint: `https://${host}${path}`,
    body: {
      endpoint: `https://${host}${path}`,
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    },
  };
}

/** RFC 8291 and 8188 (aes128gcm), written out with node:crypto so that it does not share code with the sender. */
function decrypt(b: Browser, body: Buffer): any {
  const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
  const info = (label: string) => Buffer.from(`${label}\0\x01`);
  const salt = body.subarray(0, 16);
  const idLength = body[20]!;
  const theirs = body.subarray(21, 21 + idLength);
  const sealed = body.subarray(21 + idLength);
  const ikm = hmac(
    hmac(b.auth, b.ecdh.computeSecret(theirs)),
    Buffer.concat([Buffer.from("WebPush: info\0"), b.ecdh.getPublicKey(), theirs, Buffer.of(1)]),
  );
  const prk = hmac(salt, ikm);
  const decipher = createDecipheriv(
    "aes-128-gcm",
    hmac(prk, info("Content-Encoding: aes128gcm")).subarray(0, 16),
    hmac(prk, info("Content-Encoding: nonce")).subarray(0, 12),
  );
  decipher.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString("utf8"));
}

let env: Env;
let workerDb: Db;
let service: Server;
let serviceUrl = "";
type Call = { path: string; headers: IncomingHttpHeaders; body: Buffer; openTransactions: number };
let calls: Call[] = [];
let answers: Record<string, number> = {};
const warnings: string[] = [];
/** #679: the pushes arrive together and the test has one connection, so the counts below are asked one after the other. */
let counted: Promise<unknown> = Promise.resolve();

beforeAll(async () => {
  env = await startDelivery({ vapidPublicKey: vapid.publicKey, fcm: true });
  workerDb = new Db(env.url("fastgo_worker"), 4);
  service = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      counted = counted
        .then(() =>
          env.one(
            `select count(*)::int as n from pg_stat_activity where usename = 'fastgo_worker' and xact_start is not null`,
          ),
        )
        .then((r) => {
          calls.push({
            path: req.url!,
            headers: req.headers,
            body: Buffer.concat(chunks),
            openTransactions: r.n,
          });
          res.writeHead(answers[req.url!] ?? 201).end();
        });
    });
  });
  await new Promise<void>((done) => service.listen(0, "127.0.0.1", done));
  serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
}, 240_000);
afterAll(async () => {
  service?.close();
  await workerDb?.close();
  await env?.stop();
});
beforeEach(async () => {
  await env.q("delete from core.outbox");
  calls = [];
  answers = {};
  warnings.length = 0;
});

/** The production sender; only the transport is turned to the fake service. */
const sender = new WebPushSender(vapid, (url, init) =>
  fetch(serviceUrl + new URL(url).pathname, init),
);
const run = () =>
  runPushOutbox(
    workerDb,
    { web: sender },
    () => new Date(env.clock.now),
    (line) => warnings.push(line),
  );

const call = (method: "GET" | "POST" | "DELETE", cookie: string | undefined, payload?: unknown) =>
  env.app.inject({
    method,
    url: URL_,
    remoteAddress: "10.77.0.1",
    ...(payload === undefined ? {} : { payload: payload as object }),
    headers: { origin: ORIGIN, ...(cookie ? { cookie: `session=${cookie}` } : {}) },
  });

async function person(role = "individual", locale = "fr") {
  const id = (
    await env.one(
      `insert into core.accounts (kind, role, full_name, locale) values ('customer', $1, 'Client Test', $2) returning id`,
      [role, locale],
    )
  ).id as string;
  // a merchant signs in with its company (session.ts): without one the session is no session
  if (role === "merchant") {
    const company = (
      await env.one("insert into core.companies (legal_name) values ('Boutique Test') returning id")
    ).id as string;
    await env.q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
    await env.q("update core.accounts set kind = 'merchant' where id = $1", [id]);
    return env.session(id, false);
  }
  return env.session(id);
}
let closings = 0;
/** SEC4 (R105): the body that closes the account of a `person`, who has no phone until here: a real account has one. */
async function closingProof(id: string) {
  await env.q("update core.accounts set phone_e164 = $2 where id = $1", [
    id,
    `+216205571${String((closings += 1)).padStart(2, "0")}`,
  ]);
  return closingPassword({ query: env.q }, id);
}
const subscribe = async (who: { cookie: string }, b = browser()) => {
  const res = await call("POST", who.cookie, b.body);
  expect(res.statusCode).toBe(204);
  return b;
};
/** A delivery whose sender (the order's owner) is signed in. */
async function order(o: { locale?: string; n?: number; subscribed?: boolean } = {}) {
  const d = await env.driver();
  const m = await env.delivery(d.id, { n: o.n ?? 1 });
  const row = await env.one(
    "select owner_account_id, tracking_number from core.orders where id = $1",
    [m.order],
  );
  await env.q("update core.accounts set locale = $2 where id = $1", [
    row.owner_account_id,
    o.locale ?? "fr",
  ]);
  const owner = await env.session(row.owner_account_id);
  const phone = o.subscribed === false ? undefined : await subscribe(owner);
  return { d, m, owner, phone: phone!, tracking: row.tracking_number as string };
}
const accept = async (x: Awaited<ReturnType<typeof order>>) =>
  expect((await env.accept(x.d, x.m.mission)).statusCode).toBe(200);
const arrive = async (x: Awaited<ReturnType<typeof order>>, occurred?: string) => {
  const res = await env.event(x.d, x.m.mission, {
    type: "arrived",
    ...(occurred ? { occurred_at: occurred } : {}),
  });
  expect(res.statusCode).toBe(200);
};
const deliver = async (x: Awaited<ReturnType<typeof order>>, parcel: number) => {
  const codes = await env.codesOf(x.m.order);
  const res = await env.proof(x.d, x.m.parcels[parcel]!, env.proofBody(codes[parcel]!));
  expect(res.statusCode).toBeLessThan(300);
};
const queued = async (topic = "push.%") =>
  (
    await env.q(
      "select topic, attempts, payload, processed_at from core.outbox where topic like $1 order by created_at, id",
      [topic],
    )
  ).rows;
const subscriptions = async (accountId?: string) =>
  (
    await env.q(
      `select account_id, endpoint from core.push_subscriptions where $1::uuid is null or account_id = $1 order by refreshed_at`,
      [accountId ?? null],
    )
  ).rows;

class Texts extends SmsSender {
  sent: string[] = [];
  override async send(_phone: string, text: string): Promise<void> {
    this.sent.push(text);
  }
}

describe("FE-13 the routes", () => {
  it("GET gives the public key to a private customer, and only to one", async () => {
    const who = await person();
    const res = await call("GET", who.cookie);
    expect([res.statusCode, res.json()]).toEqual([200, { public_key: vapid.publicKey }]);
    expect((await call("GET", undefined)).statusCode).toBe(401);
    const merchant = await person("merchant");
    for (const method of ["GET", "POST", "DELETE"] as const)
      expect(
        (await call(method, merchant.cookie, method === "GET" ? undefined : browser().body))
          .statusCode,
      ).toBe(403);
  });

  it("refuses an address outside the push services, and stores nothing", async () => {
    const who = await person();
    for (const host of ["evil.example", "127.0.0.1", "fcm.googleapis.com:8443"]) {
      const res = await call("POST", who.cookie, browser(host).body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.fields).toEqual([{ name: "endpoint", reason: "unknownPushService" }]);
    }
    expect(await subscriptions(who.id)).toEqual([]);
  });

  it("checks the body of a DELETE as of a POST: none, a wrong type, an extra key", async () => {
    const who = await person();
    const b = await subscribe(who);
    for (const body of [
      undefined,
      {},
      { endpoint: 5 },
      { endpoint: b.endpoint, account_id: who.id },
      { endpoint: "http://fcm.googleapis.com/x" },
    ])
      expect((await call("DELETE", who.cookie, body)).statusCode).toBe(400);
    expect(await subscriptions(who.id)).toHaveLength(1);
  });

  it("is stored once per endpoint; another account's DELETE removes nothing; the owner's does", async () => {
    const who = await person();
    const b = await subscribe(who);
    await subscribe(who, b);
    expect(await subscriptions(who.id)).toHaveLength(1);
    const other = await person();
    expect((await call("DELETE", other.cookie, { endpoint: b.endpoint })).statusCode).toBe(204);
    expect(await subscriptions(who.id)).toHaveLength(1);
    expect((await call("DELETE", who.cookie, { endpoint: b.endpoint })).statusCode).toBe(204);
    expect((await call("DELETE", who.cookie, { endpoint: b.endpoint })).statusCode).toBe(204);
    expect(await subscriptions(who.id)).toEqual([]);
  });

  it(`keeps the ${PROVISIONAL.pushMaxSubscriptions} latest browsers, also when they come at once`, async () => {
    const who = await person();
    const first = await subscribe(who);
    const rest = Array.from({ length: PROVISIONAL.pushMaxSubscriptions + 2 }, () => browser());
    for (const b of rest.slice(0, 5)) {
      env.clock.now += 1000;
      await subscribe(who, b);
    }
    env.clock.now += 1000;
    await Promise.all(rest.slice(5).map((b) => subscribe(who, b)));
    const kept = (await subscriptions(who.id)).map((r) => r.endpoint);
    expect(kept).toHaveLength(PROVISIONAL.pushMaxSubscriptions);
    expect(kept).not.toContain(first.endpoint);
  });
});

describe("FE-13 T02 the three moments", () => {
  it("departure, arrival and delivery each reach the browser once, encrypted and signed; the recipient's rows are queued as before", async () => {
    const x = await order({ n: 1 });
    const example = JSON.parse(
      readFileSync(
        new URL("../../../../packages/contract/push-message.example.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, string>;
    const sms = new Texts();
    const bodies: any[] = [];
    for (const [moment, act] of [
      ["departure", () => accept(x)],
      ["arrived", () => arrive(x)],
      ["delivered", () => deliver(x, 0)],
    ] as const) {
      env.clock.now += 60_000;
      await act();
      expect((await queued()).filter((r) => r.processed_at === null).map((r) => r.topic)).toEqual([
        `push.${moment}`,
      ]);
      calls = [];
      expect(await run()).toBe(1);
      expect(calls.map((c) => c.path)).toEqual([x.phone.path]);
      const [c] = calls;
      expect(c!.openTransactions).toBe(0);
      expect(c!.headers["content-encoding"]).toBe("aes128gcm");
      expect(c!.headers.urgency).toBe("high");
      expect(Number(c!.headers.ttl)).toBeGreaterThan(0);
      expect(Number(c!.headers.ttl)).toBeLessThanOrEqual(PROVISIONAL.pushLifeSeconds[moment]);
      const signed = /^vapid t=([^,]+), k=(.+)$/.exec(c!.headers.authorization!)!;
      expect(signed[2]).toBe(vapid.publicKey);
      const point = vapidKeys.getPublicKey();
      const key = await importJWK(
        {
          kty: "EC",
          crv: "P-256",
          x: point.subarray(1, 33).toString("base64url"),
          y: point.subarray(33).toString("base64url"),
        },
        "ES256",
      );
      const { payload } = await jwtVerify(signed[1]!, key, {
        audience: "https://fcm.googleapis.com",
      });
      expect(payload.sub).toBe(SUBJECT);
      bodies.push(decrypt(x.phone, c!.body));
    }
    expect(bodies[0]).toEqual({
      ...example,
      body: example.body!.replace("FG-7K2M-4821", x.tracking),
      tag: `${x.tracking}:departure`,
      url: `/fr/compte/commandes/${x.tracking}`,
    });
    expect(bodies.map((b) => b.tag)).toEqual(
      ["departure", "arrived", "delivered"].map((m) => `${x.tracking}:${m}`),
    );
    for (const b of bodies) expect(Object.keys(b)).toEqual(Object.keys(example));
    expect((await queued()).map((r) => r.payload)).toEqual([{}, {}, {}]);
    // the recipient's SMS are queued exactly as without a subscription
    expect((await queued("sms.%")).map((r) => r.topic).sort()).toEqual([
      "sms.delivered",
      "sms.departure",
    ]);
    await runRecipientSms(workerDb, sms, ORIGIN);
    // Helmi, 28 Dec 2026: these two moments never leave by SMS
    expect(sms.sent).toEqual([]);
  });

  it("R904 an Arabic account reads Arabic; a partial delivery says so; two moments of one pass arrive in their order", async () => {
    const x = await order({ n: 2, locale: "ar" });
    await env.q("update core.parcels set status = 'lost' where id = $1", [x.m.parcels[1]]);
    await accept(x);
    env.clock.now += 1000;
    await arrive(x);
    env.clock.now += 1000;
    await deliver(x, 0);
    await run();
    const got = calls.map((c) => decrypt(x.phone, c.body));
    expect(got.map((b) => b.tag.split(":")[1])).toEqual(["departure", "arrived", "delivered"]);
    expect(got.map((b) => b.dir)).toEqual(["rtl", "rtl", "rtl"]);
    const ar = JSON.parse(
      brandText(
        readFileSync(
          new URL("../../../../packages/i18n/src/messages/ar.json", import.meta.url),
          "utf8",
        ),
      ),
    ).apiPush;
    expect(got[2].title).toBe(ar.partiallyDelivered.title);
  });

  it("no subscription queues nothing; a company's order queues nothing", async () => {
    const x = await order({ subscribed: false });
    await accept(x);
    expect(await queued()).toEqual([]);
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 1, merchant: true });
    const creator = (await env.one("select created_by from core.orders where id = $1", [m.order]))
      .created_by as string;
    await subscribe(await env.session(creator));
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    expect(await queued()).toEqual([]);
  });

  it("the arrival of a PICKUP mission sends nothing", async () => {
    const x = await order();
    await env.q("update core.parcels set status = 'to_collect' where order_id = $1", [x.m.order]);
    await env.q("update core.orders set status = 'confirmed' where id = $1", [x.m.order]);
    await env.q("update core.missions set kind = 'pickup' where id = $1", [x.m.mission]);
    await accept(x);
    env.clock.now += 1000;
    await arrive(x);
    expect(await queued()).toEqual([]);
  });

  it("an arrival that reaches the server hours late (offline) is closed unsent; a fresh delivery of the same order still goes", async () => {
    const x = await order();
    await accept(x);
    await run();
    calls = [];
    const happened = env.iso(60_000);
    env.clock.now += 3 * 3_600_000;
    await arrive(x, happened);
    expect(await run()).toBe(1);
    expect(calls).toEqual([]);
    expect((await queued("push.arrived"))[0]!.payload).toEqual({});
    await deliver(x, 0);
    await run();
    expect(calls).toHaveLength(1);
  });

  it("a row older than its life is closed unsent", async () => {
    const x = await order();
    await accept(x);
    env.clock.now += PROVISIONAL.pushLifeSeconds.departure * 1000;
    expect(await run()).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe("FE-13 who stops receiving", () => {
  it("after DELETE nothing is sent, also a row already queued, and nothing new is queued", async () => {
    const x = await order();
    await accept(x);
    await call("DELETE", x.owner.cookie, { endpoint: x.phone.endpoint });
    expect(await run()).toBe(1);
    expect(calls).toEqual([]);
    await arrive(x);
    expect((await queued()).filter((r) => r.processed_at === null)).toEqual([]);
  });

  it("an endpoint taken over by a second account gets that account's orders only", async () => {
    const x = await order();
    await accept(x);
    const second = await person();
    await subscribe(second, x.phone);
    expect(await subscriptions(x.owner.id)).toEqual([]);
    expect(await subscriptions(second.id)).toHaveLength(1);
    await run();
    expect(calls).toEqual([]);
  });

  it("a password reset (sessions_valid_from moves) ends the notifications until the browser subscribes again", async () => {
    const x = await order();
    await env.q("update core.accounts set sessions_valid_from = $2 where id = $1", [
      x.owner.id,
      new Date(env.clock.now + 1000),
    ]);
    env.clock.now += 2000;
    await accept(x);
    await run();
    expect(calls).toEqual([]);
    await subscribe(await env.session(x.owner.id), x.phone);
    await arrive(x);
    await run();
    expect(calls).toHaveLength(1);
  });

  it("R105 closing the account by its own route deletes its subscriptions", async () => {
    const who = await person();
    await subscribe(who);
    const res = await env.app.inject({
      method: "DELETE",
      url: "/v1/me",
      headers: { origin: ORIGIN, cookie: `session=${who.cookie}` },
      payload: await closingProof(who.id),
    });
    expect(res.statusCode).toBe(204);
    expect(await subscriptions(who.id)).toEqual([]);
  });

  it("R105 an account closed by any other writer loses them too, and a queued row is not sent", async () => {
    const x = await order();
    await accept(x);
    await env.q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, password_hash = null,
              google_sub = null, phone_verified_at = null where id = $1`,
      [x.owner.id],
    );
    expect(await subscriptions(x.owner.id)).toEqual([]);
    await run();
    expect(calls).toEqual([]);
  });

  it("a suspended customer (BO-10) still has an active account: the notifications of its orders go on", async () => {
    const x = await order();
    await env.q(
      "update core.accounts set suspended_at = now(), suspension_reason = 'test' where id = $1",
      [x.owner.id],
    );
    await accept(x);
    await run();
    expect(calls).toHaveLength(1);
  });
});

describe("FE-13 the push service's answers", () => {
  it("410 deletes the subscription and no other", async () => {
    const x = await order();
    const other = await subscribe(x.owner);
    answers[x.phone.path] = 410;
    await accept(x);
    expect(await run()).toBe(2);
    expect((await subscriptions(x.owner.id)).map((r) => r.endpoint)).toEqual([other.endpoint]);
    expect(warnings).toEqual([]);
  });

  it("500 is tried three times, then the row is closed and emptied; the log holds no endpoint", async () => {
    const x = await order();
    answers[x.phone.path] = 500;
    await accept(x);
    expect([await run(), await run(), await run(), await run()]).toEqual([0, 0, 1, 0]);
    expect(calls).toHaveLength(3);
    expect((await queued())[0]).toMatchObject({ attempts: 3, payload: {} });
    expect(await subscriptions(x.owner.id)).toHaveLength(1);
    expect(warnings).toHaveLength(3);
    expect(JSON.parse(warnings[0]!)).toEqual({
      event: "worker_push_failed",
      count: 1,
      statuses: [500],
    });
  });

  it("a later moment waits behind a failed one of the same browser, without losing a try", async () => {
    const x = await order();
    await accept(x);
    env.clock.now += 1000;
    await arrive(x);
    answers[x.phone.path] = 500;
    await run();
    expect(calls).toHaveLength(1);
    expect((await queued()).map((r) => [r.topic, r.attempts, r.processed_at])).toEqual([
      ["push.departure", 1, null],
      ["push.arrived", 0, null],
    ]);
    answers = {};
    calls = [];
    await run();
    expect(calls.map((c) => decrypt(x.phone, c.body).tag.split(":")[1])).toEqual([
      "departure",
      "arrived",
    ]);
  });

  it("two passes at once send each message once", async () => {
    const x = await order();
    await accept(x);
    await Promise.all([run(), run()]);
    expect(calls).toHaveLength(1);
  });
});

describe("APP-04 the Android app's devices (0160)", () => {
  const DEVICES = "/v1/me/push-devices";
  const fid = () => `fid-${randomUUID()}`;
  const device = (
    method: "GET" | "POST" | "DELETE",
    cookie: string | undefined,
    payload?: object,
  ) =>
    env.app.inject({
      method,
      url: DEVICES,
      remoteAddress: "10.77.0.1",
      ...(payload === undefined ? {} : { payload }),
      headers: { origin: ORIGIN, ...(cookie ? { cookie: `session=${cookie}` } : {}) },
    });
  const register = async (who: { cookie: string }, token = fid()) => {
    expect((await device("POST", who.cookie, { token })).statusCode).toBe(204);
    return token;
  };
  const rows = async (accountId: string) =>
    (
      await env.q(
        `select kind, endpoint, p256dh, auth from core.push_subscriptions where account_id = $1 order by refreshed_at, endpoint`,
        [accountId],
      )
    ).rows;

  const sentToApp: { fid: string; data: Record<string, string> }[] = [];
  let fcmAnswer = 200;
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const app = new FcmSender(
    { projectId: "gofast-test", clientEmail: "push@example.test", privateKey: key },
    (url, init) => {
      if (url.includes("oauth2"))
        return Promise.resolve(Response.json({ access_token: "at", expires_in: 3600 }));
      sentToApp.push(JSON.parse(String(init.body)).message);
      const gone = { error: { details: [{ errorCode: "UNREGISTERED" }] } };
      return Promise.resolve(Response.json(fcmAnswer === 404 ? gone : {}, { status: fcmAnswer }));
    },
  );
  const runBoth = (senders: PushSenders = { web: sender, app }) =>
    runPushOutbox(
      workerDb,
      senders,
      () => new Date(env.clock.now),
      (line) => warnings.push(line),
    );
  beforeEach(() => {
    sentToApp.length = 0;
    fcmAnswer = 200;
  });

  it("is for a private customer: available, stored without keys, forgotten by its owner only", async () => {
    const who = await person();
    const res = await device("GET", who.cookie);
    expect([res.statusCode, res.json()]).toEqual([200, { available: true }]);
    expect((await device("GET", undefined)).statusCode).toBe(401);
    const merchant = await person("merchant");
    expect((await device("GET", merchant.cookie)).statusCode).toBe(403);
    expect((await device("POST", merchant.cookie, { token: fid() })).statusCode).toBe(403);

    const token = await register(who);
    await register(who, token);
    expect(await rows(who.id)).toEqual([
      { kind: "app", endpoint: token, p256dh: null, auth: null },
    ]);
    const other = await person();
    expect((await device("DELETE", other.cookie, { token })).statusCode).toBe(204);
    expect(await rows(who.id)).toHaveLength(1);
    expect((await device("DELETE", who.cookie, { token })).statusCode).toBe(204);
    expect(await rows(who.id)).toEqual([]);
  });

  it("takes the longest token and refuses what is not one, so a browser's address is never one", async () => {
    const who = await person();
    await register(who, randomBytes(1536).toString("base64url"));
    for (const token of ["x".repeat(19), "x".repeat(2049), browser().endpoint, "a b".repeat(10)])
      expect((await device("POST", who.cookie, { token })).statusCode).toBe(400);
    expect(await rows(who.id)).toHaveLength(1);
  });

  it("shares the cap with the browsers, and moves to the account that registers it", async () => {
    const who = await person();
    const old = await subscribe(who);
    for (let i = 0; i < PROVISIONAL.pushMaxSubscriptions; i++) {
      env.clock.now += 1000;
      await register(who);
    }
    const kept = await rows(who.id);
    expect(kept).toHaveLength(PROVISIONAL.pushMaxSubscriptions);
    expect(kept.map((r) => r.endpoint)).not.toContain(old.endpoint);
    const second = await person();
    const moved = await register(second, kept[0]!.endpoint as string);
    expect((await rows(second.id)).map((r) => r.endpoint)).toEqual([moved]);
    expect((await rows(who.id)).map((r) => r.endpoint)).not.toContain(moved);
  });

  it("the table refuses a browser without its keys and an app with one", async () => {
    const who = await person();
    for (const [kind, p256dh, auth] of [
      ["browser", null, null],
      ["browser", "p", null],
      ["app", "p", null],
      ["app", null, "a"],
      ["other", null, null],
    ])
      await expect(
        env.q(
          `insert into core.push_subscriptions (account_id, kind, endpoint, p256dh, auth, refreshed_at) values ($1, $2, $3, $4, $5, now())`,
          [who.id, kind, fid(), p256dh, auth],
        ),
      ).rejects.toMatchObject({ code: "23514" });
  });

  it("T02 the three moments reach the app as data, the browser as before, each by its sender", async () => {
    const x = await order();
    const token = await register(x.owner);
    await accept(x);
    env.clock.now += 1000;
    await arrive(x);
    env.clock.now += 1000;
    await deliver(x, 0);
    expect(await runBoth()).toBe(6);
    expect(calls.map((c) => c.path)).toEqual([x.phone.path, x.phone.path, x.phone.path]);
    expect(sentToApp.map((m) => m.fid)).toEqual([token, token, token]);
    expect(sentToApp.map((m) => m.data)).toEqual(calls.map((c) => decrypt(x.phone, c.body)));
  });

  it("a kind with no sender closes its row unsent; UNREGISTERED drops the device only", async () => {
    const x = await order();
    await register(x.owner);
    await accept(x);
    expect(await runBoth({ app })).toBe(2);
    expect(calls).toEqual([]);
    expect(sentToApp).toHaveLength(1);
    await arrive(x);
    expect(await runBoth({ web: sender })).toBe(2);
    expect([calls.length, sentToApp.length]).toEqual([1, 1]);
    fcmAnswer = 404;
    await deliver(x, 0);
    await runBoth();
    expect((await rows(x.owner.id)).map((r) => r.kind)).toEqual(["browser"]);
    expect(warnings).toEqual([]);
  });

  it("a password reset and a closed account end the app's notifications", async () => {
    const x = await order({ subscribed: false });
    await register(x.owner);
    env.clock.now += 1000;
    await env.q("update core.accounts set sessions_valid_from = $2 where id = $1", [
      x.owner.id,
      new Date(env.clock.now),
    ]);
    env.clock.now += 1000;
    await accept(x);
    expect(await runBoth()).toBe(1);
    expect(sentToApp).toEqual([]);
    const closing = await person();
    await register(closing);
    const res = await env.app.inject({
      method: "DELETE",
      url: "/v1/me",
      headers: { origin: ORIGIN, cookie: `session=${closing.cookie}` },
      payload: await closingProof(closing.id),
    });
    expect(res.statusCode).toBe(204);
    expect(await rows(closing.id)).toEqual([]);
  });
});
