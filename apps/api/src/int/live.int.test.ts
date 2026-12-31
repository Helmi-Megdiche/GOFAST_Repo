import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { RedisSessions, SessionStore } from "../auth/sessions.ts";
import { Db } from "../db/index.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { startLiveGateway, type LiveGateway } from "../live/gateway.ts";
import { runLiveOutbox } from "../live/outbox-live.ts";
import { stampLivePresence } from "../live/presence.ts";
import { enqueueLive } from "../live/publish.ts";
import { individual, seedOrder } from "./cash-seed.ts";
import { seedMerchants, stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// LIVE1: the /v1/live gateway (handshake, rights, end of session, reconnect) with a real Postgres and Redis.

const ORIGIN = "https://gofast.example";
const COOKIE = "session";
const SECRET = "s".repeat(40);
const PIN = "4821";
const NAME = "order.status";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let redisSub: Redis;
let db: Db;
let migrator: pg.Client;
let server: Server;
let gateway: LiveGateway;
let port = 0;
let store: SessionStore;
const passwords = new Passwords();

const listen = async (
  heartbeatMs: number,
  sub?: Redis,
  onPresent?: Parameters<typeof startLiveGateway>[0]["onPresent"],
  maxSocketsPerUser?: number,
  staffAccess: Parameters<typeof startLiveGateway>[0]["staffAccess"] = "any",
  allowedOrigins = [ORIGIN],
) => {
  server = createServer();
  redisSub = sub ?? createRedis(redisUrl, "live");
  gateway = startLiveGateway({
    server,
    sessions: new RedisSessions(store, db, COOKIE),
    redisSub,
    allowedOrigins,
    cookieName: COOKIE,
    heartbeatMs,
    onPresent,
    maxSocketsPerUser,
    staffAccess,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
};
const stop = async () => {
  await gateway.close();
  await new Promise<void>((r) => {
    server.close(() => r());
    server.closeAllConnections();
  });
  redisSub.disconnect();
};
let redisUrl = "";

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redisUrl = r.url;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 4);
  migrator = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
  await migrator.connect();
  await stagingEnrol(testDb.superClient);
  store = new SessionStore(redis);
}, 240_000);

afterAll(async () => {
  await migrator?.end().catch(() => undefined);
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const validFromOf = async (id: string) =>
  (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
async function account(role: string) {
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ($1, $2, 'Compte Test') returning id`,
      [kind, role],
    )
  ).rows[0].id as string;
  let company: string | null = null;
  if (role === "merchant") {
    company = (
      await q(`insert into core.companies (legal_name) values ('Boutique Test') returning id`)
    ).rows[0].id as string;
    await q(
      `insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')`,
      [company, id],
    );
  }
  const fixed = role !== "individual" && role !== "merchant";
  const session = await store.create(id, fixed, await validFromOf(id));
  return { id, company, session };
}
let seq = 0;
async function driver() {
  seq += 1;
  const done = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    { name: "Mohamed Ben Ali", phone: `+2165${String(3000000 + seq)}`, label: "Samsung A14" },
    PIN,
  );
  const device = (
    await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
      done.driverId,
    ])
  ).rows[0].id as string;
  const bearer = await store.create(done.driverId, true, await validFromOf(done.driverId), {
    deviceId: device,
    bearer: true,
  });
  const cookie = await store.create(done.driverId, true, await validFromOf(done.driverId), {
    deviceId: device,
    bearer: false,
  });
  return { id: done.driverId, device, bearer, cookie };
}

type Frame = Record<string, unknown>;
type Client = {
  ws: WebSocket;
  frames: Frame[];
  closed: Promise<number>;
  next: (type: string, ms?: number) => Promise<Frame>;
  silence: (ms: number) => Promise<void>;
};
type Opts = {
  cookie?: string;
  origin?: string | null;
  protocols?: string[];
  path?: string;
  autoPong?: boolean;
  door?: string;
  host?: string;
};
function open(o: Opts = {}): Promise<Client> {
  const headers: Record<string, string> = {};
  if (o.cookie) headers.cookie = `${COOKIE}=${o.cookie}`;
  if (o.origin !== null && o.origin !== undefined) headers.origin = o.origin;
  if (o.door) {
    headers["x-gofast-door"] = o.door;
    // SEC5: Caddy passes on the Host of the site that was asked.
    headers.host = o.host ?? new URL(ORIGIN).host;
  }
  const ws = new WebSocket(`ws://127.0.0.1:${port}${o.path ?? "/v1/live"}`, o.protocols, {
    headers,
    autoPong: o.autoPong ?? true,
  });
  const frames: Frame[] = [];
  const waiters: (() => void)[] = [];
  ws.on("message", (raw) => {
    frames.push(JSON.parse(String(raw)) as Frame);
    for (const w of waiters.splice(0)) w();
  });
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
  const next = async (type: string, ms = 3000) => {
    const end = Date.now() + ms;
    for (;;) {
      const i = frames.findIndex((f) => f.type === type);
      if (i >= 0) return frames.splice(i, 1)[0]!;
      const left = end - Date.now();
      if (left <= 0) throw new Error(`no ${type} frame; got ${JSON.stringify(frames)}`);
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, left);
      });
    }
  };
  const silence = async (ms: number) => {
    await new Promise((r) => setTimeout(r, ms));
    const events = frames.filter((f) => f.type === "event");
    if (events.length) throw new Error(`unexpected events ${JSON.stringify(events)}`);
  };
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve({ ws, frames, closed, next, silence }));
    ws.once("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () =>
        reject(
          Object.assign(new Error("refused"), {
            status: res.statusCode,
            body,
            retryAfter: res.headers["retry-after"],
          }),
        ),
      );
    });
    ws.once("error", () => undefined);
  });
}
const refused = async (o: Opts) => {
  try {
    (await open(o)).ws.close();
  } catch (e) {
    const x = e as { status?: number; body: string };
    return { status: x.status, error: x.body ? (JSON.parse(x.body).error as Frame) : undefined };
  }
  throw new Error("was accepted");
};

/** Writes one event in a transaction of the app login, then runs the worker pass. */
async function emit(audience: { roles?: never[] | string[]; accounts?: string[] }, name = NAME) {
  await db.withNoActor((tx) =>
    enqueueLive(tx, { name, data: { order_id: "o1" }, audience: audience as never }),
  );
  await runLiveOutbox(workerDb, redis);
}
let workerDb: Db;

describe("LIVE1 handshake", () => {
  beforeAll(async () => {
    workerDb = new Db(testDb.url("fastgo_worker"), 2);
    await listen(5000);
  });
  afterAll(async () => {
    await stop();
    await workerDb.close();
  });

  it("LIVE1 no session: 401 AUTH_REQUIRED with the error body", async () => {
    const r = await refused({ origin: ORIGIN });
    expect(r.status).toBe(401);
    expect(r.error).toMatchObject({ code: "AUTH_REQUIRED" });
    expect(typeof r.error?.trace_id).toBe("string");
  });

  it("LIVE1 a bad cookie: 401", async () => {
    expect((await refused({ cookie: "nope", origin: ORIGIN })).status).toBe(401);
  });

  it("LIVE1 a cookie without Origin or with a foreign one: 403 ACCESS_DENIED", async () => {
    const a = await account("individual");
    for (const origin of [null, "https://evil.example"]) {
      const r = await refused({ cookie: a.session, origin });
      expect([r.status, r.error?.code]).toEqual([403, "ACCESS_DENIED"]);
    }
  });

  it("LIVE1 a cookie with an allowed Origin: ready first", async () => {
    const a = await account("individual");
    const c = await open({ cookie: a.session, origin: ORIGIN });
    expect(await c.next("ready")).toMatchObject({ type: "ready", heartbeat_seconds: 5 });
    c.ws.close();
  });

  it("LIVE1 a driver bearer through the subprotocol: ready, and only fastgo.live.v1 is answered", async () => {
    const d = await driver();
    const c = await open({ protocols: ["fastgo.live.v1", `fastgo.bearer.${d.bearer}`] });
    expect(c.ws.protocol).toBe("fastgo.live.v1");
    expect((await c.next("ready")).type).toBe("ready");
    c.ws.close();
  });

  it("LIVE1 a bearer session sent as a cookie, and a cookie session sent as a bearer: 401", async () => {
    const d = await driver();
    expect((await refused({ cookie: d.bearer, origin: ORIGIN })).status).toBe(401);
    expect(
      (await refused({ protocols: ["fastgo.live.v1", `fastgo.bearer.${d.cookie}`] })).status,
    ).toBe(401);
  });

  it("APP-05 the client app's customer bearer opens the channel from the WebView's origin; not as a cookie, nor a cookie session as a bearer", async () => {
    const who = await account("individual");
    const token = await store.create(who.id, false, await validFromOf(who.id), { bearer: true });
    const protocols = ["fastgo.live.v1", `fastgo.bearer.${token}`];
    // https://localhost is not an allowed origin: the bearer does not depend on the list
    const c = await open({ protocols, origin: "https://localhost" });
    expect((await c.next("ready")).type).toBe("ready");
    c.ws.close();
    expect((await refused({ cookie: token, origin: ORIGIN })).status).toBe(401);
    expect(
      (await refused({ protocols: ["fastgo.live.v1", `fastgo.bearer.${who.session}`] })).status,
    ).toBe(401);
  });

  it("APP-05 a merchant's bearer is refused: the client app is a private customer's", async () => {
    const m = await account("merchant");
    const token = await store.create(m.id, false, await validFromOf(m.id), { bearer: true });
    expect(
      (await refused({ protocols: ["fastgo.live.v1", `fastgo.bearer.${token}`] })).status,
    ).toBe(401);
  });

  it("LIVE1 a bearer with a cookie beside it: the bearer is read, the cookie is not", async () => {
    const d = await driver();
    const c = await open({
      cookie: "garbage",
      protocols: ["fastgo.live.v1", `fastgo.bearer.${d.bearer}`],
    });
    expect((await c.next("ready")).type).toBe("ready");
    c.ws.close();
  });

  it("LIVE1 any other path: 404", async () => {
    const a = await account("individual");
    expect((await refused({ cookie: a.session, origin: ORIGIN, path: "/v1/other" })).status).toBe(
      404,
    );
  });

  it("LIVE1 a client frame over 1 KiB closes with 1009; a small one is ignored", async () => {
    const a = await account("individual");
    const c = await open({ cookie: a.session, origin: ORIGIN });
    await c.next("ready");
    c.ws.send("hello");
    await new Promise((r) => setTimeout(r, 100));
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    c.ws.send("x".repeat(2000));
    expect(await c.closed).toBe(1009);
  });
});

describe("T60 LIVE1 STAFF_ACCESS=backoffice", () => {
  it("T60 refuses staff but by the VPN and the tunnel; a driver and a customer pass by the public door", async () => {
    await listen(5000, undefined, undefined, undefined, "backoffice");
    try {
      const agent = await account("agent");
      const cookie = { cookie: agent.session, origin: ORIGIN };
      for (const door of [undefined, "public", "lan"])
        expect([door, await refused({ ...cookie, door })]).toEqual([
          door,
          expect.objectContaining({ status: 403 }),
        ]);
      for (const door of ["vpn", "tunnel"]) {
        const c = await open({ ...cookie, door });
        await c.next("ready");
        c.ws.close();
      }
      const d = await driver();
      const c = await account("individual");
      for (const o of [
        { cookie: d.cookie, origin: ORIGIN },
        { cookie: c.session, origin: ORIGIN },
      ]) {
        const client = await open({ ...o, door: "public" });
        await client.next("ready");
        client.ws.close();
      }
    } finally {
      await stop();
    }
  });
});

describe("SEC5 LIVE1 T60 the live channel takes the origin of its door", () => {
  const DRIVER = "https://driver.gofast.example";
  const BACKOFFICE = "https://bo.gofast.example:18444";
  const hostOf = (origin: string) => origin.slice("https://".length);
  beforeAll(() =>
    listen(5000, undefined, undefined, undefined, "backoffice", [ORIGIN, DRIVER, BACKOFFICE]),
  );
  afterAll(stop);
  const opens = async (o: Opts) => {
    const c = await open(o);
    await c.next("ready");
    c.ws.close();
  };

  it("SEC5 a session opens it from its own origin, and from no other of ours", async () => {
    const customer = await account("individual");
    const agent = await account("agent");
    const d = await driver();
    for (const [cookie, door, own] of [
      [customer.session, "public", ORIGIN],
      [d.cookie, "public", DRIVER],
      [agent.session, "vpn", BACKOFFICE],
    ] as const)
      for (const origin of [ORIGIN, DRIVER, BACKOFFICE]) {
        const o = { cookie, door, host: hostOf(own), origin };
        if (origin === own) await opens(o);
        else expect([own, origin, (await refused(o)).status]).toEqual([own, origin, 403]);
      }
  });

  it("SEC5 a customer or a driver does not open it by the back office's door", async () => {
    const d = await driver();
    for (const cookie of [(await account("individual")).session, d.cookie])
      for (const door of ["vpn", "tunnel"]) {
        const o = { cookie, door, host: hostOf(BACKOFFICE), origin: BACKOFFICE };
        expect((await refused(o)).status).toBe(403);
      }
  });

  it("SEC5 the Android app opens it with its token, from its WebView's origin", async () => {
    const d = await driver();
    const protocols = ["fastgo.live.v1", `fastgo.bearer.${d.bearer}`];
    await opens({ protocols, door: "public", host: hostOf(DRIVER), origin: "https://localhost" });
  });
});

describe("LIVE1 rights", () => {
  beforeAll(async () => {
    workerDb = new Db(testDb.url("fastgo_worker"), 2);
    await listen(5000);
  });
  afterAll(async () => {
    await stop();
    await workerDb.close();
  });

  it("LIVE1 roles audience: operations gets it, a customer does not; the audience is never in the frame", async () => {
    const ops = await account("operations");
    const cust = await account("individual");
    const a = await open({ cookie: ops.session, origin: ORIGIN });
    const b = await open({ cookie: cust.session, origin: ORIGIN });
    await a.next("ready");
    await b.next("ready");
    await emit({ roles: ["operations"] });
    const ev = await a.next("event");
    expect(ev).toMatchObject({ type: "event", name: NAME, data: { order_id: "o1" } });
    expect(Object.keys(ev).sort()).toEqual(["at", "data", "id", "name", "type"]);
    await b.silence(300);
    a.ws.close();
    b.ws.close();
  });

  it("LIVE1 accounts audience: customer A gets it, B does not; a merchant company id covers its members", async () => {
    const a = await account("individual");
    const b = await account("individual");
    const m = await account("merchant");
    const ca = await open({ cookie: a.session, origin: ORIGIN });
    const cb = await open({ cookie: b.session, origin: ORIGIN });
    const cm = await open({ cookie: m.session, origin: ORIGIN });
    await Promise.all([ca.next("ready"), cb.next("ready"), cm.next("ready")]);
    await emit({ accounts: [a.id, m.company!] });
    await ca.next("event");
    await cm.next("event");
    await cb.silence(300);
    for (const c of [ca, cb, cm]) c.ws.close();
  });

  it("LIVE1 a rolled-back transaction publishes nothing; a committed one is processed with payload {}", async () => {
    const ops = await account("operations");
    const c = await open({ cookie: ops.session, origin: ORIGIN });
    await c.next("ready");
    await db
      .withNoActor(async (tx) => {
        await enqueueLive(tx, { name: NAME, data: { x: 1 }, audience: { roles: ["operations"] } });
        throw new Error("rollback");
      })
      .catch(() => undefined);
    await runLiveOutbox(workerDb, redis);
    await c.silence(300);
    await emit({ roles: ["operations"] });
    const ev = await c.next("event");
    const row = (await q("select processed_at, payload from core.outbox where id = $1", [ev.id]))
      .rows[0];
    expect(row.processed_at).not.toBeNull();
    expect(row.payload).toEqual({});
    c.ws.close();
  });

  it("LIVE1 enqueueLive refuses a name outside the contract pattern", async () => {
    await expect(
      db.withNoActor((tx) => enqueueLive(tx, { name: "Bad Name", data: {}, audience: {} })),
    ).rejects.toThrow();
  });

  it("LIVE1 a failed publish leaves the rows pending (at least once)", async () => {
    await db.withNoActor((tx) =>
      enqueueLive(tx, { name: "retry.me", data: {}, audience: { roles: ["admin"] } }),
    );
    const broken = { publish: () => Promise.reject(new Error("down")) } as unknown as Redis;
    await expect(runLiveOutbox(workerDb, broken)).rejects.toThrow();
    const pending = await q(
      "select count(*)::int as n from core.outbox where topic = 'live' and processed_at is null",
    );
    expect(pending.rows[0].n).toBeGreaterThan(0);
    await runLiveOutbox(workerDb, redis);
    const after = await q(
      "select count(*)::int as n from core.outbox where topic = 'live' and processed_at is null",
    );
    expect(after.rows[0].n).toBe(0);
  });
});

describe("LIVE1 end of session", () => {
  beforeAll(async () => {
    workerDb = new Db(testDb.url("fastgo_worker"), 2);
  });
  afterAll(async () => {
    await workerDb.close();
  });

  it("LIVE1 sign-out closes the socket with 4401 at once, well before a heartbeat", async () => {
    await listen(5000);
    try {
      const a = await account("individual");
      const c = await open({ cookie: a.session, origin: ORIGIN });
      await c.next("ready");
      const t = Date.now();
      await store.destroy(a.session);
      expect(await c.closed).toBe(4401);
      expect(Date.now() - t).toBeLessThan(2000);
      // a destroyed session cannot reconnect
      expect((await refused({ cookie: a.session, origin: ORIGIN })).status).toBe(401);
    } finally {
      await stop();
    }
  });

  it("APP-05 a client app sign-out closes its socket with 4401", async () => {
    await listen(5000);
    try {
      const a = await account("individual");
      const token = await store.create(a.id, false, await validFromOf(a.id), { bearer: true });
      const c = await open({ protocols: ["fastgo.live.v1", `fastgo.bearer.${token}`] });
      await c.next("ready");
      await store.destroy(token);
      expect(await c.closed).toBe(4401);
    } finally {
      await stop();
    }
  });

  it("LIVE1 destroyAll (password reset) closes every socket of the account", async () => {
    await listen(5000);
    try {
      const a = await account("individual");
      const second = await store.create(a.id, false, await validFromOf(a.id));
      const c1 = await open({ cookie: a.session, origin: ORIGIN });
      const c2 = await open({ cookie: second, origin: ORIGIN });
      expect(await store.destroyAll(a.id)).toBe(2);
      expect([await c1.closed, await c2.closed]).toEqual([4401, 4401]);
    } finally {
      await stop();
    }
  });

  it("LIVE1 an account closed in the database closes with 4401 at the next beat; a heartbeat frame comes before", async () => {
    await listen(200);
    try {
      const a = await account("individual");
      const b = await account("individual");
      const c = await open({ cookie: a.session, origin: ORIGIN });
      const other = await open({ cookie: b.session, origin: ORIGIN });
      await c.next("ready");
      expect((await c.next("heartbeat")).type).toBe("heartbeat");
      await q(
        "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null where id = $1",
        [a.id],
      );
      expect(await c.closed).toBe(4401);
      expect(other.ws.readyState).toBe(WebSocket.OPEN);
      other.ws.close();
    } finally {
      await stop();
    }
  });

  it("LIVE1 a role changed in the meantime applies from the next beat", async () => {
    await listen(200);
    try {
      const a = await account("operations");
      const c = await open({ cookie: a.session, origin: ORIGIN });
      await c.next("ready");
      await q("update core.accounts set role = 'accountant' where id = $1", [a.id]);
      await c.next("heartbeat");
      await c.next("heartbeat");
      await db.withNoActor((tx) =>
        enqueueLive(tx, { name: NAME, data: {}, audience: { roles: ["operations"] } }),
      );
      await runLiveOutbox(workerDb, redis);
      await c.silence(300);
      // positive control: events still flow, now for the new role
      await db.withNoActor((tx) =>
        enqueueLive(tx, { name: NAME, data: {}, audience: { roles: ["accountant"] } }),
      );
      await runLiveOutbox(workerDb, redis);
      expect((await c.next("event")).name).toBe(NAME);
      c.ws.close();
    } finally {
      await stop();
    }
  });

  it("LIVE1 a driver's phone removed closes the bearer socket with 4401 at the next beat", async () => {
    await listen(200);
    try {
      const d = await driver();
      const c = await open({ protocols: ["fastgo.live.v1", `fastgo.bearer.${d.bearer}`] });
      await c.next("ready");
      await c.next("heartbeat");
      await q("update core.driver_devices set removed_at = now() where id = $1", [d.device]);
      expect(await c.closed).toBe(4401);
    } finally {
      await stop();
    }
  });

  it("LIVE1 a socket that stops answering pings is terminated", async () => {
    await listen(200);
    try {
      const a = await account("individual");
      const c = await open({ cookie: a.session, origin: ORIGIN, autoPong: false });
      await c.next("ready");
      expect(await c.closed).toBe(1006);
    } finally {
      await stop();
    }
  });

  it("LIVE1 a client that answers pings stays connected over several beats", async () => {
    await listen(150);
    try {
      const a = await account("individual");
      const c = await open({ cookie: a.session, origin: ORIGIN });
      await c.next("ready");
      await c.next("heartbeat");
      await c.next("heartbeat");
      await c.next("heartbeat");
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
      c.ws.close();
    } finally {
      await stop();
    }
  });
});

describe("LIVE1 reconnect", () => {
  beforeAll(async () => {
    workerDb = new Db(testDb.url("fastgo_worker"), 2);
    await listen(5000);
  });
  afterAll(async () => {
    await stop();
    await workerDb.close();
  });

  it("LIVE1 after a close the same session reconnects, gets ready and the next events", async () => {
    const ops = await account("operations");
    const c1 = await open({ cookie: ops.session, origin: ORIGIN });
    await c1.next("ready");
    c1.ws.close();
    await c1.closed;
    const c2 = await open({ cookie: ops.session, origin: ORIGIN });
    await c2.next("ready");
    await emit({ roles: ["operations"] });
    await c2.next("event");
    c2.ws.close();
  });

  it("LIVE1 when the event bus reconnects, sockets get resync and events flow again", async () => {
    const ops = await account("operations");
    const c = await open({ cookie: ops.session, origin: ORIGIN });
    await c.next("ready");
    redisSub.disconnect(true);
    expect((await c.next("resync", 8000)).type).toBe("resync");
    // resubscribed by ioredis: give it a moment, then events flow
    await new Promise((r) => setTimeout(r, 300));
    await emit({ roles: ["operations"] });
    await c.next("event");
    c.ws.close();
  });

  it("LIVE1 closing the gateway closes the sockets with 1001", async () => {
    const ops = await account("operations");
    const c = await open({ cookie: ops.session, origin: ORIGIN });
    await c.next("ready");
    await gateway.close();
    expect(await c.closed).toBe(1001);
  });
});

describe("LIVE1 gateway start and stop", () => {
  beforeAll(() => {
    workerDb = new Db(testDb.url("fastgo_worker"), 2);
  });
  afterAll(async () => {
    await workerDb.close();
  });

  it("LIVE1 a subscribe refused at start is tried again: events still reach the sockets", async () => {
    const sub = createRedis(redisUrl, "live");
    const real = sub.subscribe.bind(sub);
    let refusals = 0;
    // the first call is refused, as when Redis is still booting
    (sub as unknown as { subscribe: (...a: string[]) => Promise<unknown> }).subscribe = (
      ...channels: string[]
    ) => {
      if (refusals === 0) {
        refusals += 1;
        return Promise.reject(new Error("not ready"));
      }
      return real(...channels);
    };
    await listen(5000, sub);
    try {
      const ops = await account("operations");
      const c = await open({ cookie: ops.session, origin: ORIGIN });
      await c.next("ready");
      expect(refusals).toBe(1);
      // the retry comes after 500 ms: the socket is told to re-read, with no event needed
      expect((await c.next("resync")).type).toBe("resync");
      await emit({ roles: ["operations"] });
      expect((await c.next("event")).name).toBe(NAME);
      c.ws.close();
    } finally {
      await stop();
    }
  });

  it("LIVE1 one person holds at most maxSocketsPerUser open sockets, then 429 with retry-after", async () => {
    await listen(5000, undefined, undefined, 2);
    try {
      const ops = await account("operations");
      const other = await account("operations");
      const o = { cookie: ops.session, origin: ORIGIN };
      const a = await open(o);
      const b = await open(o);
      await expect(open(o)).rejects.toMatchObject({
        status: 429,
        retryAfter: "5",
        body: expect.stringContaining("TOO_MANY_ATTEMPTS"),
      });
      const c = await open({ cookie: other.session, origin: ORIGIN });
      await c.next("ready");
      a.ws.close();
      await a.closed;
      // the server drops the socket a moment after the client sees it closed
      await new Promise((r) => setTimeout(r, 200));
      const d = await open(o);
      await d.next("ready");
      for (const x of [b, c, d]) x.ws.close();
    } finally {
      await stop();
    }
  });

  it("LIVE1 closing the gateway cuts a client that never answers the close, within the grace", async () => {
    await listen(5000);
    try {
      const ops = await account("operations");
      const c = await open({ cookie: ops.session, origin: ORIGIN });
      await c.next("ready");
      // the client stops reading: it never sees the close frame, so it never answers it
      (c.ws as unknown as { _socket: { pause(): void } })._socket.pause();
      const t0 = Date.now();
      await gateway.close();
      // without the cut, ws waits 30 s for the closing handshake
      expect(Date.now() - t0).toBeLessThan(3500);
    } finally {
      await stop();
    }
  });
});

// seedMerchants writes fixed phones: one call for the file.
let seeded: ReturnType<typeof seedMerchants> | undefined;
const merchantsOnce = () => (seeded ??= seedMerchants(testDb));

describe("LIVE2 the back-office events (BO-05, BO-06, R303, R701), written by the database triggers of 0064", () => {
  beforeAll(async () => {
    workerDb = new Db(testDb.url("fastgo_worker"), 2);
    await listen(5000);
  });
  afterAll(async () => {
    await stop();
    await workerDb.close();
  });

  it("LIVE2 an order state change reaches the staff who read orders, not a customer; ids and states only", async () => {
    const o = await seedOrder(testDb, await merchantsOnce(), await individual(testDb));
    const sc = await account("customer_service");
    const cust = await account("individual");
    const a = await open({ cookie: sc.session, origin: ORIGIN });
    const b = await open({ cookie: cust.session, origin: ORIGIN });
    await Promise.all([a.next("ready"), b.next("ready")]);
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status) values ($1, 'order', $1, 'received', 'confirmed')`,
      [o.id],
    );
    await runLiveOutbox(workerDb, redis);
    const ev = await a.next("event");
    expect(ev).toMatchObject({
      name: "order.status",
      data: {
        order_id: o.id,
        tracking_number: o.tracking,
        status: "confirmed",
        from_status: "received",
      },
    });
    expect(Object.keys(ev.data as object).sort()).toEqual([
      "from_status",
      "order_id",
      "status",
      "tracking_number",
    ]);
    await b.silence(300);
    a.ws.close();
    b.ws.close();
  });

  it("LIVE2 T45 an alert reaches its recipient role only (logistics), not admin nor agent, without its details", async () => {
    const d = await driver();
    const log = await account("logistics");
    const adm = await account("admin");
    const agt = await account("agent");
    const cs = [log, adm, agt].map((x) => open({ cookie: x.session, origin: ORIGIN }));
    const [cl, ca, cg] = await Promise.all(cs);
    await Promise.all([cl!.next("ready"), ca!.next("ready"), cg!.next("ready")]);
    await q(
      `insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
       values ('ceilingWarn', 'R701', 'logistics', $1, 'cash_session', gen_random_uuid()::text, '{"held_millimes": 400000}', $2, '2026-12-18T19:00:00Z')`,
      [d.id, `live2:${d.id}`],
    );
    await runLiveOutbox(workerDb, redis);
    const ev = await cl!.next("event");
    expect(ev).toMatchObject({
      name: "alert.created",
      data: {
        kind: "ceilingWarn",
        rule: "R701",
        recipient_role: "logistics",
        driver_id: d.id,
        order_id: null,
        tracking_number: null,
        created_at: "2026-12-18T19:00:00.000000Z",
      },
    });
    expect(JSON.stringify(ev)).not.toContain("400000");
    await ca!.silence(300);
    await cg!.silence(0);
    for (const c of [cl, ca, cg]) c!.ws.close();
  });
});

describe("BO-12 DR21 claims live: who receives `claim.changed` (0188)", () => {
  beforeAll(async () => {
    workerDb = new Db(testDb.url("fastgo_worker"), 2);
    await listen(5000, undefined, undefined, 40);
  });
  afterAll(async () => {
    await stop();
    await workerDb.close();
  });

  const HANDLERS = ["operations", "agent", "customer_service", "admin"];
  const READERS = [...HANDLERS, "management", "logistics", "accountant"];
  const OTHERS = ["cashier", "hr", "individual", "merchant"];
  /** One open socket per role, plus a driver's, another customer's and the claim's own customer's. */
  async function everyone() {
    const me = await account("individual");
    const sessions: [string, string][] = [["owner", me.session]];
    for (const role of [...READERS, ...OTHERS])
      sessions.push([role, (await account(role)).session]);
    sessions.push(["driver", (await driver()).cookie]);
    const sockets = new Map<string, Client>();
    for (const [name, cookie] of sessions) {
      const c = await open({ cookie, origin: ORIGIN });
      await c.next("ready");
      sockets.set(name, c);
    }
    return { me, sockets };
  }
  /** Publishes what is pending, then: `heard` receive one `claim.changed` of `ref`, everyone else nothing. */
  async function heardBy(sockets: Map<string, Client>, ref: string, heard: string[]) {
    await runLiveOutbox(workerDb, redis);
    for (const role of heard) {
      const ev = await sockets.get(role)!.next("event");
      expect([role, ev.name, ev.data]).toEqual([role, "claim.changed", { ticket_ref: ref }]);
    }
    await new Promise((r) => setTimeout(r, 300));
    for (const [name, c] of sockets)
      expect([name, c.frames.filter((f) => f.type === "event")]).toEqual([name, []]);
  }

  it("BO-12 DR21: a customer's claim reaches the seven reading roles, no customer, merchant, driver, cashier or HR", async () => {
    const { me, sockets } = await everyone();
    const o = await seedOrder(testDb, await merchantsOnce(), await individual(testDb));
    const ref = (
      await q(
        "insert into core.tickets (order_id, opened_by, category) values ($1, $2, 'damage') returning ref",
        [o.id, me.id],
      )
    ).rows[0].ref as string;
    await heardBy(sockets, ref, READERS);
    for (const c of sockets.values()) c.ws.close();
  });

  it("BO-12 DR21: a contact request reaches the roles that handle claims only", async () => {
    const { sockets } = await everyone();
    const ref = (await q("insert into core.tickets (category) values ('contact') returning ref"))
      .rows[0].ref as string;
    await heardBy(sockets, ref, HANDLERS);
    for (const c of sockets.values()) c.ws.close();
  });
});

void sql;

describe("APP-05 presence and the client app", () => {
  it("APP-05 R305: the client app's socket stamps no phone", async () => {
    const writes: unknown[] = [];
    const spy = {
      withNoActor: async (run: unknown) => void writes.push(run),
    } as unknown as Db;
    const who = await account("individual");
    const token = await store.create(who.id, false, await validFromOf(who.id), { bearer: true });
    await listen(100, undefined, stampLivePresence(spy));
    try {
      const c = await open({ protocols: ["fastgo.live.v1", `fastgo.bearer.${token}`] });
      await c.next("heartbeat");
      expect(writes).toEqual([]);
      c.ws.close();
    } finally {
      await stop();
    }
  });
});

describe("LIVE3 R305 presence on the live channel (callOnly)", () => {
  beforeAll(async () => {
    await listen(400, undefined, stampLivePresence(db));
  });
  afterAll(async () => {
    await stop();
  });
  const liveSeen = async (device: string) =>
    (await q("select live_seen_at from core.driver_devices where id = $1", [device])).rows[0]
      .live_seen_at as Date | null;
  const until = async (check: () => Promise<boolean>) => {
    const end = Date.now() + 3000;
    while (!(await check())) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it("LIVE3 R305: a driver's open socket stamps live_seen_at at once and again at a heartbeat (at most every 20 s)", async () => {
    const d = await driver();
    expect(await liveSeen(d.device)).toBeNull();
    const c = await open({ protocols: ["fastgo.live.v1", `fastgo.bearer.${d.bearer}`] });
    await c.next("ready");
    await until(async () => (await liveSeen(d.device)) !== null);
    // a stamp older than 20 s is renewed by the next heartbeat
    await q(
      "update core.driver_devices set enrolled_at = now() - interval '1 hour', live_seen_at = now() - interval '1 hour' where id = $1",
      [d.device],
    );
    const old = (await liveSeen(d.device))!.getTime();
    await c.next("heartbeat");
    await until(async () => (await liveSeen(d.device))!.getTime() > old);
    c.ws.close();
  });

  it("LIVE3 R305: a removed phone is not stamped; a customer's socket writes nothing", async () => {
    const d = await driver();
    const a = await account("individual");
    const c = await open({ cookie: a.session, origin: ORIGIN });
    await c.next("ready");
    await c.next("heartbeat");
    c.ws.close();
    // the stamp is bound to the phone and its driver: another driver's id or a removed phone change nothing
    await db.withNoActor((tx) =>
      tx.execute(sql`select core.touch_driver_live(${d.device}::uuid, ${a.id}::uuid, now())`),
    );
    expect(await liveSeen(d.device)).toBeNull();
    await q("update core.driver_devices set removed_at = now() where id = $1", [d.device]);
    await db.withNoActor((tx) =>
      tx.execute(sql`select core.touch_driver_live(${d.device}::uuid, ${d.id}::uuid, now())`),
    );
    expect(await liveSeen(d.device)).toBeNull();
  });
});
