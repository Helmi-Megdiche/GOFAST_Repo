import { randomUUID } from "node:crypto";
import { CLAIM_MESSAGE_MAX_CHARS } from "@fastgo/domain";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { meOptions } from "../me/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-24 (ESP-06, R801-R804): the client's claims over HTTP, with the real guard, the real sessions and the shared idempotency store.
// The definers, the rights and the races are in claims-db.int.test.ts.

const ORIGIN = "https://gofast.example";
const PASSWORD = "correct horse battery";

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
  codeFor(phone: string): string {
    const m = [...this.sent]
      .reverse()
      .find((s) => s.phone === phone)
      ?.text.match(/\d{6}/);
    if (!m) throw new Error("no code sent");
    return m[0];
  }
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const sms = new CaptureSms();
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
const count = async (table: string) =>
  Number((await q(`select count(*) as n from ${table}`)).rows[0].n);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const config = { nodeEnv: "test" as const, allowedOrigins: [ORIGIN], staffSignIn: false };
  const auth = authOptions(config, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions(deps),
    meOptions(deps),
    claimsOptions({
      ...deps,
      attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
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
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

let ip = "10.24.0.1";
type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  opts: { body?: unknown; cookie?: string; key?: string } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: ip,
    payload: opts.body as object | undefined,
    headers: {
      origin: ORIGIN, // GH-192: always (the writes that open a session need it without a cookie)
      ...(opts.cookie ? { cookie: `session=${opts.cookie}` } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
    },
  }) as unknown as Promise<Res>;
const sessionOf = (res: Res): string => {
  const m = [res.headers["set-cookie"]]
    .flat()
    .join(";")
    .match(/session=([^;]+)/);
  if (!m?.[1]) throw new Error("no session cookie");
  return m[1];
};
async function proof(phone: string): Promise<string> {
  expect(
    (await call("POST", "/v1/phone-checks", { body: { phone, purpose: "signUp" } })).statusCode,
  ).toBe(202);
  for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
  const ok = await call("POST", "/v1/phone-checks/verify", {
    body: { phone, purpose: "signUp", code: sms.codeFor(phone) },
  });
  expect(ok.statusCode).toBe(200);
  return ok.json().phone_check_id as string;
}
let phoneSeq = 0;
type Who = { cookie: string; phone: string; id: string; company: string | null };
async function customer(kind: "customer" | "merchant" = "customer"): Promise<Who> {
  phoneSeq += 1;
  const phone = `+2162066${String(1000 + phoneSeq)}`;
  const res = await call("POST", "/v1/accounts", {
    body: {
      kind,
      name: "Client Test",
      phone,
      phone_check_id: await proof(phone),
      password: PASSWORD,
      locale: "fr",
      terms_accepted: true,
    },
  });
  expect(res.statusCode).toBe(201);
  const id = (await rows("select id from core.accounts where phone_e164 = $1", [phone]))[0]!
    .id as string;
  const company =
    ((await rows("select company_id from core.company_members where account_id = $1", [id]))[0]
      ?.company_id as string) ?? null;
  return { cookie: sessionOf(res), phone, id, company };
}
/** A merchant who joins `of`'s company and signs in again (the session carries the company at sign-in). */
async function joins(of: Who): Promise<Who> {
  const m = await customer("merchant");
  await q("update core.company_members set company_id = $1 where account_id = $2", [
    of.company,
    m.id,
  ]);
  const login = await call("POST", "/v1/sessions", {
    body: { identifier: m.phone, password: PASSWORD },
  });
  expect(login.statusCode).toBe(201);
  return { ...m, cookie: sessionOf(login), company: of.company };
}
async function staffSession(role: string): Promise<{ cookie: string }> {
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('staff', $1, 'Staff Test') returning id`,
      [role],
    )
  ).rows[0].id as string;
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return { cookie: await new SessionStore(redis).create(id, true, validFrom) };
}
let seq = 0;
/** An order of `who` (theirs, or their company's), in any state (S3): the superuser stands in for the order flow. */
async function order(who: Who, status = "delivered"): Promise<string> {
  seq += 1;
  const tracking = `FG-H${String(seq).padStart(3, "0")}-0000`;
  const owner = who.company ? [null, who.company] : [who.id, null];
  const addr = async () =>
    (
      await q(
        `insert into core.addresses (owner_account_id, owner_company_id, line, archived_at) values ($1, $2, 'Rue Test', now()) returning id`,
        owner,
      )
    ).rows[0].id as string;
  const pickup = await addr();
  const rec = (
    await q(
      `insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, archived_at)
       values ($1, $2, 'Destinataire Test', '+21620000077', $3, now()) returning id`,
      [...owner, await addr()],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                              total_millimes, pickup_address_id, recipient_id, status)
     values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 5000, $5, $6, $7)`,
    [tracking, ...owner, who.id, pickup, rec, status],
  );
  return tracking;
}
/** R801: found today, in Tunis (UTC+1, no summer time), by the real clock this file runs on. */
const today = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
const body = (code: string, over: Record<string, unknown> = {}) => ({
  order_code: code,
  category: "damage",
  found_on: today(),
  message: "Le colis est arrivé abîmé.",
  ...over,
});
const open = (who: { cookie: string }, b: unknown, key: string = randomUUID()) =>
  call("POST", "/v1/tickets", { body: b, cookie: who.cookie, key });
const opened = async (who: Who, code: string): Promise<string> => {
  const r = await open(who, body(code));
  expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
  return r.json().ref as string;
};
const answer = (
  who: { cookie: string },
  ref: string,
  message: string,
  key: string = randomUUID(),
) => call("POST", `/v1/tickets/${ref}/messages`, { body: { message }, cookie: who.cookie, key });
const errorOf = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields];
/** Staff closes the claim (the back-office, #44): the superuser stands in, `daysAgo` days back. */
const resolve = (ref: string, daysAgo = 0) =>
  q(
    `update core.tickets set created_at = now() - make_interval(days => $2 + 1), status = 'resolved',
            closed_at = now() - make_interval(days => $2), updated_at = now() - make_interval(days => $2) where ref = $1`,
    [ref, daysAgo],
  );

describe("GH-24 POST /v1/tickets", () => {
  it("201 { ref } on any own order (canceled included); R202: the same key and body answer the same ref, another body KEY_REUSED", async () => {
    ip = "10.24.1.1";
    const me = await customer();
    const code = await order(me, "canceled");
    const key = randomUUID();
    const first = await open(me, body(code), key);
    expect([first.statusCode, first.json()]).toEqual([
      201,
      { ref: expect.stringMatching(/^T-[0-9]{4,}$/) },
    ]);
    const before = await count("core.tickets");
    const again = await open(me, body(code), key);
    expect([again.statusCode, again.json()]).toEqual([201, first.json()]);
    expect(errorOf(await open(me, body(code, { category: "loss" }), key))[1]).toBe("KEY_REUSED");
    expect(await count("core.tickets")).toBe(before);
    // S3: several claims on one order
    expect((await open(me, body(code))).statusCode).toBe(201);
  });

  it("B4 RV-22: each refusal answers 400 with the field, the smallest breaking input, and writes nothing", async () => {
    ip = "10.24.1.2";
    const me = await customer();
    const code = await order(me);
    const before = { t: await count("core.tickets"), m: await count("core.ticket_messages") };
    for (const [over, fields] of [
      [{ message: " \n\t " }, [{ name: "message", reason: "minLength" }]],
      [{ message: "a\u0000" }, [{ name: "message", reason: "invalid" }]],
      [{ category: "refund" }, [{ name: "category", reason: "categoryInvalid" }]],
    ] as const) {
      const r = await open(me, body(code, over));
      expect(errorOf(r), JSON.stringify(over)).toEqual([400, "VALIDATION_FAILED", fields]);
    }
    // one code point over the cap: the contract's maxLength (the guard) answers first, with the field
    const long = await open(me, body(code, { message: "😀".repeat(CLAIM_MESSAGE_MAX_CHARS + 1) }));
    expect([
      long.statusCode,
      long.json().error.fields.map((f: { name: string }) => f.name),
    ]).toEqual([400, ["message"]]);
    // the cap itself passes (the text as sent; it is stored trimmed)
    expect(
      (await open(me, body(code, { message: "😀".repeat(CLAIM_MESSAGE_MAX_CHARS) }))).statusCode,
    ).toBe(201);
    expect(await count("core.tickets")).toBe(before.t + 1);
    expect(await count("core.ticket_messages")).toBe(before.m + 1);
  });

  it("EX10: an unknown order and another account's order give the same 422 orderNotFound, nothing written", async () => {
    ip = "10.24.1.3";
    const me = await customer();
    const other = await customer();
    const theirs = await order(other);
    const before = await count("core.tickets");
    const a = await open(me, body(theirs));
    const b = await open(me, body("FG-ZZZZ-ZZZZ"));
    expect(errorOf(a)).toEqual([
      422,
      "RULE_REFUSED",
      [{ name: "order_code", reason: "orderNotFound" }],
    ]);
    expect(errorOf(b)).toEqual(errorOf(a));
    expect(await count("core.tickets")).toBe(before);
  });
});

describe("ESP-06 GH-239: the hourly cap of claims per account", () => {
  it("the 21st claim in the hour: 429 with Retry-After and no row; another account is still served", async () => {
    ip = "10.24.1.9";
    const me = await customer();
    const code = await order(me);
    for (let i = 0; i < 20; i += 1) await opened(me, code);
    const before = await count("core.tickets");
    const over = await open(me, body(code));
    expect(errorOf(over).slice(0, 2)).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(3000);
    expect(await count("core.tickets")).toBe(before);
    const other = await customer();
    await opened(other, await order(other));
  });
});

describe("R803 R804 GH-239: GET /v1/tickets is paged, newest change first", () => {
  type Page = { items: { ref: string }[]; next_cursor: string | null };
  const page = async (who: Who, query: string): Promise<Page> => {
    const r = await call("GET", `/v1/tickets${query}`, { cookie: who.cookie });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    return r.json() as Page;
  };
  /** Every page to the end, `limit` at a time. */
  const walk = async (who: Who, limit: number): Promise<string[][]> => {
    const pages: string[][] = [];
    let query = `?limit=${limit}`;
    for (let i = 0; i < 20; i += 1) {
      const p = await page(who, query);
      pages.push(p.items.map((t) => t.ref));
      if (p.next_cursor === null) return pages;
      query = `?limit=${limit}&cursor=${encodeURIComponent(p.next_cursor)}`;
    }
    throw new Error("the list never ends");
  };
  const changedAt = (ref: string, at: string) =>
    q("update core.tickets set created_at = $2, updated_at = $2 where ref = $1", [ref, at]);

  it("rows that share one updated_at, or differ by a microsecond, are neither lost nor doubled; the last page says null", async () => {
    ip = "10.24.5.1";
    const me = await customer();
    const code = await order(me);
    const refs: string[] = [];
    for (let i = 0; i < 5; i += 1) refs.push(await opened(me, code));
    const [older, a, b, c, newer] = refs as [string, string, string, string, string];
    await changedAt(older, "2026-12-01T10:00:00.123455Z");
    for (const ref of [a, b, c]) await changedAt(ref, "2026-12-01T10:00:00.123456Z");
    await changedAt(newer, "2026-12-01T10:00:00.123457Z");
    expect(await walk(me, 2)).toEqual([[newer, c], [b, a], [older]]);
    // a page that ends on the last row has no next one
    expect((await page(me, "?limit=5")).next_cursor).toBeNull();
    // the default page size holds them all
    expect(await page(me, "")).toMatchObject({ next_cursor: null });
  });

  it("a merchant member sees the company's claims over the pages, whoever opened them", async () => {
    ip = "10.24.5.2";
    const a = await customer("merchant");
    const b = await joins(a);
    const code = await order(a);
    const first = await opened(a, code);
    const second = await opened(b, code);
    const third = await opened(a, code);
    expect((await walk(b, 1)).flat()).toEqual([third, second, first]);
  });

  it("a cursor that is not one of its own is the 400 of the order list", async () => {
    ip = "10.24.5.3";
    const me = await customer();
    const orders = errorOf(await call("GET", "/v1/orders?cursor=abc", { cookie: me.cookie }));
    expect(orders).toEqual([400, "VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]]);
    for (const text of [
      "abc",
      "2026-13-45T00:00:00.000000Z|T-2041",
      "2026-12-01T10:00:00.000000Z|x",
    ]) {
      const cursor = text === "abc" ? text : Buffer.from(text).toString("base64url");
      const r = await call("GET", `/v1/tickets?cursor=${cursor}`, { cookie: me.cookie });
      expect(errorOf(r), text).toEqual(orders);
    }
  });
});

describe("GH-24 S4: reads, roles and other companies", () => {
  it("EX10 T30: two members of a company both list and read the company's claim; a third company: empty list and 404; staff 403 on the customer's reads and reopen; no session 401", async () => {
    ip = "10.24.2.1";
    const a = await customer("merchant");
    const b = await joins(a);
    const third = await customer("merchant");
    const ref = await opened(a, await order(a));
    const staffer = await q(
      `insert into core.accounts (kind, role, full_name) values ('staff', 'customer_service', 'Agent Test') returning id`,
    );
    const t = (await rows("select id from core.tickets where ref = $1", [ref]))[0]!.id;
    await q(
      `insert into core.ticket_messages (ticket_id, author_id, body, author_kind) values ($1, $2, 'Merci, nous regardons.', 'staff')`,
      [t, staffer.rows[0].id],
    );
    await q(
      `insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind) values ($1, $2, 'Note interne secrète', true, 'staff')`,
      [t, staffer.rows[0].id],
    );
    for (const who of [a, b]) {
      expect(
        (await call("GET", "/v1/tickets", { cookie: who.cookie }))
          .json()
          .items.map((x: { ref: string }) => x.ref),
      ).toEqual([ref]);
      const d = await call("GET", `/v1/tickets/${ref}`, { cookie: who.cookie });
      expect(d.statusCode).toBe(200);
      expect(
        d.json().messages.map((m: { author: string; body: string }) => [m.author, m.body]),
      ).toEqual([
        ["client", "Le colis est arrivé abîmé."],
        ["staff", "Merci, nous regardons."],
      ]);
      expect(JSON.stringify(d.json())).not.toMatch(/Note interne|Agent Test|author_id|is_internal/);
    }
    expect((await call("GET", "/v1/tickets", { cookie: third.cookie })).json()).toEqual({
      items: [],
      next_cursor: null,
    });
    const foreign = await call("GET", `/v1/tickets/${ref}`, { cookie: third.cookie });
    const unknown = await call("GET", "/v1/tickets/T-999999", { cookie: third.cookie });
    expect(errorOf(foreign)).toEqual([404, "NOT_FOUND", []]);
    expect(errorOf(unknown)).toEqual(errorOf(foreign));
    expect(errorOf(await answer(third, ref, "x"))[0]).toBe(404);
    expect(
      errorOf(await call("POST", `/v1/tickets/${ref}/reopen`, { cookie: third.cookie }))[0],
    ).toBe(404);
    // DR21: the two POSTs are also the four claim roles' (claims-staff.int.test.ts); a role that only reads writes nothing
    const staff = await staffSession("customer_service");
    const reader = await staffSession("management");
    for (const [m, url, b] of [
      ["POST", "/v1/tickets", body(await order(a))],
      ["GET", "/v1/tickets", undefined],
      ["GET", `/v1/tickets/${ref}`, undefined],
      ["POST", `/v1/tickets/${ref}/messages`, { message: "x" }],
      ["POST", `/v1/tickets/${ref}/reopen`, undefined],
    ] as const) {
      const key = m === "POST" && !url.endsWith("reopen") ? randomUUID() : undefined;
      const shared = url === "/v1/tickets" || url.endsWith("/messages");
      const refused = m === "POST" && shared ? reader : staff;
      expect([
        url,
        (await call(m, url, { cookie: refused.cookie, body: b, key })).statusCode,
      ]).toEqual([url, 403]);
      expect([url, (await call(m, url, { body: b, key })).statusCode]).toEqual([url, 401]);
    }
  });

  it("newest change first; the state is derived (to_complete, resolved with reopenable_until, archived after 30 days)", async () => {
    ip = "10.24.2.2";
    const me = await customer();
    const code = await order(me);
    const [r1, r2, r3] = [await opened(me, code), await opened(me, code), await opened(me, code)];
    await q(
      "update core.tickets set status = 'to_complete', updated_at = now() + interval '1 minute' where ref = $1",
      [r1],
    );
    await resolve(r2, 1);
    await resolve(r3, 31);
    const list = (await call("GET", "/v1/tickets", { cookie: me.cookie })).json().items;
    expect(list.map((x: { ref: string; state: string }) => [x.ref, x.state])).toEqual([
      [r1, "to_complete"],
      [r2, "resolved"],
      [r3, "archived"],
    ]);
    const closedAt = (await rows("select closed_at from core.tickets where ref = $1", [r2]))[0]!
      .closed_at as Date;
    expect(
      (await call("GET", `/v1/tickets/${r2}`, { cookie: me.cookie })).json().reopenable_until,
    ).toBe(new Date(closedAt.getTime() + 30 * 24 * 3_600_000).toISOString());
    expect(
      (await call("GET", `/v1/tickets/${r3}`, { cookie: me.cookie })).json().reopenable_until,
    ).toBeNull();
  });
});

describe("GH-24 POST /v1/tickets/{id}/messages and /reopen", () => {
  it("201 with the message; R202 replay; resolved and archived: 409 STATE_CONFLICT status (not 422), nothing written", async () => {
    ip = "10.24.3.1";
    const me = await customer();
    const code = await order(me);
    const ref = await opened(me, code);
    const old = await opened(me, code);
    const key = randomUUID();
    const r = await answer(me, ref, "  Voici les photos.  ", key);
    expect([r.statusCode, r.json()]).toMatchObject([
      201,
      { author: "client", body: "Voici les photos." },
    ]);
    const again = await answer(me, ref, "  Voici les photos.  ", key);
    expect(again.json()).toEqual(r.json());
    expect(errorOf(await answer(me, ref, "autre", key))[1]).toBe("KEY_REUSED");
    expect(errorOf(await answer(me, ref, "\u0000"))).toEqual([
      400,
      "VALIDATION_FAILED",
      [{ name: "message", reason: "invalid" }],
    ]);
    // #567: the answer kept for a retry is `jsonb`, which refuses half an emoji: the message was saved, then saved again by the retry.
    const messages = await count("core.ticket_messages");
    expect(errorOf(await answer(me, ref, "a\ud83d"))).toEqual([
      400,
      "VALIDATION_FAILED",
      [{ name: "message", reason: "invalid" }],
    ]);
    expect(await count("core.ticket_messages")).toBe(messages);
    const before = await count("core.ticket_messages");
    await resolve(ref, 1);
    expect(errorOf(await answer(me, ref, "x"))).toEqual([
      409,
      "STATE_CONFLICT",
      [{ name: "status", reason: "resolved" }],
    ]);
    // another claim, closed 30 days ago (the first closing time is set once, so a claim is closed once in this test)
    await resolve(old, 30);
    expect(errorOf(await answer(me, old, "x"))).toEqual([
      409,
      "STATE_CONFLICT",
      [{ name: "status", reason: "archived" }],
    ]);
    expect(await count("core.ticket_messages")).toBe(before);
  });

  it("reopen: 200 open, audited with its author; again 200 as it is (replay by state, one audit); archived 409", async () => {
    ip = "10.24.3.2";
    const me = await customer();
    const code = await order(me);
    const ref = await opened(me, code);
    await resolve(ref, 2);
    const closedAt = (await rows("select closed_at from core.tickets where ref = $1", [ref]))[0]!
      .closed_at as Date;
    const reopen = () => call("POST", `/v1/tickets/${ref}/reopen`, { cookie: me.cookie });
    const r = await reopen();
    expect([r.statusCode, r.json().state]).toEqual([200, "open"]);
    expect([(await reopen()).statusCode, (await reopen()).json().state]).toEqual([200, "open"]);
    expect(
      await rows(
        `select actor_id, actor_role, details from gestion.audit_events where action = 'claim.reopened' and entity_id = $1`,
        [ref],
      ),
    ).toEqual([
      {
        actor_id: me.id,
        actor_role: "individual",
        // S3: the closing time the reopen clears, a date only (no text, no name).
        details: { previous_closed_at: closedAt.toISOString() },
      },
    ]);
    const old = await opened(me, code);
    await resolve(old, 30);
    expect(errorOf(await call("POST", `/v1/tickets/${old}/reopen`, { cookie: me.cookie }))).toEqual(
      [409, "STATE_CONFLICT", [{ name: "status", reason: "archived" }]],
    );
  });
});

describe("GH-24 B3 over HTTP: DELETE /v1/me", () => {
  it("409 claims/openClaim while a claim is open, nothing erased; resolved, the close goes through and the session ends (401 after)", async () => {
    ip = "10.24.4.1";
    const me = await customer();
    const ref = await opened(me, await order(me));
    const r = await call("DELETE", "/v1/me", { cookie: me.cookie, body: { password: PASSWORD } });
    expect(errorOf(r)).toEqual([409, "STATE_CONFLICT", [{ name: "claims", reason: "openClaim" }]]);
    expect((await rows("select status from core.accounts where id = $1", [me.id]))[0]!.status).toBe(
      "active",
    );
    await resolve(ref, 1);
    expect(
      (await call("DELETE", "/v1/me", { cookie: me.cookie, body: { password: PASSWORD } }))
        .statusCode,
    ).toBe(204);
    expect((await call("GET", "/v1/tickets", { cookie: me.cookie })).statusCode).toBe(401);
  });
});
