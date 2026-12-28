import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as tcpServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createApp } from "../app.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { RedisSessions, SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { campaignsOptions } from "../campaigns/wiring.ts";
import { contactOptions } from "../contact/wiring.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { startLiveGateway, type LiveGateway } from "../live/gateway.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// T59: Redis stops and comes back while PostgreSQL stays up. What needs a session, a code or a limit is refused 503 with Retry-After,
// nothing passes without it, and nothing is written behind a refusal.

const run = promisify(execFile);
const ORIGIN = "https://gofast.example";
const PASSWORD = "correct horse battery";
const PHONE = "+21620550001";

let testDb: TestDb;
let db: Db;
let container: StartedTestContainer;
let redis: Redis;
let redisSub: Redis;
let app: NestFastifyApplication;
let server: Server;
let gateway: LiveGateway;
let port: number;
let cookie: string;

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const orders = async () => Number((await q("select count(*) as n from core.orders")).rows[0].n);

/** A host port that stays the same across a stop and a start of the container. */
async function freePort(): Promise<number> {
  const s = tcpServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port: found } = s.address() as AddressInfo;
  await new Promise((resolve) => s.close(resolve));
  return found;
}
const stopRedis = () => run("docker", ["stop", container.getId()]);
/** Started again with its data (it saves when it is stopped), and both clients back. */
async function startRedisAgain() {
  await run("docker", ["start", container.getId()]);
  await bothBack();
}
async function bothBack() {
  const end = Date.now() + 60_000;
  for (;;) {
    try {
      await redis.ping();
      if (redisSub.status === "ready") return;
    } catch {
      // not back yet
    }
    if (Date.now() > end) throw new Error("Redis did not come back");
    await new Promise((r) => setTimeout(r, 200));
  }
}

type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  opts: { body?: unknown; cookie?: string; key?: string } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: "10.59.0.1",
    payload: opts.body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(opts.cookie ? { cookie: `session=${opts.cookie}` } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
    },
  }) as unknown as Promise<Res>;

const unavailable = (res: Res) => ({
  status: res.statusCode,
  code: res.statusCode === 503 ? res.json().error.code : undefined,
  retryAfter: res.headers["retry-after"],
});
const REFUSED = { status: 503, code: "PROVIDER_UNAVAILABLE", retryAfter: "5" };

/** A multipart form with one text field: enough for the per-IP gate, which counts before the body is read. */
const contactForm = (): Promise<Res> =>
  app.inject({
    method: "POST",
    url: "/v1/contact-requests",
    remoteAddress: "10.59.0.1",
    payload: '--x\r\ncontent-disposition: form-data; name="type"\r\n\r\nclaim\r\n--x--\r\n',
    headers: {
      origin: ORIGIN,
      "content-type": "multipart/form-data; boundary=x",
      "idempotency-key": randomUUID(),
    },
  }) as unknown as Promise<Res>;

/** The upgrade of /v1/live with the session cookie: the status and Retry-After it is refused with, or 101. */
const upgrade = (session: string) =>
  new Promise<{ status: number; code?: string; retryAfter?: string }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/live`, {
      headers: { origin: ORIGIN, cookie: `session=${session}` },
    });
    ws.on("open", () => (ws.close(), resolve({ status: 101 })));
    ws.on("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () =>
        resolve({
          status: res.statusCode!,
          code: JSON.parse(body).error.code,
          retryAfter: res.headers["retry-after"],
        }),
      );
    });
    ws.on("error", reject);
  });

const signIn = () =>
  call("POST", "/v1/sessions", { body: { identifier: PHONE, password: PASSWORD } });

let orderBody: Record<string, unknown>;

beforeAll(async () => {
  testDb = await startTestDb();
  const hostPort = await freePort();
  container = await new GenericContainer("redis:7")
    .withExposedPorts({ container: 6379, host: hostPort })
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .start();
  const url = `redis://${container.getHost()}:${hostPort}`;
  redis = createRedis(url);
  redisSub = createRedis(url, "live");
  redis.on("error", () => undefined);
  redisSub.on("error", () => undefined);
  db = new Db(testDb.url("fastgo_app"), 4);
  await q(
    `insert into core.zones (name, name_ar, name_en, governorate, area, active) values
       ('Alpha', 'ألفا', 'Alpha town', 'Tunis', ST_Multi(ST_GeomFromText('POLYGON((10 36, 10.1 36, 10.1 36.1, 10 36.1, 10 36))', 4326))::geography, true)`,
  );
  const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: "https://app.gofast.example", guest: auth.csrf }),
    contactOptions({ ...deps, altchaHmacKey: "a".repeat(40), files: new MemoryFileStore() }),
    campaignsOptions({ ...deps, emailDailyLimit: 100 }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(db),
    },
  );
  server = createServer();
  gateway = startLiveGateway({
    server,
    sessions: new RedisSessions(new SessionStore(redis), db, "session"),
    redisSub,
    allowedOrigins: [ORIGIN],
    cookieName: "session",
    staffAccess: "any",
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;

  // A customer with a verified phone, made as sign-up makes them, then signed in.
  const hash = await new Passwords().hash(PASSWORD);
  await q(
    `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at, password_hash)
     values ('customer', 'individual', 'Client Test', $1, now(), $2)`,
    [PHONE, hash],
  );
  const signedIn = await signIn();
  expect(signedIn.statusCode, JSON.stringify(signedIn.json())).toBe(201);
  cookie = String([signedIn.headers["set-cookie"]].flat()).match(/session=([^;]+)/)![1]!;

  const address = (text: string, x: number) => ({ text, pin: { x, y: 36.05 } });
  const departure = address("12 Rue du Test", 10.02);
  const arrival = address("34 Avenue du Test", 10.08);
  const quote = await call("POST", "/v1/quotes", {
    body: {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 1000 }],
      departure,
      arrival,
    },
  });
  expect(quote.statusCode, JSON.stringify(quote.json())).toBe(201);
  // Relative to now: a pickup window a day ahead.
  const start = Date.now() + 24 * 3_600_000;
  orderBody = {
    quote_id: quote.json().id,
    accepted_total_millimes: quote.json().total_millimes,
    sender: {
      name: "Client Test",
      phone: PHONE,
      address: departure,
      slot: {
        start_at: new Date(start).toISOString(),
        end_at: new Date(start + 2 * 3_600_000).toISOString(),
      },
    },
    recipient: { name: "Destinataire Test", phone: "+21620999001", address: arrival, save: false },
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
  };
}, 300_000);

afterAll(async () => {
  await gateway?.close();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await app?.close();
  await db?.close();
  redis?.disconnect();
  redisSub?.disconnect();
  await container?.stop();
  await testDb?.stop();
});

describe("T59: Redis hangs, its connections open", () => {
  beforeAll(async () => {
    await run("docker", ["pause", container.getId()]);
  });
  afterAll(async () => {
    await run("docker", ["unpause", container.getId()]);
    await bothBack();
  }, 60_000);

  it("a signed-in read, a sign-in and the live channel are 503 with Retry-After: no call waits forever", async () => {
    const [read, opened, live] = await Promise.all([
      call("GET", "/v1/me", { cookie }),
      signIn(),
      upgrade(cookie),
    ]);
    expect([unavailable(read), unavailable(opened), live]).toEqual([REFUSED, REFUSED, REFUSED]);
    expect(unavailable(await call("GET", "/v1/me", { cookie }))).toEqual(REFUSED);
  }, 30_000);
});

describe("T59: Redis stopped, then started again", () => {
  const key = randomUUID();

  describe("while Redis is down", () => {
    beforeAll(async () => {
      await stopRedis();
    });
    afterAll(async () => {
      await startRedisAgain();
    });

    it("a signed-in read and write are 503 with Retry-After, and no order is written", async () => {
      expect(unavailable(await call("GET", "/v1/me", { cookie }))).toEqual(REFUSED);
      const before = await orders();
      expect(
        unavailable(await call("POST", "/v1/orders", { cookie, key, body: orderBody })),
      ).toEqual(REFUSED);
      expect(await orders()).toBe(before);
      expect(unavailable(await call("DELETE", "/v1/sessions", { cookie }))).toEqual(REFUSED);
    });

    it("no sign-in, no code, no limited public route, no captcha", async () => {
      expect(unavailable(await signIn())).toEqual(REFUSED);
      expect(
        unavailable(
          await call("POST", "/v1/phone-checks", { body: { phone: PHONE, purpose: "reset" } }),
        ),
      ).toEqual(REFUSED);
      expect(
        unavailable(
          await call("POST", "/v1/password-resets", {
            body: { phone: PHONE, phone_check_id: randomUUID(), new_password: PASSWORD },
          }),
        ),
      ).toEqual(REFUSED);
      expect(unavailable(await call("GET", "/v1/tracking/FG-7K4M-2QXP"))).toEqual(REFUSED);
      expect(unavailable(await call("GET", "/v1/captcha-challenges"))).toEqual(REFUSED);
      expect(unavailable(await contactForm())).toEqual(REFUSED);
      expect(
        unavailable(await call("POST", "/v1/offer-opt-outs", { body: { token: "A".repeat(22) } })),
      ).toEqual(REFUSED);
    });

    it("the live channel refuses the upgrade with the same 503", async () => {
      expect(await upgrade(cookie)).toEqual(REFUSED);
    });

    it("what needs no Redis still answers, and no session is still 401", async () => {
      expect((await call("GET", "/v1/health")).statusCode).toBe(200);
      expect((await call("GET", "/v1/services")).statusCode).toBe(200);
      expect((await call("GET", "/v1/me")).statusCode).toBe(401);
      // RFC 8058: nobody can retry this withdrawal, so it does not wait for its limit.
      expect((await call("POST", `/v1/offer-opt-outs/${"A".repeat(22)}`)).statusCode).toBe(204);
    });
  });

  describe("after it is back", () => {
    it("the same session works and the same Idempotency-Key places exactly one order", async () => {
      expect((await call("GET", "/v1/me", { cookie })).statusCode).toBe(200);
      const before = await orders();
      const first = await call("POST", "/v1/orders", { cookie, key, body: orderBody });
      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      const again = await call("POST", "/v1/orders", { cookie, key, body: orderBody });
      expect([again.statusCode, again.json().id]).toEqual([201, first.json().id]);
      expect(await orders()).toBe(before + 1);
    });

    it("a count that Redis cannot make refuses the call (a key of the wrong type)", async () => {
      // The sign-in's counters turned into lists: INCR fails inside the MULTI, which must not read as a count of 0.
      const keys = await redis.keys("rl:*");
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) {
        await redis.del(k);
        await redis.rpush(k, "x");
      }
      expect((await signIn()).statusCode).toBe(500);
      await redis.del(...keys);
    });
  });
});
