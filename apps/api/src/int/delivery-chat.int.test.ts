/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createRedis, type Redis } from "../auth/redis.ts";
import { RedisSessions, SessionStore } from "../auth/sessions.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { startLiveGateway, type LiveGateway } from "../live/gateway.ts";
import { runLiveOutbox } from "../live/outbox-live.ts";
import { purgeChatMessages } from "../orders/chat-purge.ts";
import { closingPassword } from "./harness.ts";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// ESP-07 XC4 (0157): the chat between the customer who ordered and the driver, during a delivery. Fake names, fake phones.

const DAY = 86_400_000;
const GOOD = "4821";
const COOKIE = "session";
let env: Env;
let workerDb: Db;
beforeAll(async () => {
  env = await startDelivery({
    files: new MemoryFileStore(),
    vapidPublicKey: "test-key",
    sharedIdempotency: true,
  });
  workerDb = new Db(env.testDb.url("fastgo_worker"), 2);
}, 240_000);
afterAll(async () => {
  await workerDb?.close();
  await env?.stop();
});

type S = { id: string; cookie: string };
type D = { id: string; bearer: string; device: string };

let ips = 0;
const call = async (
  method: "GET" | "PUT" | "DELETE" | "POST",
  url: string,
  o: { s?: S | null; bearer?: string; body?: unknown; key?: string } = {},
) => {
  ips += 1; // one address per call: the public limits are not what is tested here
  const r = await env.app.inject({
    method,
    url,
    remoteAddress: `10.157.${Math.floor(ips / 250)}.${ips % 250}`,
    payload: o.body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(method === "POST" ? { "idempotency-key": o.key ?? randomUUID() } : {}),
      ...(o.s ? { cookie: `${COOKIE}=${o.s.cookie}` } : {}),
      ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}),
    },
  });
  return {
    status: r.statusCode,
    cache: r.headers["cache-control"],
    retryAfter: r.headers["retry-after"],
    text: r.body,
    body: (r.body ? r.json() : null) as any,
  };
};
type Res = Awaited<ReturnType<typeof call>>;
const read = (s: S | null, order: string) => call("GET", `/v1/orders/${order}/chat`, { s });
const write = (s: S | null, order: string, text: string, key?: string) =>
  call("POST", `/v1/orders/${order}/chat/messages`, { s, body: { text }, key });
const mark = (s: S | null, order: string, up_to: string) =>
  call("PUT", `/v1/orders/${order}/chat/read`, { s, body: { up_to } });
const dRead = (d: D, mission: string) =>
  call("GET", `/v1/missions/${mission}/chat`, { bearer: d.bearer });
const dWrite = (d: D, mission: string, text: string, key?: string) =>
  call("POST", `/v1/missions/${mission}/chat/messages`, { bearer: d.bearer, body: { text }, key });
const dMark = (d: D, mission: string, up_to: string) =>
  call("PUT", `/v1/missions/${mission}/chat/read`, { bearer: d.bearer, body: { up_to } });

/** Publishes every pending live row (a pass takes 100). */
const drain = async (redis: Redis) => {
  while ((await runLiveOutbox(workerDb, redis)) > 0);
};
const conflict = (reason: string) => [409, [{ name: "chat", reason }]];
const refused = (r: Res) => [r.status, r.body?.error?.fields];
const rows = async (order: string) =>
  (await env.q("select * from core.delivery_messages where order_id = $1 order by seq", [order]))
    .rows;
const sent = (r: Res) => {
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
};

/** A picked-up order with a proposed delivery mission and its sender's session. */
async function setup(o: { merchant?: boolean } = {}) {
  const d: D = await env.driver();
  const m = await env.delivery(d.id, { n: 1, merchant: o.merchant });
  const row = await env.one("select created_by, owner_company_id from core.orders where id = $1", [
    m.order,
  ]);
  await env.q("update core.accounts set full_name = 'Sami Nomfamille' where id = $1", [
    row.created_by,
  ]);
  const company = row.owner_company_id as string | null;
  // a merchant order is read by the members of its company (the seeded creator is not one)
  const owner = company
    ? await customer("merchant", company)
    : await env.session(row.created_by as string);
  return { d, ...m, owner, company };
}
/** The same, with the mission accepted: the chat is open. */
async function open(o: { merchant?: boolean } = {}) {
  const x = await setup(o);
  expect((await env.accept(x.d, x.mission)).statusCode).toBe(200);
  return x;
}
async function customer(role: "individual" | "merchant", company?: string) {
  const id = await account(env.testDb, role);
  if (role === "merchant") {
    const c =
      company ??
      ((await env.one("insert into core.companies (legal_name) values ('Autre Test') returning id"))
        .id as string);
    await env.q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
      [c, id],
    );
    // QA7: a member who signs in; else a colleague who closes is the last one, held by the company's running order
    await env.q("update core.accounts set password_hash = 'x' where id = $1", [id]);
  }
  return env.session(id);
}
const closedBoth = async (x: Awaited<ReturnType<typeof open>>) => {
  expect((await read(x.owner, x.order)).body).toMatchObject({
    state: "closed",
    driver_first_name: null,
  });
  expect((await dRead(x.d, x.mission)).body).toEqual({ state: "closed", unread: 0, messages: [] });
  expect(refused(await write(x.owner, x.order, "Bonjour"))).toEqual(conflict("chatClosed"));
  expect(refused(await dWrite(x.d, x.mission, "Bonjour"))).toEqual(conflict("chatClosed"));
};

describe("ESP-07 XC4 the two ways", () => {
  it("ESP-07 XC4 a message from each side is read by the other, oldest first, never cached", async () => {
    const x = await open();
    const first = await write(x.owner, x.order, "  Je suis au 2e étage  ");
    const a = sent(first);
    expect(first.body).toEqual({ id: a, sent_at: env.iso() });
    env.clock.now += 1000;
    const b = sent(await dWrite(x.d, x.mission, "J'arrive"));
    const mine = await read(x.owner, x.order);
    expect([mine.status, mine.cache]).toEqual([200, "no-store"]);
    const one = { id: a, from: "customer", text: "Je suis au 2e étage", sent_at: env.iso(-1000) };
    const two = { id: b, from: "driver", text: "J'arrive", sent_at: env.iso() };
    expect(mine.body).toEqual({
      state: "open",
      driver_first_name: "Karim",
      unread: 1,
      messages: [
        { ...one, earlier: false },
        { ...two, earlier: false },
      ],
    });
    const theirs = await dRead(x.d, x.mission);
    expect([theirs.status, theirs.cache]).toEqual([200, "no-store"]);
    expect(theirs.body).toEqual({ state: "open", unread: 1, messages: [one, two] });
    // the driver's web session reads it too
    const web = await env.session(x.d.id, true, { deviceId: x.d.device, bearer: false });
    expect((await call("GET", `/v1/missions/${x.mission}/chat`, { s: web })).body).toEqual(
      theirs.body,
    );
    // nobody is named beyond the driver's first name, on either side
    for (const raw of [mine.text, theirs.text]) {
      for (const secret of ["Ben", "Salah", "Nomfamille", "Sami", "+216", x.d.id, x.owner.id])
        expect(raw).not.toContain(secret);
    }
    expect(theirs.text).not.toContain("Karim");
  });

  it("ESP-07 XC4 read marks: unread falls up to the message shown; an unknown or foreign id changes nothing", async () => {
    const x = await open();
    const other = await open();
    const foreign = sent(await dWrite(other.d, other.mission, "autre"));
    const d1 = sent(await dWrite(x.d, x.mission, "un"));
    const c1 = sent(await write(x.owner, x.order, "deux"));
    const d2 = sent(await dWrite(x.d, x.mission, "trois"));
    const unread = async () => [
      (await read(x.owner, x.order)).body.unread,
      (await dRead(x.d, x.mission)).body.unread,
    ];
    expect(await unread()).toEqual([2, 1]);
    for (const id of [randomUUID(), foreign]) {
      expect((await mark(x.owner, x.order, id)).status).toBe(204);
      expect((await dMark(x.d, x.mission, id)).status).toBe(204);
    }
    expect(await unread()).toEqual([2, 1]);
    expect((await mark(x.owner, x.order, d1)).status).toBe(204);
    expect(await unread()).toEqual([1, 1]);
    // up to the driver's own last message: the customer's message before it is read, the driver's are not touched
    expect((await dMark(x.d, x.mission, d2)).status).toBe(204);
    expect(await unread()).toEqual([1, 0]);
    expect((await mark(x.owner, x.order, c1)).status).toBe(204);
    expect(await unread()).toEqual([1, 0]);
    expect((await mark(x.owner, x.order, d2)).status).toBe(204);
    expect(await unread()).toEqual([0, 0]);
    expect((await read(other.owner, other.order)).body.unread).toBe(1);
  });
});

describe("ESP-07 XC4 open during the delivery only", () => {
  it("ESP-07 XC4 before the departure (proposed) nobody writes", async () => {
    const x = await setup();
    await closedBoth(x);
    expect(await rows(x.order)).toHaveLength(0);
  });

  it("ESP-07 XC4 open while arrived; closed after the hand-over; the customer keeps the messages, the driver none", async () => {
    const d: D = await env.driver();
    const m = await env.arrivedWithCodes(d, 1);
    await env.setCode(m.parcels[0]!, GOOD);
    const by = (await env.one("select created_by from core.orders where id = $1", [m.order]))
      .created_by as string;
    const x = { d, ...m, owner: await env.session(by), company: null };
    sent(await write(x.owner, x.order, "avant"));
    sent(await dWrite(x.d, x.mission, "avant aussi"));
    const proof = await env.proof(x.d, x.parcels[0]!, env.proofBody(GOOD));
    expect(proof.json().proof_status).toBe("verified");
    await closedBoth(x);
    expect((await read(x.owner, x.order)).body.messages.map((m: any) => m.text)).toEqual([
      "avant",
      "avant aussi",
    ]);
    // a driver's read mark after the end changes nothing
    const first = (await rows(x.order))[0]!.id as string;
    expect((await dMark(x.d, x.mission, first)).status).toBe(204);
    expect((await rows(x.order))[0]!.read_at).toBeNull();
    expect(await rows(x.order)).toHaveLength(2);
  });

  it("ESP-07 XC4 closed after the mission is taken back", async () => {
    const x = await open();
    sent(await write(x.owner, x.order, "avant"));
    // as SUI-06: the route takes back no mission after the departure; the end reason is what a take-back writes
    await env.q("update core.missions set end_reason = 'withdrawn' where id = $1", [x.mission]);
    await closedBoth(x);
    expect(await rows(x.order)).toHaveLength(1);
  });

  it("ESP-07 XC4 closed once the order has ended", async () => {
    const x = await open();
    await env.q("update core.orders set ended_at = $2 where id = $1", [x.order, env.iso()]);
    await closedBoth(x);
    expect(await rows(x.order)).toHaveLength(0);
  });

  it("ESP-07 XC4 a second driver sees nothing of the first; the customer sees them as earlier; the first driver reads and writes nothing", async () => {
    const x = await open();
    sent(await write(x.owner, x.order, "pour le premier"));
    sent(await dWrite(x.d, x.mission, "du premier"));
    expect((await env.event(x.d, x.mission, { type: "arrived" })).statusCode).toBe(200);
    const failed = await env.event(x.d, x.mission, {
      type: "deliveryFailed",
      parcels: [
        {
          parcel_id: x.parcels[0],
          reason_code: "recipientAbsent",
          photo_id: await env.photo(x.d.id, x.mission),
          offline_failed_attempts: 0,
        },
      ],
    });
    expect(failed.statusCode).toBe(200);
    // closed between the two: the last attempt's messages are not "earlier" yet
    expect((await read(x.owner, x.order)).body.messages.map((m: any) => m.earlier)).toEqual([
      false,
      false,
    ]);
    const retried = await env.staffPost(
      await env.staff("operations"),
      `/v1/parcels/${x.parcels[0]}/retry`,
      { from: "delivery_failed" },
    );
    expect(retried.statusCode).toBe(200);
    const next: D = await env.driver();
    await readyDriver(env.q, next.id, { seen: env.iso() });
    const assigned = await env.staffPost(await env.staff("logistics"), "/v1/dispatch/assignments", {
      order_id: x.order,
      driver_id: next.id,
    });
    // POST needs an Idempotency-Key
    const res =
      assigned.statusCode === 201
        ? assigned.json()
        : (
            await call("POST", "/v1/dispatch/assignments", {
              s: await env.staff("logistics"),
              body: { order_id: x.order, driver_id: next.id },
            })
          ).body;
    const mission = res.mission_id as string;
    expect((await env.accept(next, mission)).statusCode).toBe(200);
    expect((await dRead(next, mission)).body).toEqual({ state: "open", unread: 0, messages: [] });
    const mine = (await read(x.owner, x.order)).body;
    expect(mine.state).toBe("open");
    expect(mine.messages.map((m: any) => [m.text, m.earlier])).toEqual([
      ["pour le premier", true],
      ["du premier", true],
    ]);
    sent(await dWrite(next, mission, "du second"));
    expect((await read(x.owner, x.order)).body.messages.map((m: any) => m.earlier)).toEqual([
      true,
      true,
      false,
    ]);
    expect((await dRead(next, mission)).body.messages.map((m: any) => m.text)).toEqual([
      "du second",
    ]);
    expect((await dRead(x.d, x.mission)).body).toEqual({
      state: "closed",
      unread: 0,
      messages: [],
    });
    expect(refused(await dWrite(x.d, x.mission, "encore"))).toEqual(conflict("chatClosed"));
    // nor the new driver's mission by its id
    expect((await dRead(x.d, mission)).status).toBe(404);
    expect((await dWrite(x.d, mission, "encore")).status).toBe(404);
    expect(await rows(x.order)).toHaveLength(3);
  });
});

describe("ESP-07 XC4 who", () => {
  it("ESP-07 XC4 another customer, company or driver is 404; staff, the other role and no session are refused; nothing written", async () => {
    const x = await open();
    const m = await open({ merchant: true });
    const d1 = sent(await dWrite(x.d, x.mission, "bonjour"));
    for (const s of [await customer("individual"), await customer("merchant")]) {
      for (const order of [x.order, m.order]) {
        expect((await read(s, order)).status).toBe(404);
        expect((await write(s, order, "intrus")).status).toBe(404);
        expect((await mark(s, order, d1)).status).toBe(404);
      }
    }
    const stranger: D = await env.driver();
    for (const res of [
      await dRead(stranger, x.mission),
      await dWrite(stranger, x.mission, "intrus"),
      await dMark(stranger, x.mission, d1),
      await dRead(x.d, randomUUID()),
    ])
      expect(res.status).toBe(404);
    for (const role of [
      "agent",
      "operations",
      "logistics",
      "customer_service",
      "accountant",
      "cashier",
      "management",
      "admin",
      "hr",
    ]) {
      const s = await env.staff(role);
      for (const res of [
        await read(s, x.order),
        await write(s, x.order, "intrus"),
        await mark(s, x.order, d1),
        await call("GET", `/v1/missions/${x.mission}/chat`, { s }),
        await call("POST", `/v1/missions/${x.mission}/chat/messages`, {
          s,
          body: { text: "intrus" },
        }),
        await call("PUT", `/v1/missions/${x.mission}/chat/read`, { s, body: { up_to: d1 } }),
      ])
        expect(res.status, role).toBe(403);
    }
    const web = await env.session(x.d.id, true, { deviceId: x.d.device, bearer: false });
    expect((await read(web, x.order)).status).toBe(403);
    expect((await call("GET", `/v1/missions/${x.mission}/chat`, { s: x.owner })).status).toBe(403);
    expect((await read(null, x.order)).status).toBe(401);
    expect((await call("GET", `/v1/missions/${x.mission}/chat`)).status).toBe(401);
    expect(await rows(x.order)).toMatchObject([{ body: "bonjour", read_at: null }]);
    expect(await rows(m.order)).toHaveLength(0);
  });

  it("ESP-07 XC4 the driver's pickup mission has no chat (404)", async () => {
    const x = await open();
    await env.q("update core.missions set kind = 'pickup' where id = $1", [x.mission]);
    expect((await dRead(x.d, x.mission)).status).toBe(404);
    expect((await dWrite(x.d, x.mission, "a")).status).toBe(404);
    expect((await dMark(x.d, x.mission, randomUUID())).status).toBe(404);
    expect(await rows(x.order)).toHaveLength(0);
  });

  it("ESP-07 XC4 a colleague of the company reads, writes and marks", async () => {
    const x = await open({ merchant: true });
    const colleague = await customer("merchant", x.company!);
    const d1 = sent(await dWrite(x.d, x.mission, "bonjour"));
    sent(await write(colleague, x.order, "du collègue"));
    expect((await mark(colleague, x.order, d1)).status).toBe(204);
    const mine = (await read(x.owner, x.order)).body;
    expect(mine.unread).toBe(0);
    expect(mine.messages.map((m: any) => m.text)).toEqual(["bonjour", "du collègue"]);
    expect(JSON.stringify(mine)).not.toContain(colleague.id);
  });
});

describe("ESP-07 XC4 what is accepted", () => {
  it("ESP-07 XC4 trim, blank, NUL and 501 characters; 500 code points pass", async () => {
    const x = await open();
    for (const send of [
      (t: string) => write(x.owner, x.order, t),
      (t: string) => dWrite(x.d, x.mission, t),
    ]) {
      expect(refused(await send("  \n "))).toEqual([400, [{ name: "text", reason: "required" }]]);
      expect(refused(await send("a\u0000b"))).toEqual([400, [{ name: "text", reason: "invalid" }]]);
      expect((await send("")).status).toBe(400);
      expect((await send("x".repeat(501))).status).toBe(400);
      sent(await send("😀".repeat(500)));
    }
    expect(await rows(x.order)).toHaveLength(2);
  });

  it("ESP-07 XC4 the same key replays; another text on it is KEY_REUSED; no stored answer or live event holds the text", async () => {
    const x = await open();
    const used: string[] = [];
    for (const send of [
      (t: string, k: string) => write(x.owner, x.order, t, k),
      (t: string, k: string) => dWrite(x.d, x.mission, t, k),
    ]) {
      const key = randomUUID();
      used.push(key);
      const first = await send("ZZSECRET porte bleue", key);
      sent(first);
      const again = await send("ZZSECRET porte bleue", key);
      expect([again.status, again.body]).toEqual([201, first.body]);
      const other = await send("ZZSECRET autre", key);
      expect([other.status, other.body.error.code]).toEqual([409, "KEY_REUSED"]);
    }
    expect(await rows(x.order)).toHaveLength(2);
    const keys = (await env.q("select * from core.idempotency_keys")).rows;
    expect(keys.filter((k: any) => used.some((u) => String(k.scope).endsWith(u)))).toHaveLength(2);
    expect(JSON.stringify(keys)).not.toContain("ZZSECRET");
    const outbox = (await env.q("select topic, payload from core.outbox")).rows;
    expect(JSON.stringify(outbox)).toContain("order.message");
    expect(JSON.stringify(outbox)).not.toContain("ZZSECRET");
  });

  it("ESP-07 XC4 20 a minute and an account, then 429 with Retry-After; another account still writes", async () => {
    const x = await open({ merchant: true });
    for (let i = 0; i < 20; i++) sent(await write(x.owner, x.order, `m${i}`));
    const over = await write(x.owner, x.order, "de trop");
    expect([over.status, over.body.error.code]).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    expect(Number(over.retryAfter)).toBeGreaterThan(0);
    expect(Number(over.retryAfter)).toBeLessThanOrEqual(60);
    sent(await write(await customer("merchant", x.company!), x.order, "le collègue"));
    sent(await dWrite(x.d, x.mission, "le livreur"));
    expect(await rows(x.order)).toHaveLength(22);
  });

  it("ESP-07 XC4 100 messages a side and a delivery, then chatFull", async () => {
    const x = await open();
    for (const [sender, author] of [
      ["customer", x.owner.id],
      ["driver", x.d.id],
    ]) {
      await env.q(
        `insert into core.delivery_messages (order_id, mission_id, sender, author_id, body, sent_at)
         select $1, $2, $3, $4, 'm' || g, $5 from generate_series(1, 99) g`,
        [x.order, x.mission, sender, author, env.iso()],
      );
    }
    for (const send of [
      () => write(x.owner, x.order, "cent"),
      () => dWrite(x.d, x.mission, "cent"),
    ]) {
      sent(await send());
      expect(refused(await send())).toEqual(conflict("chatFull"));
    }
    expect(await rows(x.order)).toHaveLength(200);
  });
});

describe("ESP-07 XC4 how long it is kept", () => {
  it("ESP-07 XC4 30 days: the reads hide it and the worker deletes it; 29 days stays", async () => {
    const x = await open();
    const old = sent(await write(x.owner, x.order, "vieux"));
    const young = sent(await dWrite(x.d, x.mission, "récent"));
    const at = (id: string, ms: number) =>
      env.q("update core.delivery_messages set sent_at = $2 where id = $1", [id, env.iso(ms)]);
    await at(old, -30 * DAY);
    await at(young, -29 * DAY);
    expect((await read(x.owner, x.order)).body.messages.map((m: any) => m.id)).toEqual([young]);
    expect((await dRead(x.d, x.mission)).body.messages.map((m: any) => m.id)).toEqual([young]);
    expect(await rows(x.order)).toHaveLength(2);
    expect(await purgeChatMessages(workerDb, () => new Date(env.clock.now))).toBeGreaterThanOrEqual(
      1,
    );
    expect((await rows(x.order)).map((r: any) => r.id)).toEqual([young]);
  });

  it("ESP-07 XC4 R105: closing an account erases its messages only", async () => {
    const x = await open({ merchant: true });
    const colleague = await customer("merchant", x.company!);
    sent(await write(x.owner, x.order, "du compte"));
    sent(await write(colleague, x.order, "du collègue"));
    sent(await dWrite(x.d, x.mission, "du livreur"));
    const closed = await call("DELETE", "/v1/me", {
      s: colleague,
      body: await closingPassword({ query: env.q }, colleague.id),
    });
    expect(closed.status, closed.text).toBe(204);
    expect((await rows(x.order)).map((r: any) => r.body)).toEqual(["du compte", "du livreur"]);
  });

  it("ESP-07 XC4 R105: a message sent while the account is closing is not stored", async () => {
    const x = await open({ merchant: true });
    const colleague = await customer("merchant", x.company!);
    const c = new pg.Client({ connectionString: env.testDb.url("fastgo_app") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query(
        "select set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.role', 'merchant', true)",
        [colleague.id, x.company],
      );
      expect((await c.query("select core.close_account() as r")).rows[0].r).toBe("closed");
      const late = write(colleague, x.order, "trop tard");
      // The message is really waiting for the close before it commits.
      await expect
        .poll(
          async () =>
            (
              await env.one(
                "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%send_order_message%'",
              )
            ).n,
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
      await c.query("commit");
      expect((await late).status).toBe(404);
    } finally {
      await c.end();
    }
    expect(await rows(x.order)).toHaveLength(0);
  });

  it("ESP-07 XC4 a message sent while the mission is ending is not stored", async () => {
    const x = await open();
    const c = new pg.Client({ connectionString: env.testDb.url("postgres") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query("update core.missions set end_reason = 'withdrawn' where id = $1", [x.mission]);
      const late = write(x.owner, x.order, "trop tard");
      await expect
        .poll(
          async () =>
            (
              await env.one(
                "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%send_order_message%'",
              )
            ).n,
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
      await c.query("commit");
      expect(refused(await late)).toEqual(conflict("chatClosed"));
    } finally {
      await c.end();
    }
    expect(await rows(x.order)).toHaveLength(0);
  });
});

describe("ESP-07 XC4 nothing leaks", () => {
  it("ESP-07 XC4 the app login reads nothing of the table and runs none of the internal functions", async () => {
    const who = { user: randomUUID(), role: "admin" };
    for (const [q, args] of [
      ["select * from core.delivery_messages", []],
      ["select core.open_chat_mission($1)", [randomUUID()]],
      ["select core.purge_delivery_messages(now(), 1)", []],
    ] as const)
      expect(await codeOf(asApp(env.testDb, who, q, [...args]))).toBe("42501");
  });

  it("ESP-07 XC4 tracking, the recipient's link and the staff order detail hold nothing of the chat", async () => {
    const x = await open();
    sent(await write(x.owner, x.order, "ZZLEAK du client"));
    sent(await dWrite(x.d, x.mission, "ZZLEAK du livreur"));
    // a tracking number of the right shape for the public route (an order's number never changes otherwise)
    await env.q("set session_replication_role = replica");
    await env.q("update core.orders set tracking_number = 'FG-7K4M-2QXZ' where id = $1", [x.order]);
    await env.q("set session_replication_role = origin");
    // the order read refuses a row with no pickup window, which the seeded delivery has not
    await env.q(
      "update core.orders set pickup_slot_start = $2, pickup_slot_end = $3 where id = $1",
      [x.order, env.iso(-DAY), env.iso(-DAY + 3_600_000)],
    );
    const tok = randomBytes(16).toString("base64url");
    await env.q(
      "insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', $3)",
      [x.order, createHash("sha256").update(tok).digest("hex"), env.iso(DAY)],
    );
    const answers = [
      await call("GET", "/v1/tracking/FG-7K4M-2QXZ"),
      await call("GET", `/v1/recipient-links/${tok}`),
      await call("GET", `/v1/orders/${x.order}`, { s: await env.staff("agent") }),
      await call("GET", `/v1/orders/${x.order}`, { s: await env.staff("admin") }),
    ];
    for (const res of answers) {
      expect(res.status, res.text).toBe(200);
      expect(res.text).not.toContain("ZZLEAK");
      expect(res.text).not.toMatch(/"chat|"messages"|"unread"/);
    }
  });

  it("ESP-07 XC4 live: the order's account and the mission's driver get ids only; another customer, driver or a staff socket get nothing", async () => {
    const x = await open();
    const other = await open();
    const redis: Redis = createRedis(env.redisUrl);
    const sub: Redis = createRedis(env.redisUrl, "live");
    const db = new Db(env.testDb.url("fastgo_app"), 2);
    const server: Server = createServer();
    const gateway: LiveGateway = startLiveGateway({
      server,
      sessions: new RedisSessions(new SessionStore(redis), db, COOKIE),
      redisSub: sub,
      allowedOrigins: [ORIGIN],
      cookieName: COOKIE,
      heartbeatMs: 30_000,
      staffAccess: "any",
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const sockets: WebSocket[] = [];
    const listen = async (who: { cookie?: string; bearer?: string }) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/v1/live`,
        who.bearer ? ["fastgo.live.v1", `fastgo.bearer.${who.bearer}`] : undefined,
        { headers: who.cookie ? { cookie: `${COOKIE}=${who.cookie}`, origin: ORIGIN } : {} },
      );
      sockets.push(ws);
      const frames: any[] = [];
      ws.on("message", (raw) => frames.push(JSON.parse(String(raw))));
      await expect.poll(() => frames.some((f) => f.type === "ready")).toBe(true);
      const messages = () =>
        frames.filter((f) => f.type === "event" && String(f.name).endsWith(".message"));
      return messages;
    };
    try {
      // the events of the set-up are published before anyone listens
      await drain(redis);
      const owner = await listen({ cookie: x.owner.cookie });
      const driver = await listen({ bearer: x.d.bearer });
      const stranger = await listen({ cookie: other.owner.cookie });
      const otherDriver = await listen({ bearer: other.d.bearer });
      const staff = await listen({ cookie: (await env.staff("admin")).cookie });
      // APP-05: the same people in the client app
      const appBearer = async (id: string) => {
        const { v } = await env.one(
          "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
          [id],
        );
        return new SessionStore(redis).create(id, false, v as string, { bearer: true });
      };
      const app = await listen({ bearer: await appBearer(x.owner.id) });
      const otherApp = await listen({ bearer: await appBearer(other.owner.id) });
      sent(await write(x.owner, x.order, "ZZLIVE un"));
      sent(await dWrite(x.d, x.mission, "ZZLIVE deux"));
      await drain(redis);
      await expect.poll(() => owner().length).toBe(2);
      await expect.poll(() => driver().length).toBe(2);
      const bySide = (a: any, b: any) => a.data.from.localeCompare(b.data.from);
      expect(
        owner()
          .sort(bySide)
          .map((f) => [f.name, f.data]),
      ).toEqual([
        ["order.message", { order_id: x.order, from: "customer" }],
        ["order.message", { order_id: x.order, from: "driver" }],
      ]);
      expect(
        driver()
          .sort(bySide)
          .map((f) => [f.name, f.data]),
      ).toEqual([
        ["driver.message", { mission_id: x.mission, from: "customer" }],
        ["driver.message", { mission_id: x.mission, from: "driver" }],
      ]);
      await new Promise((r) => setTimeout(r, 300));
      expect([stranger(), otherDriver(), staff(), otherApp()]).toEqual([[], [], [], []]);
      expect(app().map((f) => [f.name, f.data.order_id])).toEqual([
        ["order.message", x.order],
        ["order.message", x.order],
      ]);
      expect(JSON.stringify([owner(), driver()])).not.toContain("ZZLIVE");
    } finally {
      for (const ws of sockets) ws.terminate();
      await gateway.close();
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
      redis.disconnect();
      sub.disconnect();
      await db.close();
    }
  });

  it("ESP-07 XC4 live: a merchant's colleague gets the company's order.message", async () => {
    const x = await open({ merchant: true });
    sent(await write(x.owner, x.order, "bonjour"));
    const row = (
      await env.q(
        "select payload from core.outbox where topic = 'live' and payload->>'name' = 'order.message' and payload->'data'->>'order_id' = $1",
        [x.order],
      )
    ).rows[0] as { payload: any };
    expect(row.payload.audience).toEqual({ accounts: [x.company] });
  });
});
