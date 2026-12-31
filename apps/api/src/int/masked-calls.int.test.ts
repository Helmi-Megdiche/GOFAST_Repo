/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { NotSentError } from "../mail/not-sent.ts";
import { CallBridge, type CallRequest } from "../orders/call-bridge.ts";
import { purgeMaskedCalls } from "../orders/chat-purge.ts";
import { closingPassword } from "./harness.ts";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { loseAnswer } from "./flaky-store.ts";

// SUI-08 (0206): a masked call between the customer and the driver. Fake names, fake phones.

const DAY = 86_400_000;
const SENDER = "+21620555000";

class Recorder extends CallBridge {
  requests: CallRequest[] = [];
  mode: "ok" | "notSent" | "boom" = "ok";
  override async connect(request: CallRequest) {
    this.requests.push(request);
    if (this.mode === "notSent") throw new NotSentError("not reached");
    if (this.mode === "boom") throw new Error(`cut while ringing ${request.to}`);
  }
}
const bridge = new Recorder();
const written: string[] = [];

type S = { id: string; cookie: string };
type D = { id: string; bearer: string; device: string };

function client(env: () => Env) {
  let ips = 0;
  const call = async (
    method: "GET" | "POST" | "DELETE",
    url: string,
    o: { s?: S | null; bearer?: string; key?: string; body?: unknown } = {},
  ) => {
    ips += 1; // one address per call: the public limits are not what is tested here
    const r = await env().app.inject({
      method,
      url,
      remoteAddress: `10.204.${Math.floor(ips / 250)}.${ips % 250}`,
      payload: o.body as object | undefined,
      headers: {
        origin: ORIGIN,
        ...(method === "POST" ? { "idempotency-key": o.key ?? randomUUID() } : {}),
        ...(o.s ? { cookie: `session=${o.s.cookie}` } : {}),
        ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}),
      },
    });
    return { status: r.statusCode, text: r.body, body: (r.body ? r.json() : null) as any };
  };
  return call;
}
type Res = Awaited<ReturnType<ReturnType<typeof client>>>;

let env: Env;
let off: Env;
let workerDb: Db;
const call = client(() => env);
const callOff = client(() => off);
beforeAll(async () => {
  env = await startDelivery({
    files: new MemoryFileStore(),
    vapidPublicKey: "test-key", // mounts the account routes (DELETE /v1/me)
    sharedIdempotency: true,
    calls: bridge,
  });
  off = await startDelivery({ files: new MemoryFileStore() });
  workerDb = new Db(env.testDb.url("fastgo_worker"), 2);
}, 480_000);
afterAll(async () => {
  await workerDb?.close();
  await env?.stop();
  await off?.stop();
});

let spies: { mockRestore(): void }[] = [];
beforeAll(() => {
  spies = [process.stdout, process.stderr].map((stream) => {
    const write = stream.write.bind(stream);
    return vi.spyOn(stream, "write").mockImplementation((chunk: any, ...rest: any[]) => {
      written.push(String(chunk));
      return write(chunk, ...(rest as []));
    });
  });
});
afterAll(() => spies.forEach((s) => s.mockRestore()));
beforeEach(() => {
  bridge.mode = "ok";
  bridge.requests = [];
});

const ring = (s: S | null, order: string, key?: string) =>
  call("POST", `/v1/orders/${order}/calls`, { s, key });
const dRing = (d: D, mission: string, key?: string) =>
  call("POST", `/v1/missions/${mission}/calls`, { bearer: d.bearer, key });
const refused = (r: Res) => [r.status, r.body?.error?.code, r.body?.error?.fields];
const conflict = (reason: string) => [409, "STATE_CONFLICT", [{ name: "call", reason }]];
const unavailable = (reason: string) => [503, "PROVIDER_UNAVAILABLE", [{ name: "call", reason }]];
const rows = async (order: string, e: () => Env = () => env) =>
  (
    await e().q("select * from core.masked_calls where order_id = $1 order by requested_at, id", [
      order,
    ])
  ).rows;
const phoneOf = async (id: string) =>
  (await env.one("select phone_e164 from core.accounts where id = $1", [id])).phone_e164 as string;

/** A picked-up order with its delivery mission, `proposed`, and the session of its sender. */
async function setup(o: { e?: Env; merchant?: boolean } = {}) {
  const e = o.e ?? env;
  const d: D = await e.driver();
  const m = await e.delivery(d.id, { n: 1, merchant: o.merchant });
  const row = await e.one("select created_by, owner_company_id from core.orders where id = $1", [
    m.order,
  ]);
  const company = row.owner_company_id as string | null;
  const owner = company ? await member(company) : await e.session(row.created_by as string);
  return { d, ...m, owner, company };
}
async function open(o: { e?: Env; merchant?: boolean } = {}) {
  const x = await setup(o);
  expect((await (o.e ?? env).accept(x.d, x.mission)).statusCode).toBe(200);
  return x;
}
async function member(company?: string) {
  const id = await account(env.testDb, "merchant");
  const c =
    company ??
    ((await env.one("insert into core.companies (legal_name) values ('Autre Test') returning id"))
      .id as string);
  await env.q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
    [c, id],
  );
  await env.q("update core.accounts set password_hash = 'x' where id = $1", [id]);
  return env.session(id);
}
const flags = async (x: { owner: S; order: string; d: D; mission: string }, c = call) => [
  (await c("GET", `/v1/orders/${x.order}/driver`, { s: x.owner })).body.can_call,
  (await c("GET", "/v1/missions", { bearer: x.d.bearer })).body.items.find(
    (m: any) => m.id === x.mission,
  )?.can_call,
];
const closedBoth = async (x: Awaited<ReturnType<typeof open>>) => {
  expect(refused(await ring(x.owner, x.order))).toEqual(conflict("callClosed"));
  expect(refused(await dRing(x.d, x.mission))).toEqual(conflict("callClosed"));
  expect(bridge.requests).toEqual([]);
};

describe("SUI-08 the two ways", () => {
  it("SUI-08 the customer's phone rings, then the driver's; the answer and the row hold no number", async () => {
    const x = await open();
    expect(await flags(x)).toEqual([true, true]);
    const res = await ring(x.owner, x.order);
    expect(res.status, res.text).toBe(201);
    expect(res.body).toEqual({ id: expect.any(String), requested_at: env.iso() });
    const driver = await phoneOf(x.d.id);
    expect(bridge.requests).toEqual([
      { from: SENDER, to: driver, reference: res.body.id, maxSeconds: 600 },
    ]);
    const stored = await rows(x.order);
    expect(stored).toMatchObject([
      {
        id: res.body.id,
        mission_id: x.mission,
        caller: "customer",
        author_id: x.owner.id,
        state: "started",
      },
    ]);
    for (const raw of [res.text, JSON.stringify(stored), written.join("")]) {
      expect(raw).not.toContain(SENDER);
      expect(raw).not.toContain(driver);
    }
  });

  it("SUI-08 the account's own verified phone comes before the sender's; an unverified one does not", async () => {
    const x = await open();
    await env.q("update core.accounts set phone_e164 = '+21698000111' where id = $1", [x.owner.id]);
    expect((await ring(x.owner, x.order)).status).toBe(201);
    await env.q("update core.accounts set phone_verified_at = $2 where id = $1", [
      x.owner.id,
      env.iso(),
    ]);
    expect((await ring(x.owner, x.order)).status).toBe(201);
    expect(bridge.requests.map((r) => r.from)).toEqual([SENDER, "+21698000111"]);
  });

  it("SUI-08 the driver calls the recipient on a delivery and the sender on a pickup", async () => {
    const x = await open();
    const driver = await phoneOf(x.d.id);
    const res = await dRing(x.d, x.mission);
    expect(res.status, res.text).toBe(201);
    await env.q("update core.missions set kind = 'pickup' where id = $1", [x.mission]);
    expect((await dRing(x.d, x.mission)).status).toBe(201);
    expect(bridge.requests.map((r) => [r.from, r.to])).toEqual([
      [driver, x.phone],
      [driver, SENDER],
    ]);
    expect((await rows(x.order)).map((r: any) => r.caller)).toEqual(["driver", "driver"]);
    expect(res.text).not.toContain(x.phone);
    expect(res.text).not.toContain(driver);
  });

  it("SUI-08 a side with no number is noPhone, both ways; can_call still says the window", async () => {
    const x = await open();
    await env.q("update core.orders set sender_phone = null where id = $1", [x.order]);
    expect(refused(await ring(x.owner, x.order))).toEqual(conflict("noPhone"));
    await env.q("update core.missions set kind = 'pickup' where id = $1", [x.mission]);
    expect(refused(await dRing(x.d, x.mission))).toEqual(conflict("noPhone"));
    const y = await open();
    await env.q("update core.accounts set phone_e164 = null where id = $1", [y.d.id]);
    expect(refused(await ring(y.owner, y.order))).toEqual(conflict("noPhone"));
    expect((await flags(y))[0]).toBe(true);
    expect(bridge.requests).toEqual([]);
    expect([...(await rows(x.order)), ...(await rows(y.order))]).toEqual([]);
  });
});

describe("SUI-08 the window", () => {
  it("SUI-08 before the departure nobody calls", async () => {
    const x = await setup();
    await closedBoth(x);
    expect(await flags(x)).toEqual([false, false]);
    expect(await rows(x.order)).toHaveLength(0);
  });

  it("SUI-08 open while arrived, closed once the mission is taken back or the order has ended", async () => {
    const x = await open();
    expect((await env.event(x.d, x.mission, { type: "arrived" })).statusCode).toBe(200);
    expect(await flags(x)).toEqual([true, true]);
    expect((await ring(x.owner, x.order)).status).toBe(201);
    bridge.requests = [];
    await env.q("update core.missions set end_reason = 'withdrawn' where id = $1", [x.mission]);
    await closedBoth(x);
    expect((await flags(x))[0]).toBe(false);
    const y = await open();
    await env.q("update core.orders set ended_at = $2 where id = $1", [y.order, env.iso()]);
    await closedBoth(y);
    expect(await flags(y)).toEqual([false, false]);
  });

  it("SUI-08 the driver's list says can_call of each mission, an offer never", async () => {
    const x = await open();
    const offer = await env.delivery(x.d.id, { n: 1 });
    const list = (await call("GET", "/v1/missions", { bearer: x.d.bearer })).body.items;
    expect(list.map((m: any) => [m.id, m.can_call]).sort()).toEqual(
      [
        [x.mission, true],
        [offer.mission, false],
      ].sort(),
    );
  });
});

describe("SUI-08 who", () => {
  it("SUI-08 the recipient's link offers no call, though calls are on and the sender has one", async () => {
    const x = await open();
    const tok = randomBytes(16).toString("base64url");
    await env.q(
      "insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', $3)",
      [x.order, createHash("sha256").update(tok).digest("hex"), env.iso(86_400_000)],
    );
    const link = await call("GET", `/v1/recipient-links/${tok}/driver`);
    expect(link.body).toMatchObject({ state: "onTheWay", can_call: false });
    expect(await flags(x)).toEqual([true, true]);
  });

  it("SUI-08 another customer, company or driver is 404; staff, the other role and no session are refused", async () => {
    const x = await open();
    const m = await open({ merchant: true });
    for (const s of [await env.session(await account(env.testDb, "individual")), await member()])
      for (const order of [x.order, m.order, randomUUID()])
        expect((await ring(s, order)).status).toBe(404);
    const second: D = await env.driver();
    expect((await dRing(second, x.mission)).status).toBe(404);
    expect((await dRing(x.d, randomUUID())).status).toBe(404);
    for (const role of ["agent", "operations", "logistics", "customer_service", "admin", "hr"]) {
      const s = await env.staff(role);
      expect((await ring(s, x.order)).status, role).toBe(403);
      expect((await call("POST", `/v1/missions/${x.mission}/calls`, { s })).status, role).toBe(403);
    }
    expect((await call("POST", `/v1/missions/${x.mission}/calls`, { s: x.owner })).status).toBe(
      403,
    );
    const web = await env.session(x.d.id, true, { deviceId: x.d.device, bearer: false });
    expect((await ring(web, x.order)).status).toBe(403);
    expect((await ring(null, x.order)).status).toBe(401);
    expect(bridge.requests).toEqual([]);
    expect([...(await rows(x.order)), ...(await rows(m.order))]).toEqual([]);
  });

  it("SUI-08 a suspended customer or company still calls the driver: a placed order goes on (BO-10)", async () => {
    for (const merchant of [false, true]) {
      const x = await open({ merchant });
      await env.q(
        `update core.${merchant ? "companies" : "accounts"} set suspended_at = now(), suspension_reason = 'test' where id = $1`,
        [x.company ?? x.owner.id],
      );
      expect((await ring(x.owner, x.order)).status, `merchant ${merchant}`).toBe(201);
    }
    expect(bridge.requests).toHaveLength(2);
  });

  it("SUI-08 a closed account does not call, on either side: nobody is rung", async () => {
    const x = await open();
    await env.q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
         google_sub = null, password_hash = null, phone_verified_at = null where id = any ($1::uuid[])`,
      [[x.owner.id, x.d.id]],
    );
    expect((await ring(x.owner, x.order)).status).toBe(401);
    expect((await dRing(x.d, x.mission)).status).toBe(401);
    // a session that outlived the closing would still meet the definers
    for (const [q, who, id] of [
      ["start_order_call", { user: x.owner.id, role: "individual" }, x.order],
      ["start_mission_call", { user: x.d.id, role: "driver" }, x.mission],
    ] as const)
      expect(
        await codeOf(asApp(env.testDb, who, `select core.${q}($1, 'k', true, now(), 5)`, [id])),
      ).toBe("P0002");
    expect(bridge.requests).toEqual([]);
    expect(await rows(x.order)).toEqual([]);
  });

  it("SUI-08 a colleague of the company calls; the company's side shares the limit", async () => {
    const x = await open({ merchant: true });
    const colleague = await member(x.company!);
    for (const s of [x.owner, x.owner, x.owner, colleague, colleague])
      expect((await ring(s, x.order)).status).toBe(201);
    expect(refused(await ring(colleague, x.order))).toEqual(conflict("callLimit"));
  });
});

/** Rows made before, as the definer writes them (the limit of a minute is not what these test). */
const seedCalls = (
  x: { order: string; mission: string },
  caller: string,
  author: string,
  n: number,
) =>
  env.q(
    `insert into core.masked_calls (order_id, mission_id, caller, author_id, requested_at, state, request_key)
     select $1, $2, $3, $4, $5, 'started', 'seed' || g from generate_series(1, $6::int) g`,
    [x.order, x.mission, caller, author, env.iso(-60_000), n],
  );

describe("SUI-08 the limits", () => {
  it("SUI-08 5 calls a side and a mission, then callLimit; the other side still calls", async () => {
    const x = await open();
    await seedCalls(x, "customer", x.owner.id, 4);
    expect((await ring(x.owner, x.order)).status).toBe(201);
    expect(refused(await ring(x.owner, x.order))).toEqual(conflict("callLimit"));
    expect((await dRing(x.d, x.mission)).status).toBe(201);
    expect(await rows(x.order)).toHaveLength(6);
  });

  it("SUI-08 3 a minute and an account, then 429", async () => {
    const x = await open();
    for (let i = 0; i < 3; i++) expect((await ring(x.owner, x.order)).status).toBe(201);
    const over = await ring(x.owner, x.order);
    expect([over.status, over.body.error.code]).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    expect((await dRing(x.d, x.mission)).status).toBe(201);
    expect(await rows(x.order)).toHaveLength(4);
  });

  it("SUI-08 two calls sent at once cannot both take the last place", async () => {
    const x = await open();
    await seedCalls(x, "customer", x.owner.id, 4);
    const both = await Promise.all([ring(x.owner, x.order), ring(x.owner, x.order)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(bridge.requests).toHaveLength(1);
    expect(await rows(x.order)).toHaveLength(5);
  });
});

describe("SUI-08 the provider and the key", () => {
  it("SUI-08 the same key answers the first call again: nobody is rung twice", async () => {
    const x = await open();
    const key = randomUUID();
    const first = await ring(x.owner, x.order, key);
    const again = await ring(x.owner, x.order, key);
    expect([again.status, again.body]).toEqual([201, first.body]);
    expect(bridge.requests).toHaveLength(1);
    expect(await rows(x.order)).toHaveLength(1);
    const keys = JSON.stringify((await env.q("select * from core.idempotency_keys")).rows);
    expect(keys).not.toContain(SENDER);
  });

  it("SUI-08 not started: 503, not counted, and the same key tries again", async () => {
    const x = await open();
    await seedCalls(x, "customer", x.owner.id, 4);
    const key = randomUUID();
    bridge.mode = "notSent";
    expect(refused(await ring(x.owner, x.order, key))).toEqual(unavailable("callNotStarted"));
    bridge.mode = "ok";
    const second = await ring(x.owner, x.order, key);
    expect(second.status, second.text).toBe(201);
    expect(bridge.requests).toHaveLength(2);
    expect(
      (await rows(x.order))
        .map((r: any) => r.state)
        .slice(-2)
        .sort(),
    ).toEqual(["failed", "started"]);
  });

  it("SUI-08 an unknown outcome: 503, counted, and the same key rings nobody again", async () => {
    const x = await open();
    const key = randomUUID();
    bridge.mode = "boom";
    const first = await dRing(x.d, x.mission, key);
    expect(refused(first)).toEqual(unavailable("callUnknown"));
    expect(first.text).not.toContain(x.phone);
    bridge.mode = "ok";
    expect(refused(await dRing(x.d, x.mission, key))).toEqual(unavailable("callUnknown"));
    expect(bridge.requests).toHaveLength(1);
    expect(await rows(x.order)).toMatchObject([{ state: "unknown" }]);
    // the number the provider put in its error is in no log line
    expect(written.join("")).not.toContain(x.phone);
  });

  it("SUI-08 R202 GH-438: a process that died after the row was written: the same key is callUnknown and rings nobody again", async () => {
    for (const side of ["customer", "driver"] as const) {
      const x = await open();
      const key = randomUUID();
      const send = () =>
        side === "customer" ? ring(x.owner, x.order, key) : dRing(x.d, x.mission, key);
      expect((await send()).status).toBe(201);
      // dead before the provider's answer was written: the key holds no answer and the row is still `requested`
      await loseAnswer(env.testDb.superClient, key);
      await env.q("update core.masked_calls set state = 'requested' where order_id = $1", [
        x.order,
      ]);
      bridge.requests = [];
      expect(refused(await send()), side).toEqual(unavailable("callUnknown"));
      expect(bridge.requests, side).toEqual([]);
      expect(await rows(x.order), side).toMatchObject([{ state: "requested" }]);
    }
  });

  it("SUI-08 calls off: can_call is false everywhere and a call is callClosed", async () => {
    const x = await open({ e: off });
    expect(await flags(x, callOff)).toEqual([false, false]);
    expect(refused(await callOff("POST", `/v1/orders/${x.order}/calls`, { s: x.owner }))).toEqual(
      conflict("callClosed"),
    );
    expect(
      refused(await callOff("POST", `/v1/missions/${x.mission}/calls`, { bearer: x.d.bearer })),
    ).toEqual(conflict("callClosed"));
    // still "not found" for another's order
    const s = await off.session(await account(off.testDb, "individual"));
    expect((await callOff("POST", `/v1/orders/${x.order}/calls`, { s })).status).toBe(404);
    expect(await rows(x.order, () => off)).toEqual([]);
  });
});

describe("SUI-08 how long it is kept, and who reads it", () => {
  it("SUI-08 30 days, then the worker deletes the row; 29 days stays", async () => {
    const x = await open();
    await seedCalls(x, "customer", x.owner.id, 2);
    const [a, b] = await rows(x.order);
    const at = (id: string, ms: number) =>
      env.q("update core.masked_calls set requested_at = $2 where id = $1", [id, env.iso(ms)]);
    await at(a.id, -30 * DAY);
    await at(b.id, -29 * DAY);
    expect(await purgeMaskedCalls(workerDb, () => new Date(env.clock.now))).toBeGreaterThanOrEqual(
      1,
    );
    expect((await rows(x.order)).map((r: any) => r.id)).toEqual([b.id]);
  });

  it("SUI-08 R105: closing an account erases its rows only", async () => {
    const x = await open({ merchant: true });
    const colleague = await member(x.company!);
    expect((await ring(x.owner, x.order)).status).toBe(201);
    expect((await ring(colleague, x.order)).status).toBe(201);
    const closed = await call("DELETE", "/v1/me", {
      s: colleague,
      body: await closingPassword({ query: env.q }, colleague.id),
    });
    expect(closed.status, closed.text).toBe(204);
    expect((await rows(x.order)).map((r: any) => r.author_id)).toEqual([x.owner.id]);
  });

  it("SUI-08 the app login reads nothing of the table and runs no internal function", async () => {
    const who = { user: randomUUID(), role: "admin" };
    for (const [q, args] of [
      ["select * from core.masked_calls", []],
      [
        "select core.store_masked_call($1, $1, 'driver', 'k', now(), 1, '+21620000000', '+21620000001')",
        [randomUUID()],
      ],
      ["select core.purge_masked_calls(now(), 1)", []],
    ] as const)
      expect(await codeOf(asApp(env.testDb, who, q, [...args]))).toBe("42501");
  });

  it("SUI-08 the number definers refuse another person's order and mission", async () => {
    const x = await open();
    const who = { user: randomUUID(), role: "individual" };
    for (const q of [
      "select core.start_order_call($1, 'k', true, now(), 5)",
      "select core.start_mission_call($1, 'k', true, now(), 5)",
    ])
      expect(
        await codeOf(asApp(env.testDb, who, q, [q.includes("order_call") ? x.order : x.mission])),
      ).toBe("P0002");
  });
});
