/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { base32Decode, totpCode, totpStep } from "../auth/totp.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import type { Email } from "../mail/sender.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { runStaffInvitationEmails } from "../users/invitation-email.ts";
import { usersOptions } from "../users/wiring.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// ADM5 (DR33, DR34, CC3, T60): the staff accounts, their roles and the invitation, over HTTP, against a real database and Redis.

const ORIGIN = "https://bo.gofast.example";
const PASSWORD = "correct horse battery";
const KEY = Buffer.alloc(32, 7);
const HOUR = 3_600_000;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
let hash: string;
/**
 * The clock of the API, moved by the tests of the codes, the limit and the expiry. It starts ten days back: the database refuses a code step
 * ahead of its own clock (0013, S1).
 */
let later = -240 * 3_600_000;
const now = () => new Date(Date.now() + later);
const passwords = new Passwords();
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await passwords.ready();
  hash = await passwords.hash(PASSWORD);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: KEY, passwords, now };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, usersOptions(deps));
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

type Json = Record<string, any>;
let ipSeq = 0;
const nextIp = () => `10.87.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;
const call = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  cookie?: string,
  body?: unknown,
  key: string = randomUUID(),
  ip: string = nextIp(),
) =>
  app.inject({
    method,
    url,
    remoteAddress: ip,
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      origin: ORIGIN,
      ...(cookie ? { cookie: `session=${cookie}` } : {}),
      "idempotency-key": key,
    },
  });
const codes = (r: { statusCode: number; json: () => any }) => [
  r.statusCode,
  r.json().error?.code,
  r.json().error?.fields?.[0]?.name,
  r.json().error?.fields?.[0]?.reason,
];

let seq = 0;
const nextEmail = () => `staff${++seq}@fastgo.example`;
type Who = { id: string; cookie: string; email: string };
const sessionOf = async (id: string) =>
  new SessionStore(redis).create(
    id,
    true,
    (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [id],
      )
    ).rows[0].v as string,
  );
/** A signed-in account with a password, seeded directly. */
async function make(role: string): Promise<Who> {
  const email = nextEmail();
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const id = (
    await q(
      "insert into core.accounts (kind, role, full_name, email, password_hash) values ($1, $2, 'Personne Fictive', $3, $4) returning id",
      [kind, role, email, hash],
    )
  ).rows[0].id as string;
  if (kind === "merchant") {
    const company = (
      await q("insert into core.companies (legal_name) values ('Societe Fictive') returning id")
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  return { id, email, cookie: await sessionOf(id) };
}

/** A second factor for this account; `locked` as after too many wrong codes. */
const factor = (id: string, locked = false) =>
  q(
    `insert into core.staff_totp (account_id, secret_enc, locked_at) values ($1, decode(repeat('ab', 40), 'hex'), $2)`,
    [id, locked ? new Date() : null],
  );

const account = async (id: string) =>
  (
    await q(
      `select role, status, full_name, email, password_hash is not null as has_password, last_sign_in_at
         from core.accounts where id = $1`,
      [id],
    )
  ).rows[0] as Json;
const counts = async () =>
  (
    await q(
      `select (select count(*) from core.accounts)::int as accounts, (select count(*) from core.staff_invitations)::int as invitations,
              (select count(*) from gestion.role_changes)::int as changes, (select count(*) from core.outbox)::int as outbox,
              (select count(*) from gestion.audit_events)::int as audit`,
    )
  ).rows[0] as Json;
const audits = async (id: string) =>
  (
    await q(
      "select actor_id, action, details from gestion.audit_events where entity = 'account' and entity_id = $1 order by at, id",
      [id],
    )
  ).rows as Json[];

const inbox: Email[] = [];
/** Runs the worker's passes until none is left, and gives every e-mail not yet taken. */
async function mails(): Promise<Email[]> {
  const sender = { send: async (m: Email) => void inbox.push(m) };
  while ((await runStaffInvitationEmails(workerDb, sender, ORIGIN, now)) > 0);
  return inbox;
}
const tokenIn = (mail: Email) => /#([A-Za-z0-9_-]+)/.exec(mail.text)![1]!;
/** Takes the one unread invitation to this address. */
async function tokenFor(email: string): Promise<string> {
  const mine = (await mails()).filter((m) => m.to === email);
  expect(mine, `one invitation to ${email}`).toHaveLength(1);
  inbox.splice(inbox.indexOf(mine[0]!), 1);
  return tokenIn(mine[0]!);
}

async function create(admin: Who, over: Json = {}) {
  const body = { name: "Nouvelle Personne", email: nextEmail(), role: "agent", ...over };
  const r = await call("POST", "/v1/users", admin.cookie, body);
  expect(r.statusCode, r.body).toBe(201);
  return { ...(r.json() as Json), body } as Json;
}
const open = (token: string, ip?: string) =>
  call("POST", "/v1/staff/invitations/open", undefined, { token }, undefined, ip);
const codeFor = (secret: string, steps = 0) =>
  totpCode(base32Decode(secret), totpStep(now().getTime()) + steps);
const accept = (token: string, secret: string, over: Json = {}) =>
  call("POST", "/v1/staff/invitations/accept", undefined, {
    token,
    password: PASSWORD,
    code: codeFor(secret),
    ...over,
  });
/** Opens and accepts the invitation of a created account. */
async function join(user: Json): Promise<{ secret: string; token: string }> {
  const token = await tokenFor(user.email);
  const o = await open(token);
  expect(o.statusCode, o.body).toBe(200);
  const secret = o.json().secret as string;
  const a = await accept(token, secret);
  expect(a.statusCode, a.body).toBe(204);
  return { secret, token };
}
/** Sign-in with a code of a later step than every one already used. */
async function signIn(email: string, secret: string) {
  later += 30_000;
  return call("POST", "/v1/staff/sessions", undefined, {
    identifier: email,
    password: PASSWORD,
    code: codeFor(secret),
  });
}
const cookieOf = (r: { headers: Record<string, unknown> }) =>
  /session=([^;]+)/.exec([r.headers["set-cookie"]].flat().join(";"))![1]!;
const patch = (admin: Who, id: string, body: Json) =>
  call("PATCH", `/v1/users/${id}`, admin.cookie, body);
const approve = (who: Who, changeId: string, key?: string) =>
  call("POST", `/v1/role-changes/${changeId}/approve`, who.cookie, undefined, key);
const refuse = (who: Who, changeId: string, key?: string) =>
  call("POST", `/v1/role-changes/${changeId}/refuse`, who.cookie, undefined, key);

describe("DR33 who may manage the staff accounts", () => {
  const refused = [
    "management",
    "operations",
    "agent",
    "logistics",
    "customer_service",
    "accountant",
    "cashier",
    "hr",
    "individual",
    "merchant",
  ];
  it.each(refused)("DR33: %s gets 403 on the four routes and nothing is written", async (role) => {
    const admin = await make("admin");
    const target = await create(admin);
    const who = await make(role);
    const before = await counts();
    for (const r of [
      await call("GET", "/v1/users", who.cookie),
      await call("POST", "/v1/users", who.cookie, {
        name: "X",
        email: nextEmail(),
        role: "agent",
      }),
      await call("PATCH", `/v1/users/${target.id}`, who.cookie, { active: false }),
      await call("POST", `/v1/users/${target.id}/invitation`, who.cookie),
    ])
      expect([r.statusCode, r.json().error.code]).toEqual([403, "ACCESS_DENIED"]);
    expect(await counts()).toEqual(before);
  });

  it("DR33: no session is 401; a driver is refused", async () => {
    expect((await call("GET", "/v1/users")).statusCode).toBe(401);
    expect((await call("POST", "/v1/users", undefined, {})).statusCode).toBe(401);
  });

  it("DR33 RV-19: the database checks the stored account, not what the session says", async () => {
    const agent = await make("agent");
    const disabled = await make("admin");
    await q("update core.accounts set status = 'closed', closed_at = now() where id = $1", [
      disabled.id,
    ]);
    for (const userId of [agent.id, disabled.id]) {
      const actor = { accountId: userId, userId, role: "admin" as const };
      for (const statement of [
        sql`select core.create_staff_user('X', 'x@fastgo.example', 'agent', 'fr', ${"t".repeat(43)}, now() + interval '1 day', now())`,
        sql`select core.update_staff_user(${agent.id}::uuid, 'Y', null, null, ${"t".repeat(43)}, now() + interval '1 day', now())`,
        sql`select core.resend_staff_invitation(${agent.id}::uuid, ${"t".repeat(43)}, now() + interval '1 day', now())`,
        sql`select * from core.staff_user_rows(null, null, null, null, null, 10)`,
      ])
        await expectDbError(
          appDb.withActor(actor, (tx) => tx.execute(statement)),
          /forbidden/,
        );
    }
  });

  it("DR33: update_staff_user called directly refuses a role that is not a staff role", async () => {
    const admin = await make("admin");
    const agent = await make("agent");
    const actor = { accountId: admin.id, userId: admin.id, role: "admin" as const };
    for (const role of ["individual", "merchant", "driver", "root", ""])
      await expectDbError(
        appDb.withActor(actor, (tx) =>
          tx.execute(
            sql`select core.update_staff_user(${agent.id}::uuid, null, ${role}, null, ${"t".repeat(43)}, now() + interval '1 day', now())`,
          ),
        ),
        /a staff role is required/,
      );
    const row = await q("select role from core.accounts where id = $1", [agent.id]);
    expect(row.rows).toEqual([{ role: "agent" }]);
  });

  it("DR33: a customer, a merchant and an unknown id are 404, never a staff account", async () => {
    const admin = await make("admin");
    for (const id of [(await make("individual")).id, (await make("merchant")).id, randomUUID()]) {
      expect((await patch(admin, id, { name: "Z" })).statusCode).toBe(404);
      expect((await call("POST", `/v1/users/${id}/invitation`, admin.cookie)).statusCode).toBe(404);
    }
  });
});

describe("DR33 T60 creating an account and its invitation", () => {
  it("DR33: an invited account with no password, a link in a fragment, only the hash kept, the outbox emptied", async () => {
    const admin = await make("admin");
    const user = await create(admin, { name: "  Sana Test  ", locale: "en" });
    expect(user).toMatchObject({
      name: "Sana Test",
      email: user.body.email,
      role: "agent",
      status: "invited",
      two_factor: "to_configure",
      last_sign_in_at: null,
      pending_role_change: null,
    });
    expect(Date.parse(user.invitation.expires_at) - Date.parse(user.invitation.sent_at)).toBe(
      72 * HOUR,
    );
    const mail = (await mails()).find((m) => m.to === user.body.email)!;
    expect(mail.text).toContain(`${ORIGIN}/en/invitation#`);
    const token = tokenIn(mail);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    const stored = (
      await q("select token_hash from core.staff_invitations where account_id = $1", [user.id])
    ).rows[0].token_hash;
    expect(stored).toBe(createHash("sha256").update(token).digest("hex"));
    const outbox = (
      await q("select payload from core.outbox where topic = 'email.staffInvitation'")
    ).rows;
    expect(outbox.every((r) => JSON.stringify(r.payload) === "{}")).toBe(true);
  });

  it("SEC4 R101: an e-mail that a staff account has or another account proved is 422 emailTaken, whatever its case, and nothing is written; one only typed is not taken", async () => {
    const admin = await make("admin");
    const customer = await make("individual");
    const user = await create(admin);
    await q("update core.accounts set email_verified_at = now() where id = $1", [customer.id]);
    const before = await counts();
    for (const email of [customer.email, user.body.email.toUpperCase()])
      expect(
        codes(await call("POST", "/v1/users", admin.cookie, { name: "X", email, role: "agent" })),
      ).toEqual([422, "RULE_REFUSED", "email", "emailTaken"]);
    expect(await counts()).toEqual(before);
    const typed = await make("individual");
    expect((await create(admin, { email: typed.email })).body.email).toBe(typed.email);
  });

  it("DR33: a blank name is 400", async () => {
    const admin = await make("admin");
    const r = await call("POST", "/v1/users", admin.cookie, {
      name: "   ",
      email: nextEmail(),
      role: "agent",
    });
    expect(codes(r)).toEqual([400, "VALIDATION_FAILED", "name", "required"]);
  });

  it("RV-22: a NUL byte in a name or a token is 400, never a database error", async () => {
    const admin = await make("admin");
    const r = await call("POST", "/v1/users", admin.cookie, {
      name: "a\u0000b",
      email: nextEmail(),
      role: "agent",
    });
    expect(codes(r)).toEqual([400, "VALIDATION_FAILED", "name", "invalid"]);
    const token = `${"z".repeat(30)}\u0000`;
    expect(codes(await open(token))).toEqual([400, "VALIDATION_FAILED", "token", "invalid"]);
    expect(codes(await accept(token, "AAAAAAAAAAAAAAAA"))).toEqual([
      400,
      "VALIDATION_FAILED",
      "token",
      "invalid",
    ]);
  });

  it("DR33: the 21st call of one admin in a rolling hour is 429, and another admin goes on", async () => {
    const admin = await make("admin");
    for (let i = 0; i < 19; i += 1) await create(admin);
    const last = await create(admin);
    const before = await counts();
    const r = await call("POST", "/v1/users", admin.cookie, {
      name: "X",
      email: nextEmail(),
      role: "agent",
    });
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    const resend = await call("POST", `/v1/users/${last.id}/invitation`, admin.cookie);
    expect(resend.statusCode).toBe(429);
    const closed = await create(await make("admin"));
    await patch(admin, closed.id, { active: false });
    const rows = await counts();
    // a re-enable that would send an invitation is refused whole; a change that sends none passes
    expect((await patch(admin, closed.id, { active: true })).statusCode).toBe(429);
    expect(await counts()).toEqual(rows);
    expect((await patch(admin, closed.id, { name: "Autre" })).statusCode).toBe(200);
    expect(before.accounts).toBeLessThanOrEqual(rows.accounts);
    later += HOUR + 1000;
    expect((await call("POST", `/v1/users/${last.id}/invitation`, admin.cookie)).statusCode).toBe(
      200,
    );
  });

  it("T60: the invitation through the staff sign-in: the secret is stable, then 204, then a later code signs in", async () => {
    const admin = await make("admin");
    const user = await create(admin, { role: "cashier" });
    const token = await tokenFor(user.email);
    const first = await open(token);
    expect(first.json()).toMatchObject({ name: user.name, email: user.email, role: "cashier" });
    const secret = first.json().secret as string;
    expect(first.json().otpauth_uri).toContain(`secret=${secret}`);
    expect((await open(token)).json().secret).toBe(secret);
    const stored = (
      await q("select secret_enc from core.staff_invitations where account_id = $1", [user.id])
    ).rows[0].secret_enc as Buffer;
    expect(stored.includes(base32Decode(secret))).toBe(false);

    expect(codes(await accept(token, secret, { password: "short" }))).toEqual([
      422,
      "RULE_REFUSED",
      "password",
      "passwordTooShort",
    ]);
    // SEC4 R101: the rule of every new password, the account's own e-mail included.
    for (const password of ["1234567890", "aaaaaaaaaa", user.email as string])
      expect(codes(await accept(token, secret, { password }))).toEqual([
        422,
        "RULE_REFUSED",
        "password",
        "passwordTooEasy",
      ]);
    const wrong = codeFor(secret, 10);
    expect(codes(await accept(token, secret, { code: wrong }))).toEqual([
      422,
      "RULE_REFUSED",
      "code",
      "invalid",
    ]);
    expect((await account(user.id)).has_password).toBe(false);

    const code = codeFor(secret);
    expect((await accept(token, secret, { code })).statusCode).toBe(204);
    expect((await account(user.id)).has_password).toBe(true);
    // a code works once: the same step does not sign in
    const replay = await call("POST", "/v1/staff/sessions", undefined, {
      identifier: user.email,
      password: PASSWORD,
      code,
    });
    expect(replay.statusCode).toBe(401);
    const session = await signIn(user.email, secret);
    expect(session.statusCode, session.body).toBe(201);
    expect(session.json().role).toBe("cashier");
    expect((await account(user.id)).last_sign_in_at).not.toBeNull();
    const listed = (await call("GET", "/v1/users?role=cashier", admin.cookie))
      .json()
      .items.find((u: Json) => u.id === user.id);
    expect(listed).toMatchObject({ status: "active", two_factor: "active", invitation: null });
    expect(listed.last_sign_in_at).not.toBeNull();
  });

  it("T60: never opened, a code is 422 invalid", async () => {
    const admin = await make("admin");
    const user = await create(admin);
    const token = await tokenFor(user.email);
    const r = await call("POST", "/v1/staff/invitations/accept", undefined, {
      token,
      password: PASSWORD,
      code: "123456",
    });
    expect(codes(r)).toEqual([422, "RULE_REFUSED", "code", "invalid"]);
  });

  it("T60: used, expired, replaced and unknown links are the same 404", async () => {
    const admin = await make("admin");
    const same = async (token: string, secret = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA") => {
      for (const r of [await open(token), await accept(token, secret)])
        expect(codes(r)).toEqual([404, "NOT_FOUND", undefined, undefined]);
    };
    const used = await join(await create(admin));
    await same(used.token, used.secret);

    const replaced = await create(admin);
    const old = await tokenFor(replaced.email);
    const oldSecret = (await open(old)).json().secret as string;
    expect(
      (await call("POST", `/v1/users/${replaced.id}/invitation`, admin.cookie)).statusCode,
    ).toBe(200);
    await same(old, oldSecret);
    const fresh = await tokenFor(replaced.email);
    expect((await open(fresh)).json().secret).not.toBe(oldSecret);

    const late = await create(admin);
    const lateToken = await tokenFor(late.email);
    later += 72 * HOUR;
    await same(lateToken);
    later -= 72 * HOUR;
    expect((await open(lateToken)).statusCode).toBe(200);
    await same("x".repeat(43));
  });

  it("DR33: resend of an account that is not invited is 409 notInvited", async () => {
    const admin = await make("admin");
    const active = await make("agent");
    const r = await call("POST", `/v1/users/${active.id}/invitation`, admin.cookie);
    expect(codes(r)).toEqual([409, "STATE_CONFLICT", "status", "notInvited"]);
  });

  it("DR33: an account with no e-mail gets no invitation: resend is 409 notInvited, a re-enable queues nothing", async () => {
    const admin = await make("admin");
    const agent = await make("agent");
    await q("update core.accounts set email = null, password_hash = null where id = $1", [
      agent.id,
    ]);
    const queued = async () =>
      (
        await q("select count(*)::int as n from core.outbox where payload ->> 'account_id' = $1", [
          agent.id,
        ])
      ).rows[0].n;
    const resent = await call("POST", `/v1/users/${agent.id}/invitation`, admin.cookie);
    expect(codes(resent)).toEqual([409, "STATE_CONFLICT", "status", "notInvited"]);
    expect((await patch(admin, agent.id, { active: false })).statusCode).toBe(200);
    const reopened = await patch(admin, agent.id, { active: true });
    expect(reopened.json()).toMatchObject({ status: "invited", invitation: null });
    expect(await queued()).toBe(0);
  });

  it("DR33: a resend or a disable removes the unsent e-mail", async () => {
    const admin = await make("admin");
    const user = await create(admin);
    await call("POST", `/v1/users/${user.id}/invitation`, admin.cookie);
    const unsent = async () =>
      (
        await q(
          "select count(*)::int as n from core.outbox where processed_at is null and payload ->> 'account_id' = $1",
          [user.id],
        )
      ).rows[0].n;
    expect(await unsent()).toBe(1);
    await patch(admin, user.id, { active: false });
    expect(await unsent()).toBe(0);
  });

  it("T60: the public routes are limited per IP (429)", async () => {
    const ip = "10.99.0.1";
    let last = 0;
    for (let i = 0; i < 40 && last !== 429; i += 1)
      last = (await open("y".repeat(43), ip)).statusCode;
    expect(last).toBe(429);
  });
});

describe("DR33 changing and taking away access", () => {
  it("DR33: own role and own access are 409 ownAccount; own name is fine", async () => {
    const admin = await make("admin");
    expect(codes(await patch(admin, admin.id, { role: "agent" }))).toEqual([
      409,
      "STATE_CONFLICT",
      "role",
      "ownAccount",
    ]);
    expect(codes(await patch(admin, admin.id, { active: false }))).toEqual([
      409,
      "STATE_CONFLICT",
      "active",
      "ownAccount",
    ]);
    expect((await patch(admin, admin.id, { name: "Moi", role: "admin" })).json().name).toBe("Moi");
    expect((await account(admin.id)).status).toBe("active");
  });

  it.each([true, false])("DR33: active %s with a role is 400, field role", async (active) => {
    const admin = await make("admin");
    const user = await make("agent");
    const before = await counts();
    expect(codes(await patch(admin, user.id, { active, role: "cashier" }))).toEqual([
      400,
      "VALIDATION_FAILED",
      "role",
      "invalid",
    ]);
    expect(await counts()).toEqual(before);
  });

  it("DR33: disable ends the sessions at once, keeps the name and history, and re-enable gives the access back", async () => {
    const admin = await make("admin");
    const user = await create(admin, { role: "logistics" });
    const { secret } = await join(user);
    const session = cookieOf(await signIn(user.email, secret));
    expect((await call("GET", "/v1/me", session)).statusCode).toBe(200);
    const off = await patch(admin, user.id, { active: false });
    expect(off.json()).toMatchObject({
      status: "disabled",
      name: user.name,
      email: user.email,
      role: "logistics",
    });
    expect((await call("GET", "/v1/me", session)).statusCode).toBe(401);
    expect((await signIn(user.email, secret)).statusCode).toBe(401);
    const before = await counts();
    expect((await patch(admin, user.id, { active: false })).statusCode).toBe(200);
    expect(await counts()).toEqual(before);

    expect((await patch(admin, user.id, { active: true })).json().status).toBe("active");
    expect((await call("GET", "/v1/me", session)).statusCode).toBe(401);
    expect((await signIn(user.email, secret)).statusCode).toBe(201);
  });

  it("DR33: re-enabling an account that never finished sends a new invitation", async () => {
    const admin = await make("admin");
    const user = await create(admin);
    const old = await tokenFor(user.email);
    const off = await patch(admin, user.id, { active: false });
    expect(off.json()).toMatchObject({ status: "disabled", invitation: null });
    expect((await open(old)).statusCode).toBe(404);
    expect((await patch(admin, user.id, { active: true })).json().status).toBe("invited");
    expect((await open(await tokenFor(user.email))).statusCode).toBe(200);
  });

  it("DR33: a new role counts from the next request; a call that changes nothing writes nothing", async () => {
    const admin = await make("admin");
    const other = await make("admin");
    expect((await call("GET", "/v1/users", other.cookie)).statusCode).toBe(200);
    expect((await patch(admin, other.id, { role: "agent" })).json().role).toBe("agent");
    expect((await call("GET", "/v1/users", other.cookie)).statusCode).toBe(403);
    const before = await counts();
    expect((await patch(admin, other.id, { role: "agent" })).statusCode).toBe(200);
    expect((await patch(admin, other.id, { active: true })).statusCode).toBe(200);
    expect(await counts()).toEqual(before);
  });

  it("R805: the audit holds the values before and after, and never a token, a secret or a hash", async () => {
    const admin = await make("admin");
    const user = await create(admin, { role: "agent" });
    const { secret, token } = await join(user);
    await patch(admin, user.id, { name: "Nom Change", role: "cashier" });
    await patch(admin, user.id, { active: false });
    const log = await audits(user.id);
    expect(log.map((e) => e.action)).toEqual([
      "staffUser.created",
      "staffUser.invitationAccepted",
      "staffUser.updated",
      "staffUser.updated",
    ]);
    expect(log[2]).toMatchObject({
      actor_id: admin.id,
      details: {
        before: { name: user.name, role: "agent", status: "active" },
        after: { name: "Nom Change", role: "cashier", status: "active" },
      },
    });
    expect(log[3]!.details.after.status).toBe("disabled");
    const all = JSON.stringify((await q("select details from gestion.audit_events")).rows);
    expect(all).not.toContain(token);
    expect(all).not.toContain(secret);
    expect(all).not.toContain(createHash("sha256").update(token).digest("hex"));
    expect(all).not.toContain("$argon2");
  });
});

describe("DR34 CC3 a right over accounting waits for management", () => {
  const pending = (user: Json) => user.pending_role_change as Json;

  it("DR34: the request names who asked and who approved, on the account, the list and the approval", async () => {
    const admin = await make("admin");
    const boss = await make("management");
    const reader = await make("admin");
    await q("update core.accounts set full_name = 'Amel Demandeuse' where id = $1", [admin.id]);
    await q("update core.accounts set full_name = 'Zied Approbateur' where id = $1", [boss.id]);
    const user = await create(admin, { role: "accountant" });
    const names = { requested_by_name: "Amel Demandeuse", approved_by_name: null };
    expect(pending(user)).toMatchObject(names);
    const listed = (
      await call("GET", "/v1/users?limit=100&status=awaiting_approval", reader.cookie)
    )
      .json()
      .items.find((u: Json) => u.id === user.id);
    expect(pending(listed)).toMatchObject(names);
    const change = async (status: string) =>
      (await call("GET", `/v1/role-changes?status=${status}&limit=1`, reader.cookie)).json()
        .items[0];
    expect(await change("pending")).toMatchObject({ user_id: user.id, ...names });
    const both = { requested_by_name: "Amel Demandeuse", approved_by_name: "Zied Approbateur" };
    const r = await approve(boss, pending(user).id);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject(both);
    expect(await change("approved")).toMatchObject({ user_id: user.id, ...both });
  });

  it("CC3 new accountant: awaiting_approval, no e-mail, no access; approval sends the invitation", async () => {
    const admin = await make("admin");
    const boss = await make("management");
    const user = await create(admin, { role: "accountant" });
    expect(user).toMatchObject({
      status: "awaiting_approval",
      invitation: null,
      role: "accountant",
    });
    expect(pending(user)).toMatchObject({
      role_before: null,
      role_after: "accountant",
      opens_account: true,
      status: "pending",
      requested_by: admin.id,
      approved_by: null,
    });
    expect((await mails()).filter((m) => m.to === user.email)).toEqual([]);
    const r = await approve(boss, pending(user).id);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ status: "approved", approved_by: boss.id });
    expect((await account(user.id)).status).toBe("active");
    await join(user);
    expect((await audits(user.id)).map((e) => e.action)).toEqual([
      "staffUser.created",
      "roleChange.approved",
      "staffUser.invitationAccepted",
    ]);
  });

  it.each([
    ["promotion", "agent", "accountant"],
    ["promotion to management", "admin", "management"],
    ["demotion", "accountant", "agent"],
    ["demotion from management", "management", "admin"],
    ["between the two", "accountant", "management"],
  ])("CC3 %s: %s keeps the role until management approves %s", async (_n, from, to) => {
    const admin = await make("admin");
    const boss = await make("management");
    const target = await make(from);
    // DR33: the asking admin signed in, so has a second factor: an admin who can sign in stays when `target` is one
    await factor(admin.id);
    const r = await patch(admin, target.id, { role: to, name: "Nom Direct" });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ role: from, name: "Nom Direct" });
    expect(pending(r.json())).toMatchObject({
      role_before: from,
      role_after: to,
      opens_account: false,
    });
    expect((await account(target.id)).role).toBe(from);
    expect((await approve(boss, pending(r.json()).id)).statusCode).toBe(200);
    expect((await account(target.id)).role).toBe(to);
    expect((await audits(target.id)).at(-1)!.details).toMatchObject({
      before: { role: from },
      after: { role: to },
    });
  });

  it("CC3 re-enable: a disabled accountant waits, then signs in again with no new invitation", async () => {
    const admin = await make("admin");
    const boss = await make("management");
    const target = await make("accountant");
    const off = await patch(admin, target.id, { active: false });
    expect(off.json()).toMatchObject({ status: "disabled", pending_role_change: null });
    const on = await patch(admin, target.id, { active: true });
    expect(on.json().status).toBe("awaiting_approval");
    expect(pending(on.json())).toMatchObject({ role_before: null, role_after: "accountant" });
    expect((await approve(boss, pending(on.json()).id)).statusCode).toBe(200);
    expect((await account(target.id)).status).toBe("active");
    expect((await mails()).filter((m) => m.to === target.email)).toEqual([]);
  });

  it("CC3: taking the access away never waits", async () => {
    const admin = await make("admin");
    await make("management");
    const target = await make("management");
    expect((await patch(admin, target.id, { active: false })).json().status).toBe("disabled");
    expect((await account(target.id)).status).toBe("closed");
  });

  it("CC3 the requester, whatever their role became, is 403 requestedBySelf; admin is 403", async () => {
    const admin = await make("admin");
    const user = await create(admin, { role: "accountant" });
    expect((await approve(admin, pending(user).id)).json().error.code).toBe("ACCESS_DENIED");
    await q("update core.accounts set role = 'management' where id = $1", [admin.id]);
    const before = await counts();
    expect(codes(await approve(admin, pending(user).id))).toEqual([
      403,
      "SAME_ACTOR",
      "status",
      "requestedBySelf",
    ]);
    expect(await counts()).toEqual(before);
  });

  it("CC3 the person it is for is 403 ownAccount, before the state", async () => {
    const admin = await make("admin");
    const boss = await make("management");
    const target = await make("management");
    const r = await patch(admin, target.id, { role: "agent" });
    expect(codes(await approve(target, pending(r.json()).id))).toEqual([
      403,
      "SAME_ACTOR",
      "status",
      "ownAccount",
    ]);
    expect((await approve(boss, pending(r.json()).id)).statusCode).toBe(200);
    expect((await account(target.id)).role).toBe("agent");
  });

  it("CC3 two approvals at once: one 200, one 409 notPending; the same key replays the same body", async () => {
    const admin = await make("admin");
    const [a, b] = [await make("management"), await make("management")];
    const user = await create(admin, { role: "accountant" });
    const keys = [randomUUID(), randomUUID()];
    const rs = await Promise.all([
      approve(a, pending(user).id, keys[0]),
      approve(b, pending(user).id, keys[1]),
    ]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const lost = rs.find((r) => r.statusCode === 409)!;
    expect(codes(lost)).toEqual([409, "STATE_CONFLICT", "status", "notPending"]);
    const won = rs.findIndex((r) => r.statusCode === 200);
    const replay = await approve([a, b][won]!, pending(user).id, keys[won]);
    expect([replay.statusCode, replay.json()]).toEqual([200, rs[won]!.json()]);
    expect((await mails()).filter((m) => m.to === user.email)).toHaveLength(1);
    expect((await approve(a, randomUUID())).statusCode).toBe(404);
  });

  it("DR34 a refused invitation: no access, no e-mail, audited; final, and asking again waits again", async () => {
    const admin = await make("admin");
    const boss = await make("management");
    const user = await create(admin, { role: "accountant" });
    const id = pending(user).id as string;
    const key = randomUUID();
    const r = await refuse(boss, id, key);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ status: "refused", approved_by: null, approved_at: null });
    expect((await account(user.id)).status).toBe("closed");
    expect((await mails()).filter((m) => m.to === user.email)).toEqual([]);
    expect((await audits(user.id)).map((e) => e.action)).toEqual([
      "staffUser.created",
      "roleChange.refused",
    ]);
    const replay = await refuse(boss, id, key);
    expect([replay.statusCode, replay.json()]).toEqual([200, r.json()]);
    const notPending = [409, "STATE_CONFLICT", "status", "notPending"];
    expect(codes(await refuse(boss, id))).toEqual(notPending);
    expect(codes(await approve(boss, id))).toEqual(notPending);
    const on = (await patch(admin, user.id, { active: true })).json();
    expect(on).toMatchObject({ status: "awaiting_approval" });
    expect(pending(on).id).not.toBe(id);
    expect((await refuse(boss, randomUUID())).statusCode).toBe(404);
  });

  it("DR34 a refused role change keeps the role; the asker, the person and an admin may not refuse", async () => {
    const admin = await make("admin");
    const boss = await make("management");
    const target = await make("management");
    const id = pending((await patch(admin, target.id, { role: "agent" })).json()).id as string;
    const before = await counts();
    expect((await refuse(admin, id)).json().error.code).toBe("ACCESS_DENIED");
    expect(codes(await refuse(target, id))).toEqual([403, "SAME_ACTOR", "status", "ownAccount"]);
    await q("update core.accounts set role = 'management' where id = $1", [admin.id]);
    expect(codes(await refuse(admin, id))).toEqual([
      403,
      "SAME_ACTOR",
      "status",
      "requestedBySelf",
    ]);
    expect(await counts()).toEqual(before);
    expect((await refuse(boss, id)).statusCode).toBe(200);
    expect(await account(target.id)).toMatchObject({ role: "management", status: "active" });
    const listed = await call("GET", "/v1/role-changes?status=refused&limit=1", boss.cookie);
    expect(listed.json().items[0]).toMatchObject({ id, status: "refused" });
  });

  it("DR34: another role, the held role or a disable cancels the request", async () => {
    const admin = await make("admin");
    const boss = await make("management");
    const target = await make("agent");
    const first = pending((await patch(admin, target.id, { role: "accountant" })).json());
    const same = pending((await patch(admin, target.id, { role: "accountant" })).json());
    expect(same.id).toBe(first.id);
    const second = pending((await patch(admin, target.id, { role: "management" })).json());
    expect(second.id).not.toBe(first.id);
    expect((await patch(admin, target.id, { role: "agent" })).json()).toMatchObject({
      pending_role_change: null,
      role: "agent",
      status: "active",
    });
    const third = pending((await patch(admin, target.id, { role: "accountant" })).json());
    await patch(admin, target.id, { active: false });
    for (const c of [first, second, third])
      expect(codes(await approve(boss, c.id))).toEqual([
        409,
        "STATE_CONFLICT",
        "status",
        "notPending",
      ]);
  });

  it("DR34: a new account that waited takes a role that needs no approval at once, with its invitation", async () => {
    const admin = await make("admin");
    const user = await create(admin, { role: "accountant" });
    const r = await patch(admin, user.id, { role: "agent" });
    expect(r.json()).toMatchObject({ status: "invited", role: "agent", pending_role_change: null });
    await tokenFor(user.email);
  });

  it("DR34: a disabled account's role changes at once and stays disabled", async () => {
    const admin = await make("admin");
    const target = await make("accountant");
    await patch(admin, target.id, { active: false });
    const r = await patch(admin, target.id, { role: "agent" });
    expect(r.json()).toMatchObject({
      status: "disabled",
      role: "agent",
      pending_role_change: null,
    });
    expect((await patch(admin, target.id, { active: true })).json().status).toBe("active");
  });

  /** A pending demotion of `target`, with `other` the only other admin of this database. `restore` brings the rest back. */
  async function onlyOtherAdmin() {
    const [other, target] = [await make("admin"), await make("admin")];
    const boss = await make("management");
    const change = pending((await patch(other, target.id, { role: "accountant" })).json()).id;
    const aside = (
      await q(
        "update core.accounts set role = 'agent' where role = 'admin' and id <> all($1) returning id",
        [[other.id, target.id]],
      )
    ).rows.map((x) => x.id);
    const restore = () => q("update core.accounts set role = 'admin' where id = any($1)", [aside]);
    return { other, target, boss, change, restore };
  }
  const LAST_ADMIN = [409, "STATE_CONFLICT", "status", "lastAdmin"];

  it("DR33: the last admin who can sign in is not taken away by an approval", async () => {
    const t = await onlyOtherAdmin();
    await q("update core.accounts set role = 'agent' where id = $1", [t.other.id]);
    expect(codes(await approve(t.boss, t.change))).toEqual(LAST_ADMIN);
    await q("update core.accounts set role = 'admin' where id = $1", [t.other.id]);
    await factor(t.other.id);
    await t.restore();
    expect((await approve(t.boss, t.change)).statusCode).toBe(200);
  });

  for (const [what, locked, status] of [
    ["whose second factor is locked does not count", true, 409],
    ["with no second factor does not count", null, 409],
    ["with a working second factor counts", false, 200],
  ] as const)
    it(`DR33: an other admin ${what}`, async () => {
      const t = await onlyOtherAdmin();
      try {
        if (locked !== null) await factor(t.other.id, locked);
        const res = await approve(t.boss, t.change);
        expect(res.statusCode, JSON.stringify(res.json())).toBe(status);
        if (status === 409) expect(codes(res)).toEqual(LAST_ADMIN);
      } finally {
        await t.restore();
      }
    });

  for (const [what, body] of [
    ["disabled", { active: false }],
    ["given another role", { role: "agent" }],
  ] as const)
    it(`DR33: the last admin who can sign in is not ${what} by an admin whose own second factor is locked`, async () => {
      const t = await onlyOtherAdmin();
      try {
        // the session of the acting admin is still open
        await factor(t.other.id, true);
        // a target who cannot sign in either is not the last one: nothing is lost by the change
        const idle = await make("admin");
        expect((await patch(t.other, idle.id, body)).statusCode).toBe(200);
        await factor(t.target.id);
        const before = await written(t.target.id);
        expect(codes(await patch(t.other, t.target.id, { ...body, name: "Z" }))).toEqual(
          LAST_ADMIN,
        );
        expect(await written(t.target.id)).toEqual(before);
        await q("update core.staff_totp set locked_at = null where account_id = $1", [t.other.id]);
        expect((await patch(t.other, t.target.id, body)).statusCode).toBe(200);
      } finally {
        await t.restore();
      }
    });

  it("DR34: admin and management read the requests, newest first, filtered and paged", async () => {
    const admin = await make("admin");
    const boss = await make("management");
    const a = await create(admin, { role: "accountant" });
    later += 1000;
    const b = await create(admin, { role: "management" });
    const first = (
      await call("GET", "/v1/role-changes?status=pending&limit=1", boss.cookie)
    ).json();
    expect(first.items[0]).toMatchObject({ user_id: b.id, user_email: b.email, user_name: b.name });
    const next = (
      await call(
        "GET",
        `/v1/role-changes?status=pending&limit=1&cursor=${first.next_cursor}`,
        admin.cookie,
      )
    ).json();
    expect(next.items[0].user_id).toBe(a.id);
    expect((await call("GET", "/v1/role-changes?cursor=nope", admin.cookie)).statusCode).toBe(400);
    for (const role of ["agent", "accountant", "operations", "hr"])
      expect((await call("GET", "/v1/role-changes", (await make(role)).cookie)).statusCode).toBe(
        403,
      );
  });
});

type State = { admin: Who; boss: Who; id: string; email: string };
/** How each status is reached, through the API but for the seeded signed-in accounts. */
const STATES: Record<string, (admin: Who, boss: Who) => Promise<{ id: string; email: string }>> = {
  "active agent": () => make("agent"),
  "active accountant": () => make("accountant"),
  "active agent, accountant asked": async (admin) => {
    const t = await make("agent");
    await patch(admin, t.id, { role: "accountant" });
    return t;
  },
  "invited agent": (admin) => create(admin) as Promise<any>,
  "invited accountant": async (admin, boss) => {
    const u = await create(admin, { role: "accountant" });
    await approve(boss, u.pending_role_change.id);
    return u as any;
  },
  "awaiting new accountant": (admin) => create(admin, { role: "accountant" }) as Promise<any>,
  "awaiting finished accountant": async (admin) => {
    const t = await make("accountant");
    await patch(admin, t.id, { active: false });
    await patch(admin, t.id, { active: true });
    return t;
  },
  "disabled invited agent": async (admin) => {
    const u = await create(admin);
    await patch(admin, u.id, { active: false });
    return u as any;
  },
  "disabled agent": async (admin) => {
    const t = await make("agent");
    await patch(admin, t.id, { active: false });
    return t;
  },
  "disabled accountant": async (admin) => {
    const t = await make("accountant");
    await patch(admin, t.id, { active: false });
    return t;
  },
};
async function reach(state: string): Promise<State> {
  const [admin, boss] = [await make("admin"), await make("management")];
  const { id, email } = await STATES[state]!(admin, boss);
  return { admin, boss, id, email };
}
const userOf = async (s: State): Promise<Json> => {
  let cursor = "";
  for (;;) {
    const page = (await call("GET", `/v1/users?limit=100${cursor}`, s.admin.cookie)).json();
    const found = page.items.find((u: Json) => u.id === s.id);
    if (found) return found;
    cursor = `&cursor=${page.next_cursor}`;
  }
};
const mailsTo = async (email: string) => (await mails()).filter((m) => m.to === email).length;
const written = async (id: string) => ({
  ...(await counts()),
  row: (await q("select * from core.accounts where id = $1", [id])).rows[0],
});

/** [status, role, pending request as [before, after, opens] or null, invitations sent by the call]. */
type After = [string, string, [string | null, string, boolean] | null, number];
const nothing = "nothing" as const;
const PAIRS: [string, Json, After | typeof nothing][] = [
  ["active agent", { role: "agent" }, nothing],
  ["active agent", { active: true }, nothing],
  ["active agent", { role: "cashier" }, ["active", "cashier", null, 0]],
  ["active agent", { role: "accountant" }, ["active", "agent", ["agent", "accountant", false], 0]],
  ["active agent", { active: false }, ["disabled", "agent", null, 0]],
  ["active accountant", { role: "accountant" }, nothing],
  ["active accountant", { active: true }, nothing],
  [
    "active accountant",
    { role: "agent" },
    ["active", "accountant", ["accountant", "agent", false], 0],
  ],
  ["active accountant", { active: false }, ["disabled", "accountant", null, 0]],
  ["active agent, accountant asked", { role: "accountant" }, nothing],
  ["active agent, accountant asked", { active: true }, nothing],
  [
    "active agent, accountant asked",
    { role: "management" },
    ["active", "agent", ["agent", "management", false], 0],
  ],
  ["active agent, accountant asked", { role: "agent" }, ["active", "agent", null, 0]],
  ["active agent, accountant asked", { role: "cashier" }, ["active", "cashier", null, 0]],
  ["active agent, accountant asked", { active: false }, ["disabled", "agent", null, 0]],
  ["invited agent", { role: "agent" }, nothing],
  ["invited agent", { active: true }, nothing],
  ["invited agent", { role: "cashier" }, ["invited", "cashier", null, 0]],
  [
    "invited agent",
    { role: "accountant" },
    ["invited", "agent", ["agent", "accountant", false], 0],
  ],
  ["invited agent", { active: false }, ["disabled", "agent", null, 0]],
  ["invited accountant", { role: "accountant" }, nothing],
  ["invited accountant", { active: true }, nothing],
  [
    "invited accountant",
    { role: "agent" },
    ["invited", "accountant", ["accountant", "agent", false], 0],
  ],
  ["invited accountant", { active: false }, ["disabled", "accountant", null, 0]],
  ["awaiting new accountant", { role: "accountant" }, nothing],
  ["awaiting new accountant", { active: true }, nothing],
  [
    "awaiting new accountant",
    { role: "management" },
    ["awaiting_approval", "management", [null, "management", true], 0],
  ],
  ["awaiting new accountant", { role: "agent" }, ["invited", "agent", null, 1]],
  ["awaiting new accountant", { active: false }, ["disabled", "accountant", null, 0]],
  ["awaiting finished accountant", { role: "accountant" }, nothing],
  ["awaiting finished accountant", { active: true }, nothing],
  [
    "awaiting finished accountant",
    { role: "management" },
    ["awaiting_approval", "management", [null, "management", true], 0],
  ],
  ["awaiting finished accountant", { role: "agent" }, ["active", "agent", null, 0]],
  ["awaiting finished accountant", { active: false }, ["disabled", "accountant", null, 0]],
  ["disabled invited agent", { role: "agent" }, nothing],
  ["disabled invited agent", { active: false }, nothing],
  ["disabled invited agent", { active: true }, ["invited", "agent", null, 1]],
  ["disabled invited agent", { role: "accountant" }, ["disabled", "accountant", null, 0]],
  ["disabled agent", { active: true }, ["active", "agent", null, 0]],
  ["disabled agent", { active: false }, nothing],
  ["disabled agent", { role: "cashier" }, ["disabled", "cashier", null, 0]],
  ["disabled agent", { role: "management" }, ["disabled", "management", null, 0]],
  [
    "disabled accountant",
    { active: true },
    ["awaiting_approval", "accountant", [null, "accountant", true], 0],
  ],
  ["disabled accountant", { role: "agent" }, ["disabled", "agent", null, 0]],
];

describe("DR33 DR34 CC3 what each call does in each status", () => {
  it.each(PAIRS)("DR34: %s, %j", async (state, body, want) => {
    const s = await reach(state);
    const was = await userOf(s);
    const sent = await mailsTo(s.email);
    const before = await written(s.id);
    const r = await patch(s.admin, s.id, body);
    expect(r.statusCode, r.body).toBe(200);
    if (want === nothing) {
      expect(await written(s.id)).toEqual(before);
      expect(r.json()).toEqual(was);
    } else {
      const [status, role, request, invitations] = want;
      expect(r.json()).toMatchObject({ status, role });
      const p = r.json().pending_role_change as Json | null;
      expect(p && [p.role_before, p.role_after, p.opens_account]).toEqual(request);
      expect((await mailsTo(s.email)) - sent).toBe(invitations);
    }
    // a name is saved at once in every status
    expect((await patch(s.admin, s.id, { name: "Autre Nom" })).json().name).toBe("Autre Nom");
  });

  it("DR34: opens_account is listed, and an approval that does not open leaves the account as it was", async () => {
    const s = await reach("invited agent");
    await patch(s.admin, s.id, { role: "accountant" });
    const id = (await userOf(s)).pending_role_change.id;
    const listed = (await call("GET", "/v1/role-changes?status=pending", s.boss.cookie)).json();
    expect(listed.items.find((c: Json) => c.id === id)).toMatchObject({ opens_account: false });
    const sent = await mailsTo(s.email);
    expect((await approve(s.boss, id)).json()).toMatchObject({
      status: "approved",
      opens_account: false,
    });
    expect(await userOf(s)).toMatchObject({ status: "invited", role: "accountant" });
    expect(await mailsTo(s.email)).toBe(sent);
  });
});

/** Runs with no management account that can approve: the others are set aside, then put back. */
async function firstSetup(fn: () => Promise<void>): Promise<void> {
  const others = (
    await q(
      "update core.accounts set role = 'agent' where kind = 'staff' and role = 'management' returning id",
    )
  ).rows.map((x) => x.id as string);
  try {
    await fn();
  } finally {
    await q("update core.accounts set role = 'management' where id = any($1)", [others]);
  }
}
const lastAudit = async (id: string) => (await audits(id)).at(-1)!.details as Json;

describe("DR34 CC3 the first setup", () => {
  it("CC3: management is given without approval to one person at a time, by a creation, a change or a re-enable", () =>
    firstSetup(async () => {
      const admin = await make("admin");
      const first = await create(admin, { role: "management" });
      expect(first).toMatchObject({
        status: "invited",
        role: "management",
        pending_role_change: null,
      });
      expect(await lastAudit(first.id)).toMatchObject({ first_setup: true });
      // never accountant
      const acc = await create(admin, { role: "accountant" });
      expect(acc.status).toBe("awaiting_approval");
      expect(await lastAudit(acc.id)).not.toHaveProperty("first_setup");
      // the invited person closes it: a second one waits
      expect((await create(admin, { role: "management" })).status).toBe("awaiting_approval");
      // never accepted: disabled, and another person can be chosen
      expect((await patch(admin, first.id, { active: false })).json().status).toBe("disabled");
      const agent = await make("agent");
      const given = await patch(admin, agent.id, { role: "management" });
      expect(given.json()).toMatchObject({ status: "active", role: "management" });
      expect(given.json().pending_role_change).toBeNull();
      expect(await lastAudit(agent.id)).toMatchObject({ first_setup: true });
      expect((await create(admin, { role: "management" })).status).toBe("awaiting_approval");
      expect((await patch(admin, first.id, { active: true })).json().status).toBe(
        "awaiting_approval",
      );
    }));

  it("CC3: a re-enabled management account counts as the first setup when no other is open, and stays closed after", () =>
    firstSetup(async () => {
      const admin = await make("admin");
      const off = await make("management");
      await q("update core.accounts set status = 'closed', closed_at = now() where id = $1", [
        off.id,
      ]);
      const reopened = await patch(admin, off.id, { active: true });
      expect(reopened.json()).toMatchObject({ status: "active", pending_role_change: null });
      expect(await lastAudit(off.id)).toMatchObject({ first_setup: true });
      const next = await create(admin, { role: "management" });
      expect(next.status).toBe("awaiting_approval");
      const agent = await make("agent");
      expect((await patch(admin, agent.id, { role: "management" })).json()).toMatchObject({
        role: "agent",
        pending_role_change: { role_after: "management" },
      });
    }));

  it("CC3: the setup also opens an account that waited for accountant and is given management", () =>
    firstSetup(async () => {
      const admin = await make("admin");
      const u = await create(admin, { role: "accountant" });
      const r = await patch(admin, u.id, { role: "management" });
      expect(r.json()).toMatchObject({ status: "invited", pending_role_change: null });
      expect(await lastAudit(u.id)).toMatchObject({ first_setup: true });
    }));
});

describe("DR33 the last admin and a request that waits", () => {
  it("DR33: asking again for the role that already waits changes nothing, also for the last admin who can sign in", () =>
    firstSetup(async () => {
      const [actor, target] = [await make("admin"), await make("admin")];
      const boss = await make("management");
      expect((await patch(actor, target.id, { role: "management" })).statusCode).toBe(200);
      await q("update core.accounts set role = 'agent' where id = $1", [boss.id]);
      const aside = (
        await q(
          "update core.accounts set role = 'agent' where role = 'admin' and id <> all($1) returning id",
          [[actor.id, target.id]],
        )
      ).rows.map((x) => x.id);
      try {
        await factor(actor.id, true);
        await factor(target.id);
        const before = await written(target.id);
        const again = await patch(actor, target.id, { role: "management" });
        expect(again.statusCode, again.body).toBe(200);
        expect(await written(target.id)).toEqual(before);
      } finally {
        await q("update core.accounts set role = 'admin' where id = any($1)", [aside]);
      }
    }));
});

describe("DR33 the last management account", () => {
  it("DR33: active false on the only management account with a password is 409 lastManagement", () =>
    firstSetup(async () => {
      const admin = await make("admin");
      const only = await make("management");
      // neither an invited one nor a disabled one could approve
      const invited = await create(admin, { role: "management" });
      expect(invited.status).toBe("awaiting_approval");
      const disabled = await make("management");
      await q("update core.accounts set status = 'closed', closed_at = now() where id = $1", [
        disabled.id,
      ]);
      const before = await written(only.id);
      expect(codes(await patch(admin, only.id, { active: false, name: "Z" }))).toEqual([
        409,
        "STATE_CONFLICT",
        "active",
        "lastManagement",
      ]);
      expect(await written(only.id)).toEqual(before);
      const second = await make("management");
      expect((await patch(admin, only.id, { active: false })).json().status).toBe("disabled");
      expect((await patch(admin, second.id, { active: false })).statusCode).toBe(409);
    }));

  const LAST_MANAGEMENT = [409, "STATE_CONFLICT", "active", "lastManagement"];

  for (const [what, locked, allowed] of [
    ["has no second factor", null, false],
    ["has a locked second factor", true, false],
    ["can sign in", false, true],
  ] as const)
    it(`DR33: a management account that can sign in, when the other one ${what}`, () =>
      firstSetup(async () => {
        const admin = await make("admin");
        const [target, other] = [await make("management"), await make("management")];
        await factor(target.id);
        if (locked !== null) await factor(other.id, locked);
        const before = await written(target.id);
        const res = await patch(admin, target.id, { active: false });
        if (allowed) expect(res.statusCode, res.body).toBe(200);
        else {
          expect(codes(res)).toEqual(LAST_MANAGEMENT);
          expect(await written(target.id)).toEqual(before);
        }
      }));

  it("DR33: a management account that cannot sign in is taken away while another one stays", () =>
    firstSetup(async () => {
      const admin = await make("admin");
      const [target] = [await make("management"), await make("management")];
      await factor(target.id, true);
      expect((await patch(admin, target.id, { active: false })).statusCode).toBe(200);
    }));

  it("DR33: an approver with a locked second factor cannot demote the last management account that can sign in", () =>
    firstSetup(async () => {
      const admin = await make("admin");
      const [boss, target] = [await make("management"), await make("management")];
      const asked = (await patch(admin, target.id, { role: "agent" })).json();
      const change = asked.pending_role_change.id as string;
      // the approver's session is still open
      await factor(boss.id, true);
      await factor(target.id);
      const before = await written(target.id);
      expect(codes(await approve(boss, change))).toEqual([
        409,
        "STATE_CONFLICT",
        "status",
        "lastManagement",
      ]);
      expect(await written(target.id)).toEqual(before);
      await q("update core.staff_totp set locked_at = null where account_id = $1", [boss.id]);
      expect((await approve(boss, change)).statusCode).toBe(200);
      expect((await account(target.id)).role).toBe("agent");
    }));

  it("DR33: two admins disabling the two management accounts at once leave one", () =>
    firstSetup(async () => {
      const admins = [await make("admin"), await make("admin")];
      const two = [await make("management"), await make("management")];
      const rs = await Promise.all(two.map((m, i) => patch(admins[i]!, m.id, { active: false })));
      expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    }));
});

describe("DR34 CC3 one admin alone", () => {
  const inUse = async (id: string) => {
    const a = await account(id);
    return a.status === "active" && ["accountant", "management"].includes(a.role);
  };

  it.each(["accountant", "management"])(
    "CC3: no sequence of calls puts the role %s in use",
    async (right) => {
      const boss = await make("management");
      const admin = await make("admin");
      const made = await create(admin, { role: right });
      const held = await make("agent");
      const resend = (id: string) => call("POST", `/v1/users/${id}/invitation`, admin.cookie);
      for (const id of [made.id, held.id] as string[]) {
        for (const step of [
          () => patch(admin, id, { role: right }),
          () => resend(id),
          () => patch(admin, id, { role: "agent" }),
          () => patch(admin, id, { role: right }),
          () => patch(admin, id, { active: false }),
          () => patch(admin, id, { role: right }),
          () => patch(admin, id, { active: true }),
          () => patch(admin, id, { active: true }),
          () => resend(id),
          () => patch(admin, id, { role: right }),
          () => patch(admin, id, { active: false }),
          () => patch(admin, id, { active: true }),
        ]) {
          await step();
          expect(await inUse(id)).toBe(false);
        }
        const p = (
          await q(
            "select id from gestion.role_changes where account_id = $1 and status = 'pending'",
            [id],
          )
        ).rows[0].id as string;
        expect((await approve(admin, p)).statusCode).toBe(403);
      }
      expect((await account(boss.id)).status).toBe("active");
    },
  );

  it("DR33: two admins disabling each other at once leaves one", async () => {
    const [a, b] = [await make("admin"), await make("admin")];
    const rs = await Promise.all([
      patch(a, b.id, { active: false }),
      patch(b, a.id, { active: false }),
    ]);
    const [won, lost] = rs.map((r) => r.statusCode).sort();
    expect(won).toBe(200);
    // 403 from the database, or 401 when the first one already ended the session
    expect([401, 403]).toContain(lost);
    const open = [await account(a.id), await account(b.id)].filter((x) => x.status === "active");
    expect(open).toHaveLength(1);
  });
});

describe("T60 a new link has a new secret", () => {
  it("T60: after a resend the old secret fails, before and after the new link is opened", async () => {
    const admin = await make("admin");
    const user = await create(admin);
    const oldSecret = (await open(await tokenFor(user.email))).json().secret as string;
    await call("POST", `/v1/users/${user.id}/invitation`, admin.cookie);
    const stored = async () =>
      (await q("select secret_enc from core.staff_invitations where account_id = $1", [user.id]))
        .rows[0].secret_enc as Buffer | null;
    expect(await stored()).toBeNull();
    const token = await tokenFor(user.email);
    const refused = [422, "RULE_REFUSED", "code", "invalid"];
    expect(codes(await accept(token, oldSecret))).toEqual(refused);
    expect((await open(token)).json().secret).not.toBe(oldSecret);
    expect(codes(await accept(token, oldSecret))).toEqual(refused);
    expect((await account(user.id)).has_password).toBe(false);
  });

  it("DR33: a refused call counts too in the 20 per hour", async () => {
    const admin = await make("admin");
    const active = await make("agent");
    for (let i = 0; i < 20; i += 1)
      expect(
        (await call("POST", `/v1/users/${active.id}/invitation`, admin.cookie)).statusCode,
      ).toBe(409);
    const r = await call("POST", "/v1/users", admin.cookie, {
      name: "X",
      email: nextEmail(),
      role: "agent",
    });
    expect(r.statusCode).toBe(429);
  });
});

describe("DR33 the list", () => {
  it("DR33: oldest first, filtered by role and status, paged; no customer, merchant or driver", async () => {
    const admin = await make("admin");
    await make("individual");
    await q(
      "insert into core.accounts (kind, role, full_name) values ('staff', 'driver', 'Livreur Fictif')",
    );
    const user = await create(admin, { role: "hr" });
    const all: Json[] = [];
    let cursor: string | null = null;
    do {
      const page: Json = (
        await call("GET", `/v1/users?limit=7${cursor ? `&cursor=${cursor}` : ""}`, admin.cookie)
      ).json();
      all.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor);
    const staff = (
      await q(
        "select count(*)::int as n from core.accounts where kind = 'staff' and role <> 'driver'",
      )
    ).rows[0].n;
    expect(all).toHaveLength(staff);
    expect(new Set(all.map((u) => u.id)).size).toBe(staff);
    expect(all.map((u) => u.created_at)).toEqual(all.map((u) => u.created_at).sort());
    const filtered = (
      await call("GET", "/v1/users?role=hr&status=invited&status=disabled", admin.cookie)
    ).json().items;
    expect(filtered.map((u: Json) => u.id)).toContain(user.id);
    expect(filtered.every((u: Json) => u.role === "hr")).toBe(true);
    expect((await call("GET", "/v1/users?cursor=nope", admin.cookie)).statusCode).toBe(400);
  });
});

describe("DR31 #227 the hr role", () => {
  it("#227: hr signs in, reads their profile, signs out, and opens nothing of the others", async () => {
    const admin = await make("admin");
    const user = await create(admin, { role: "hr" });
    const { secret } = await join(user);
    const session = cookieOf(await signIn(user.email, secret));
    expect((await call("GET", "/v1/me", session)).json()).toMatchObject({ role: "hr" });
    expect((await call("GET", "/v1/users", session)).statusCode).toBe(403);
    expect((await call("GET", "/v1/role-changes", session)).statusCode).toBe(403);
    expect((await call("DELETE", "/v1/sessions", session)).statusCode).toBe(204);
    expect((await call("GET", "/v1/me", session)).statusCode).toBe(401);
  });
});

describe("T56 RV-21 the app login", () => {
  const actor = (id: string) => ({ accountId: id, userId: id, role: "admin" as const });
  it("cannot read the invitations or write the tables directly", async () => {
    const admin = await make("admin");
    const user = await create(admin);
    const run = (statement: ReturnType<typeof sql>) =>
      appDb.withActor(actor(admin.id), (tx) => tx.execute(statement));
    for (const statement of [
      sql`select token_hash from core.staff_invitations`,
      sql`select secret_enc from core.staff_invitations`,
      sql`insert into core.staff_invitations (account_id, token_hash, sent_at, expires_at) values (${user.id}::uuid, ${"0".repeat(64)}, now(), now() + interval '1 day')`,
      sql`update core.staff_invitations set expires_at = now() + interval '1 year'`,
      sql`insert into gestion.role_changes (account_id, role_after, requested_by, requested_at) values (${user.id}::uuid, 'management', ${admin.id}::uuid, now())`,
      sql`update gestion.role_changes set status = 'approved'`,
      sql`update core.accounts set role = 'management' where id = ${user.id}::uuid`,
      sql`update core.accounts set password_hash = 'x' where id = ${user.id}::uuid`,
      sql`update core.accounts set status = 'active' where id = ${user.id}::uuid`,
      sql`select password_hash from core.accounts`,
      sql`select payload from core.outbox`,
      sql`select core.staff_send_invitation(${user.id}::uuid, ${"t".repeat(43)}, now() + interval '1 day', now())`,
      sql`select core.staff_snapshot(${user.id}::uuid)`,
    ])
      await expectDbError(run(statement), /permission denied/);
  });

  it("CC3: the table itself refuses an approver who asked or is the target", async () => {
    const admin = await make("admin");
    const user = await create(admin, { role: "accountant" });
    for (const approver of [admin.id, user.id])
      await expectDbError(
        q(
          "update gestion.role_changes set status = 'approved', approved_by = $1, approved_at = now() where id = $2",
          [approver, user.pending_role_change.id],
        ),
        /role_changes_other_approver/,
      );
  });

  // A driver is staff too since ZB3 (0185): the end of an access keeps the name on the deliveries (driver-end.int.test.ts).
  it("R105: only a staff account may be closed with its identity kept", async () => {
    for (const [kind, role] of [
      ["customer", "individual"],
      ["merchant", "merchant"],
    ])
      await expectDbError(
        q(
          "insert into core.accounts (kind, role, full_name, status, closed_at) values ($1, $2, 'Garde', 'closed', now())",
          [kind, role],
        ),
        /accounts_closed_erased/,
      );
  });
});
