/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { meOptions } from "../me/wiring.ts";
import { purgeTeamInvitations, runTeamInvitationSms } from "../merchants/team-invitation-sms.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { closingPassword, startRedis, startTestDb, type TestDb } from "./harness.ts";

// MER6 (PRO-01, PRO-03, EX12): the team and the pickup points of a merchant company over HTTP, against a real database and Redis.

const ORIGIN = "https://gofast.example";
const PASSWORD = "correct horse battery";
const SECRET = "s".repeat(40);
const passwords = new Passwords();

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let hash: string;
let workerDb: Db;
/** Moved forward by the tests of the hourly invite cap and of the end of an invitation. */
let later = 0;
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
  const deps = {
    db: appDb,
    redis,
    authSecret: SECRET,
    totpKey: Buffer.alloc(32, 6),
    passwords,
    now: () => new Date(Date.now() + later),
    // the credential is "<sub>#<n>": a token opens one session (SEC4)
    google: {
      verify: async (credential: string) => {
        const sub = credential.split("#")[0]!;
        return { sub, email: `${sub}@example.test`, name: null, expiresAt: Date.now() + 3_600_000 };
      },
    },
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merchants = merchantsOptions({
    db: appDb,
    redis,
    now: () => new Date(Date.now() + later),
    imports: { redis, authSecret: SECRET },
  });
  const merged = mergeOptions(auth, merchants, meOptions(deps));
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
const call = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  cookie?: string,
  body?: unknown,
  key: string = randomUUID(),
) =>
  app.inject({
    method,
    url,
    remoteAddress: `10.62.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`,
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : { origin: ORIGIN }),
      "idempotency-key": key,
    },
  });
const codes = (r: { statusCode: number; json: () => any }) => [
  r.statusCode,
  r.json().error?.code,
  r.json().error?.fields?.[0]?.name,
  r.json().error?.fields?.[0]?.reason,
];

let phoneSeq = 0;
const nextPhone = () => `+216207${String(10000 + ++phoneSeq)}`;
type Who = { id: string; cookie: string; company: string; phone: string };
const signIn = async (id: string) =>
  new SessionStore(redis).create(
    id,
    false,
    (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [id],
      )
    ).rows[0].v as string,
  );
const newCompany = async () =>
  (await q("insert into core.companies (legal_name) values ('Societe Fictive') returning id"))
    .rows[0].id as string;
async function member(company: string, role: "admin" | "user"): Promise<Who> {
  const phone = nextPhone();
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at, password_hash)
       values ('merchant', 'merchant', 'Membre Fictif', $1, now(), $2) returning id`,
      [phone, hash],
    )
  ).rows[0].id as string;
  await q("insert into core.company_members (company_id, account_id, role) values ($1, $2, $3)", [
    company,
    id,
    role,
  ]);
  return { id, cookie: await signIn(id), company, phone };
}
/** A company with one admin and one plain user. */
async function team() {
  const company = await newCompany();
  return { company, admin: await member(company, "admin"), user: await member(company, "user") };
}
const memberRow = async (company: string, id: string) =>
  (
    await q(
      "select role, removed_at from core.company_members where company_id = $1 and account_id = $2",
      [company, id],
    )
  ).rows[0] as Json;
const admins = async (company: string) =>
  Number(
    (
      await q(
        "select count(*) as n from core.company_members where company_id = $1 and role = 'admin' and removed_at is null",
        [company],
      )
    ).rows[0].n,
  );
const invitation = (over: Json = {}) => ({
  name: "Invite Fictif",
  phone: nextPhone(),
  role: "user",
  ...over,
});
const invitationRows = async (company: string) =>
  (await q("select * from core.team_invitations where company_id = $1 order by id", [company]))
    .rows as Json[];
/** An account made for a person who has not used it yet, as staff make them (0095). */
async function unused(company: string, over: Json = {}) {
  const phone = nextPhone();
  const id = (
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164, email) values ('merchant', 'merchant', $1, $2, $3) returning id",
      [over.name ?? "Jamais Venu", phone, over.email ?? null],
    )
  ).rows[0].id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
    [company, id],
  );
  return { id, phone };
}
const accountsCount = async () =>
  Number((await q("select count(*) as n from core.accounts")).rows[0].n);

const listed = async (who: Who) => (await call("GET", "/v1/me/team", who.cookie)).json() as Json[];

describe("SEC2 PRO-01 R101: a person joins a company by their own yes", () => {
  const DAY = 24 * 3_600_000;
  const WEB = "https://site.example";
  const outbox = async (topic: string) =>
    (
      await q("select payload from core.outbox where topic = $1 and processed_at is null", [topic])
    ).rows.map((r) => r.payload as Json);
  const invite = async (who: Who, over: Json = {}) => {
    const body = invitation(over);
    const r = await call("POST", "/v1/me/team", who.cookie, body);
    expect(r.statusCode, r.body).toBe(201);
    return { ...r.json(), phone: body.phone } as Json;
  };
  /** The proof of a phone, by the public phone check. */
  const prove = async (phone: string, purpose = "teamJoin") => {
    // a phone waits a minute between two codes, whatever they are for (SEC1): here the minute has passed
    const waits = await redis.keys("pcm:*");
    if (waits.length > 0) await redis.del(...waits);
    expect((await call("POST", "/v1/phone-checks", undefined, { phone, purpose })).statusCode).toBe(
      202,
    );
    const code = (await outbox("sms.code")).find((p) => p.phone === phone && p.purpose === purpose);
    const r = await call("POST", "/v1/phone-checks/verify", undefined, {
      phone,
      purpose,
      code: code!.code,
    });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().phone_check_id as string;
  };
  const openInvitations = (phone: string, phone_check_id: string) =>
    call("POST", "/v1/team-invitations/open", undefined, { phone, phone_check_id });
  const accept = (invitation_id: string, phone: string, phone_check_id: string, over: Json = {}) =>
    call("POST", "/v1/team-invitations/accept", undefined, {
      invitation_id,
      phone,
      phone_check_id,
      password: PASSWORD,
      locale: "en",
      terms_accepted: true,
      ...over,
    });
  const accountOf = async (phone: string) =>
    (await q("select * from core.accounts where phone_e164 = $1", [phone])).rows[0] as
      Json | undefined;
  /** What the worker sends, in one or more passes. */
  const smsSent = async () => {
    const sent: { phone: string; text: string; kind: string }[] = [];
    const sender = {
      send: async (phone: string, text: string, _ref: string, kind: string) => {
        sent.push({ phone, text, kind });
      },
    };
    while (
      (await runTeamInvitationSms(
        workerDb,
        sender as never,
        WEB,
        () => new Date(Date.now() + later),
      )) > 0
    );
    return sent;
  };

  it("SEC2 PRO-01: an invitation makes no account and is listed after the members for 7 days", async () => {
    const { company, admin } = await team();
    const before = await accountsCount();
    const body = invitation({ email: "invite@example.test", role: "admin", name: "  Sami Test  " });
    const r = await call("POST", "/v1/me/team", admin.cookie, body);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({
      status: "invited",
      name: "Sami Test",
      phone: body.phone,
      email: "invite@example.test",
      role: "admin",
      password_set: false,
    });
    expect(Date.parse(r.json().expires_at) - Date.parse(r.json().joined_at)).toBe(7 * DAY);
    expect(await accountsCount()).toBe(before);
    expect(await memberRow(company, r.json().account_id)).toBeUndefined();
    const list = await listed(admin);
    expect(list.map((m) => m.status)).toEqual(["member", "member", "invited"]);
    expect(list[2]).toEqual(r.json());
    expect(list[0]!.expires_at).toBeNull();
    later = 7 * DAY + 1000;
    try {
      expect(await listed(admin)).toHaveLength(2);
      // past its date the same phone is invited again
      expect((await call("POST", "/v1/me/team", admin.cookie, body)).statusCode).toBe(201);
    } finally {
      later = 0;
    }
  });

  it("SEC2 SEC8 PRO-01: the invited person's name is cleaned like every typed text, before it is stored", async () => {
    const { company, admin } = await team();
    const { name } = await invite(admin, { name: "\u202eSalma\u200f Test\u202c" });
    expect(name).toBe("Salma Test");
    expect((await invitationRows(company)).map((r) => r.name)).toEqual(["Salma Test"]);
  });

  it("SEC2 PRO-01: the answer is the same for a phone or an e-mail with an account and without", async () => {
    const { admin } = await team();
    const other = await team();
    const gone = await member(other.company, "user");
    await call("DELETE", `/v1/me/team/${gone.id}`, other.admin.cookie);
    await q("update core.accounts set email = 'connu@example.test' where id = $1", [other.user.id]);
    const customer = nextPhone();
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Fictif', $1)",
      [customer],
    );
    const shape = (r: { statusCode: number; json: () => any }, phone: string) => {
      const { account_id, joined_at, expires_at, ...rest } = r.json();
      expect([account_id, joined_at, expires_at].every((v) => typeof v === "string")).toBe(true);
      expect(rest.phone).toBe(phone);
      return [r.statusCode, { ...rest, phone: "" }];
    };
    const answers = [];
    for (const phone of [nextPhone(), other.user.phone, gone.phone, customer])
      answers.push(
        shape(
          await call(
            "POST",
            "/v1/me/team",
            admin.cookie,
            invitation({ phone, email: "connu@example.test" }),
          ),
          phone,
        ),
      );
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(new Set((await listed(admin)).slice(2).map((m) => m.status))).toEqual(
      new Set(["invited"]),
    );
  });

  it("SEC2 R101 R102: an invited phone signs up as if nobody had invited it, and a reset is that of an unknown phone", async () => {
    const { admin } = await team();
    const { phone, account_id } = await invite(admin);
    const reset = (p: string) =>
      call("POST", "/v1/phone-checks", undefined, { phone: p, purpose: "reset" });
    await q("delete from core.outbox");
    const answers = [await reset(phone), await reset(nextPhone())];
    expect(answers.map((r) => [r.statusCode, Object.keys(r.json())])).toEqual([
      [202, ["expires_at", "resend_at"]],
      [202, ["expires_at", "resend_at"]],
    ]);
    // no code leaves for either
    expect(await outbox("sms.code")).toEqual(
      Array(2).fill({ kind: "code", purpose: "reset", skip: true }),
    );
    const proof = await prove(phone, "signUp");
    const r = await call("POST", "/v1/accounts", undefined, {
      kind: "customer",
      name: "Cliente Fictive",
      phone,
      phone_check_id: proof,
      password: PASSWORD,
      locale: "fr",
      terms_accepted: true,
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ kind: "customer", role: null });
    // a later acceptance finds the account: said once the phone is proved, nothing made
    const join = await prove(phone);
    const before = await accountsCount();
    for (const answer of [
      await openInvitations(phone, join),
      await accept(account_id, phone, join),
    ])
      expect(codes(answer)).toEqual([422, "RULE_REFUSED", "phone", "phoneTaken"]);
    expect(await accountsCount()).toBe(before);
    expect((await accountOf(phone))!.kind).toBe("customer");
    // and the admin's list does not tell
    expect((await listed(admin)).map((m) => m.status)).toContain("invited");
  });

  it("SEC2 PRO-01: a proved phone reads its invitations, chooses a password and is in the company with the role of the invitation", async () => {
    const { company, admin } = await team();
    const elsewhere = await team();
    const { phone, account_id } = await invite(admin, {
      name: "Salma Test",
      email: "salma@example.test",
      role: "admin",
    });
    await invite(elsewhere.admin, { phone });
    const proof = await prove(phone);
    const list = await openInvitations(phone, proof);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toHaveLength(2);
    expect(list.json()[0]).toEqual({
      id: account_id,
      company_name: "Societe Fictive",
      role: "admin",
      expires_at: expect.any(String),
    });
    // refused before the proof is spent
    expect(codes(await accept(account_id, phone, proof, { password: "court" }))).toEqual([
      422,
      "RULE_REFUSED",
      "password",
      "passwordTooShort",
    ]);
    // SEC4 (R101): the rule of every new password, with the phone and the e-mail of the invitation; the proof is not spent
    for (const easy of ["1234567890", phone, "salma@example.test"])
      expect(codes(await accept(account_id, phone, proof, { password: easy })), easy).toEqual([
        422,
        "RULE_REFUSED",
        "password",
        "passwordTooEasy",
      ]);
    // without a live invitation the answer is the same for any password
    for (const password of [PASSWORD, "salma@example.test"])
      expect((await accept(randomUUID(), phone, proof, { password })).statusCode).toBe(404);
    expect(await accountOf(phone)).toBeUndefined();

    const r = await accept(account_id, phone, proof);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({
      account_id: company,
      kind: "merchant",
      role: "admin",
      phone_verified: true,
      name: "Salma Test",
      email: "salma@example.test",
      email_verified: false,
      locale: "en",
    });
    expect(String(r.headers["set-cookie"])).toContain("session=");
    const made = (await accountOf(phone))!;
    expect(made.terms_accepted_at).not.toBeNull();
    expect((await memberRow(company, made.id)).role).toBe("admin");
    expect((await listed(admin)).map((m) => [m.account_id, m.status]).at(-1)).toEqual([
      made.id,
      "member",
    ]);
    // the invitation is gone: canceling it does not look done, and the proof works once
    expect((await call("DELETE", `/v1/me/team/${account_id}`, admin.cookie)).statusCode).toBe(404);
    expect(codes(await accept(account_id, phone, proof))[3]).toBe("invalid");
    expect(
      (await call("POST", "/v1/sessions", undefined, { identifier: phone, password: PASSWORD }))
        .statusCode,
    ).toBe(201);
    expect(
      (
        await q(
          "select count(*)::int as n from gestion.audit_events where action = 'team.member_joined' and entity_id = $1",
          [made.id],
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it("SEC2 R101 R102: no answer about a phone without its own proof for this purpose", async () => {
    const { admin, user } = await team();
    const { phone, account_id } = await invite(admin);
    const other = await prove(nextPhone());
    const signUp = await prove(phone, "signUp");
    for (const proof of [randomUUID(), other, signUp])
      for (const p of [phone, user.phone, nextPhone()])
        for (const r of [await openInvitations(p, proof), await accept(account_id, p, proof)])
          expect(codes(r)).toEqual([422, "RULE_REFUSED", "phone_check_id", "invalid"]);
    expect(await accountOf(phone)).toBeUndefined();
    // a proof to join is no proof to sign up or to reset
    const join = await prove(phone);
    const signup = await call("POST", "/v1/accounts", undefined, {
      kind: "customer",
      name: "X",
      phone,
      phone_check_id: join,
      password: PASSWORD,
      locale: "fr",
      terms_accepted: true,
    });
    expect(codes(signup)[2]).toBe("phone_check_id");
  });

  it("SEC2 PRO-01: another phone's invitation, a canceled one, an expired one and one of a closed company cannot be accepted", async () => {
    const { company, admin } = await team();
    const mine = await invite(admin);
    const theirs = await invite(admin);
    const proof = await prove(mine.phone);
    const nothing = async () => {
      expect((await accept(mine.account_id, mine.phone, proof)).statusCode).toBe(404);
      expect((await openInvitations(mine.phone, proof)).json()).toEqual([]);
    };
    expect((await accept(theirs.account_id, mine.phone, proof)).statusCode).toBe(404);
    later = 7 * DAY + 1000;
    try {
      await nothing();
    } finally {
      later = 0;
    }
    await q("update core.companies set status = 'closed' where id = $1", [company]);
    await nothing();
    await q("update core.companies set status = 'active' where id = $1", [company]);
    await call("DELETE", `/v1/me/team/${mine.account_id}`, admin.cookie);
    await nothing();
    expect(await accountOf(mine.phone)).toBeUndefined();
  });

  it("SEC2 PRO-01: accepting twice at once makes one account; SEC4: its e-mail is contact data, also when another account has it", async () => {
    const { company, admin, user } = await team();
    await q("update core.accounts set email = 'deja@example.test' where id = $1", [user.id]);
    const { phone, account_id } = await invite(admin, { email: "Deja@example.test" });
    const proofs = [await prove(phone)];
    later = 2 * 60_000;
    try {
      const [a, b] = await Promise.all([
        accept(account_id, phone, proofs[0]!),
        accept(account_id, phone, proofs[0]!),
      ]);
      const [first, second] = [a.statusCode, b.statusCode].sort();
      expect(first, `${a.body} ${b.body}`).toBe(201);
      // The other call finds the proof spent, or the invitation already gone: it depends on who reads when.
      expect([404, 422], `${a.body} ${b.body}`).toContain(second);
    } finally {
      later = 0;
    }
    expect(
      (await q("select id from core.accounts where phone_e164 = $1", [phone])).rows,
    ).toHaveLength(1);
    const made = (await accountOf(phone))!;
    expect(made).toMatchObject({ email: "Deja@example.test", email_verified_at: null });
    expect(await memberRow(company, made.id)).toEqual({ role: "user", removed_at: null });
  });

  it("SEC2 EX12: an admin changes the role of an invitation; a user and another company do not", async () => {
    const { admin, user } = await team();
    const other = await team();
    const { account_id } = await invite(admin);
    const patch = (who: Who) =>
      call("PATCH", `/v1/me/team/${account_id}`, who.cookie, { role: "admin" });
    expect((await patch(user)).statusCode).toBe(403);
    expect((await patch(other.admin)).statusCode).toBe(404);
    const r = await patch(admin);
    expect([r.statusCode, r.json().role, r.json().status]).toEqual([200, "admin", "invited"]);
    expect((await call("DELETE", `/v1/me/team/${account_id}`, user.cookie)).statusCode).toBe(403);
  });

  it("SEC2 PRO-01: one SMS per invitation, a notice in the admin's language with the company and the join page, and no token", async () => {
    await q("delete from core.outbox");
    const { company, admin } = await team();
    await q("update core.companies set legal_name = $2 where id = $1", [
      company,
      "Atelier $& www.site.example/a",
    ]);
    const canceled = await invite(admin);
    await call("DELETE", `/v1/me/team/${canceled.account_id}`, admin.cookie);
    const phones: string[] = [];
    for (const locale of ["fr", "ar", "en"]) {
      await q("update core.accounts set locale = $2 where id = $1", [admin.id, locale]);
      phones.push((await invite(admin)).phone);
    }
    for (const p of await outbox("sms.teamInvitation"))
      expect(Object.keys(p)).toEqual(["invitation_id"]);
    const sent = await smsSent();
    expect(sent.map((s) => [s.phone, s.kind])).toEqual(phones.map((p) => [p, "notice"]));
    ["fr", "ar", "en"].forEach((locale, i) => {
      expect(sent[i]!.text).toContain("Atelier $& www. site. example a");
      expect(sent[i]!.text.endsWith(`${WEB}/${locale}/rejoindre`)).toBe(true);
      expect(sent[i]!.text).not.toMatch(/[{}]|__/);
    });
    expect(await smsSent()).toEqual([]);
  });

  it("SEC2 PRO-01: one phone gets 3 invitation SMS in 24 h whatever the company; the invitations and the answers do not change", async () => {
    await q("delete from core.outbox");
    const phone = nextPhone();
    const admins = [];
    for (let i = 0; i < 5; i++) admins.push((await team()).admin);
    for (const admin of admins.slice(0, 4))
      expect((await invite(admin, { phone })).status).toBe("invited");
    expect(await smsSent()).toHaveLength(3);
    later = DAY + 60_000;
    try {
      await invite(admins[4]!, { phone });
      expect(await smsSent()).toHaveLength(1);
    } finally {
      later = 0;
    }
  });

  it("SEC9 PRO-01 R101: a phone that has an account gets no invitation SMS, and nothing the admin sees or is counted differs", async () => {
    await q("delete from core.outbox");
    const { company, admin } = await team();
    const other = await team();
    const customer = nextPhone();
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Fictif', $1)",
      [customer],
    );
    const free = nextPhone();
    const known = [other.user.phone, customer];
    // the count of 3 in 24 h per phone, as Redis holds it
    const notices = async () => {
      const counts: number[] = [];
      for (const key of await redis.keys("rl:team-invite-sms:*"))
        counts.push(await redis.zcard(key));
      return counts.reduce((a, b) => a + b, 0);
    };
    for (const phone of [free, ...known]) {
      const before = await notices();
      expect((await invite(admin, { phone })).status).toBe("invited");
      expect((await notices()) - before, "each one counts").toBe(1);
    }
    // the same row for the three, and one outbox row each: the one that sends nothing says so and names nobody
    expect((await listed(admin)).slice(2).map((m) => [m.phone, m.status])).toEqual(
      [free, ...known].map((phone) => [phone, "invited"]),
    );
    expect(await invitationRows(company)).toHaveLength(3);
    expect(await redis.zcard(`rl:team-invite:${company}`)).toBe(3);
    const rows = await outbox("sms.teamInvitation");
    expect(rows.map((p) => Object.keys(p)).sort()).toEqual([["invitation_id"], ["skip"], ["skip"]]);
    expect((await smsSent()).map((s) => s.phone)).toEqual([free]);
    expect(await outbox("sms.teamInvitation")).toEqual([]);
  });

  it("SEC9 PRO-01: the proof of the phone is spent once the account is made, and works once", async () => {
    const { admin } = await team();
    const elsewhere = await team();
    const { phone, account_id } = await invite(admin);
    const second = await invite(elsewhere.admin, { phone });
    const proof = await prove(phone);
    // the main write is refused by the database at its very end: the proof still serves
    await q(`create function core.sec9_refuse() returns trigger language plpgsql as
               $$ begin raise exception 'refused' using errcode = 'P0001'; end $$`);
    await q(`create constraint trigger sec9_refuse after insert on core.company_members
               deferrable initially deferred for each row execute function core.sec9_refuse()`);
    try {
      expect((await accept(account_id, phone, proof)).statusCode).toBe(500);
    } finally {
      await q("drop trigger sec9_refuse on core.company_members");
      await q("drop function core.sec9_refuse()");
    }
    expect(await accountOf(phone)).toBeUndefined();
    expect((await openInvitations(phone, proof)).json()).toHaveLength(2);
    expect((await accept(account_id, phone, proof)).statusCode).toBe(201);
    // a replay, the other invitation, the list: the proof is gone
    for (const r of [
      await accept(account_id, phone, proof),
      await accept(second.account_id, phone, proof),
      await openInvitations(phone, proof),
    ])
      expect(codes(r)).toEqual([422, "RULE_REFUSED", "phone_check_id", "invalid"]);
  });

  it("SEC2 PRO-01: a phone invited again after each cancellation still gets 3 SMS in 24 h", async () => {
    await q("delete from core.outbox");
    const { admin } = await team();
    const phone = nextPhone();
    const sent = [];
    for (let i = 0; i < 5; i++) {
      const { account_id } = await invite(admin, { phone });
      sent.push(...(await smsSent()));
      expect((await call("DELETE", `/v1/me/team/${account_id}`, admin.cookie)).statusCode).toBe(
        204,
      );
    }
    expect(sent.map((s) => s.phone)).toEqual([phone, phone, phone]);
  });

  it("SEC2 PRO-01 R101: an acceptance and a normal sign-up at the same time make one account", async () => {
    for (let round = 0; round < 4; round++) {
      const { admin } = await team();
      const { phone, account_id } = await invite(admin);
      const join = await prove(phone);
      const signUp = await prove(phone, "signUp");
      const answers = await Promise.all([
        accept(account_id, phone, join),
        call("POST", "/v1/accounts", undefined, {
          kind: "customer",
          name: "Cliente Fictive",
          phone,
          phone_check_id: signUp,
          password: PASSWORD,
          locale: "fr",
          terms_accepted: true,
        }),
      ]);
      const said = answers.map((r) => r.body).join(" ");
      expect(answers.map((r) => r.statusCode).sort(), said).toEqual([201, 422]);
      expect(codes(answers.find((r) => r.statusCode === 422)!)[3]).toBe("phoneTaken");
      expect(
        (await q("select id from core.accounts where phone_e164 = $1", [phone])).rows,
      ).toHaveLength(1);
    }
  });

  /** The active members of a company, as "role" values. */
  const activeRoles = async (company: string) =>
    (
      await q(
        `select m.role from core.company_members m join core.accounts a on a.id = m.account_id
          where m.company_id = $1 and m.removed_at is null and a.status = 'active'`,
        [company],
      )
    ).rows.map((r) => r.role as string);

  it.each([
    ["a password", true],
    ["an SMS code", false],
  ])(
    "SEC2 SEC4 PRO-01 EX12 R105: the last member's close with %s ends the invitations of the company and erases the invited people",
    async (_, withPassword) => {
      const company = await newCompany();
      const admin = await member(company, "admin");
      const person = { name: "Invitee Unique", email: "invitee.unique@example.test" };
      const { phone, account_id } = await invite(admin, person);
      const second = await invite(admin);
      // canceled before the close: it has its own line already
      const canceled = await invite(admin);
      await q(
        "update core.team_invitations set name = null, phone_e164 = null, email = null, canceled_at = now() where id = $1",
        [canceled.account_id],
      );
      const other = (await team()).admin;
      const elsewhere = await invite(other);
      const proof = await prove(phone);
      let right: Json = { password: PASSWORD };
      if (!withPassword) {
        await q("update core.accounts set password_hash = null where id = $1", [admin.id]);
        expect((await call("POST", "/v1/me/closing-codes", admin.cookie)).statusCode).toBe(202);
        const sent = (await outbox("sms.code")).find(
          (p) => p.phone === admin.phone && p.purpose === "accountClose",
        );
        right = { phone_code: sent!.code };
      }
      // a wrong proof rolls the whole close back: the invitations live on
      const wrong = withPassword ? { password: "not the password" } : { phone_code: "000000" };
      expect((await call("DELETE", "/v1/me", admin.cookie, wrong)).statusCode).toBe(422);
      expect(
        (await invitationRows(company)).filter((row) => row.canceled_at === null),
      ).toHaveLength(2);
      const r = await call("DELETE", "/v1/me", admin.cookie, right);
      expect(r.statusCode, r.body).toBe(204);
      const rows = await invitationRows(company);
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row).toMatchObject({ name: null, phone_e164: null, email: null });
        expect(row.canceled_at).not.toBeNull();
      }
      // the stored answer of the invite goes too (RV-18)
      for (const value of [phone, person.name, person.email])
        expect(
          (await q("select 1 from core.idempotency_keys where body::text like $1", [`%${value}%`]))
            .rowCount,
          value,
        ).toBe(0);
      expect((await openInvitations(phone, proof)).json()).toEqual([]);
      expect((await accept(account_id, phone, proof)).statusCode).toBe(404);
      expect(await accountOf(phone)).toBeUndefined();
      expect(await activeRoles(company)).toEqual([]);
      // another company's stay
      expect((await listed(other)).map((m) => m.account_id)).toContain(elsewhere.account_id);
      // one audit line per ended invitation, by the person who closed, without the invited person's data (R805)
      const lines = await q(
        `select actor_id, actor_role, entity_id, details from gestion.audit_events
        where action = 'team.member_removed' and entity = 'teamInvitation' and actor_id = $1 order by entity_id`,
        [admin.id],
      );
      expect(lines.rows).toEqual(
        [account_id, second.account_id].sort().map((id) => ({
          actor_id: admin.id,
          actor_role: "merchant",
          entity_id: id,
          details: { company_id: company },
        })),
      );
    },
  );

  it("SEC2 PRO-01: a close that is refused, or that leaves an admin, ends no invitation", async () => {
    const { company, admin, user } = await team();
    const { account_id } = await invite(admin);
    expect((await call("DELETE", "/v1/me", admin.cookie, { password: PASSWORD })).statusCode).toBe(
      409,
    );
    expect((await call("DELETE", "/v1/me", user.cookie, { password: PASSWORD })).statusCode).toBe(
      204,
    );
    expect(await invitationRows(company)).toMatchObject([{ id: account_id, canceled_at: null }]);
  });

  it("SEC2 PRO-01 EX12: a close and an acceptance at the same time never leave members without an admin", async () => {
    for (let round = 0; round < 8; round++) {
      const company = await newCompany();
      const admin = await member(company, "admin");
      const { phone, account_id } = await invite(admin);
      const proof = await prove(phone);
      const [closed, joined] = await Promise.all([
        call("DELETE", "/v1/me", admin.cookie, { password: PASSWORD }),
        accept(account_id, phone, proof),
      ]);
      const outcome = [closed.statusCode, joined.statusCode];
      expect([
        [204, 404],
        [409, 201],
      ]).toContainEqual(outcome);
      expect((await activeRoles(company)).sort()).toEqual(
        closed.statusCode === 204 ? [] : ["admin", "user"],
      );
    }
  });

  it("SEC2 PRO-01 R105: the worker deletes an invitation past its date, and only that one", async () => {
    const { company, admin } = await team();
    const { account_id } = await invite(admin);
    const kept = await invite(admin);
    await q(
      "update core.team_invitations set created_at = now() - interval '8 days', expires_at = now() - interval '1 minute' where id = $1",
      [account_id],
    );
    expect(await purgeTeamInvitations(workerDb)).toBeGreaterThan(0);
    expect((await invitationRows(company)).map((r) => r.id)).toEqual([kept.account_id]);
  });
});

describe("PRO-01 EX12 the team", () => {
  it("H5: an admin lists the current members, oldest first; a user is refused; no session is 401", async () => {
    const { admin, user } = await team();
    const r = await call("GET", "/v1/me/team", admin.cookie);
    expect(r.statusCode).toBe(200);
    expect(r.json().map((m: Json) => [m.account_id, m.role, m.password_set])).toEqual([
      [admin.id, "admin", true],
      [user.id, "user", true],
    ]);
    const refused = await call("GET", "/v1/me/team", user.cookie);
    expect(codes(refused).slice(0, 2), refused.body).toEqual([403, "ACCESS_DENIED"]);
    // The points stay open to every member: they are needed to order.
    expect((await call("GET", "/v1/me/pickup-points", user.cookie)).statusCode).toBe(200);
    expect((await call("GET", "/v1/me/team")).statusCode).toBe(401);
  });

  it("EX12: a user writes nothing (403), neither invite, role nor removal", async () => {
    const { company, admin, user } = await team();
    const before = await accountsCount();
    for (const r of [
      await call("POST", "/v1/me/team", user.cookie, invitation()),
      await call("PATCH", `/v1/me/team/${admin.id}`, user.cookie, { role: "user" }),
      await call("DELETE", `/v1/me/team/${admin.id}`, user.cookie),
    ])
      expect(codes(r).slice(0, 2), r.body).toEqual([403, "ACCESS_DENIED"]);
    expect(await accountsCount()).toBe(before);
    expect(await memberRow(company, admin.id)).toEqual({ role: "admin", removed_at: null });
  });

  it("EX12: the team role is read at request time, not from the session", async () => {
    const { company, user } = await team();
    await q("update core.company_members set role = 'admin' where account_id = $1", [user.id]);
    expect((await call("POST", "/v1/me/team", user.cookie, invitation())).statusCode).toBe(201);
    await q("update core.company_members set role = 'user' where account_id = $1", [user.id]);
    expect((await call("POST", "/v1/me/team", user.cookie, invitation())).statusCode).toBe(403);
    expect(await admins(company)).toBe(1);
  });

  it("EX12: a person of another company answers 404 like an unknown id, unchanged", async () => {
    const a = await team();
    const b = await team();
    for (const id of [b.user.id, randomUUID()]) {
      expect(
        codes(await call("PATCH", `/v1/me/team/${id}`, a.admin.cookie, { role: "admin" })).slice(
          0,
          2,
        ),
      ).toEqual([404, "NOT_FOUND"]);
      expect((await call("DELETE", `/v1/me/team/${id}`, a.admin.cookie)).statusCode).toBe(404);
    }
    expect(await memberRow(b.company, b.user.id)).toEqual({ role: "user", removed_at: null });
  });

  it("SEC2 R101: a current member's phone is 422 phoneTaken, a live invitation alreadyInvited, nothing written", async () => {
    const { company, admin, user } = await team();
    const body = invitation();
    expect((await call("POST", "/v1/me/team", admin.cookie, body)).statusCode).toBe(201);
    const before = await invitationRows(company);
    expect(
      codes(await call("POST", "/v1/me/team", admin.cookie, invitation({ phone: user.phone }))),
    ).toEqual([422, "RULE_REFUSED", "phone", "phoneTaken"]);
    expect(codes(await call("POST", "/v1/me/team", admin.cookie, body))).toEqual([
      422,
      "RULE_REFUSED",
      "phone",
      "alreadyInvited",
    ]);
    expect(await invitationRows(company)).toEqual(before);
  });

  it("a blank name is 400", async () => {
    const { admin } = await team();
    expect(
      codes(await call("POST", "/v1/me/team", admin.cookie, invitation({ name: "   " }))),
    ).toEqual([400, "VALIDATION_FAILED", "name", "minLength"]);
  });

  it("R202: the same key replays the first answer, one invitation; another body is KEY_REUSED", async () => {
    const { company, admin } = await team();
    const body = invitation();
    const key = randomUUID();
    const first = await call("POST", "/v1/me/team", admin.cookie, body, key);
    const again = await call("POST", "/v1/me/team", admin.cookie, body, key);
    expect([again.statusCode, again.json()]).toEqual([201, first.json()]);
    expect(await invitationRows(company)).toHaveLength(1);
    expect(
      codes(await call("POST", "/v1/me/team", admin.cookie, invitation(), key)).slice(0, 2),
    ).toEqual([409, "KEY_REUSED"]);
  });

  it("an admin changes a role; the same role again is 200", async () => {
    const { company, admin, user } = await team();
    for (let i = 0; i < 2; i++) {
      const r = await call("PATCH", `/v1/me/team/${user.id}`, admin.cookie, { role: "admin" });
      expect([r.statusCode, r.json().role]).toEqual([200, "admin"]);
    }
    expect(await admins(company)).toBe(2);
  });

  it("EX12: the last admin is neither demoted nor removed (409 lastAdmin)", async () => {
    const { company, admin } = await team();
    const refused = [409, "STATE_CONFLICT", "role", "lastAdmin"];
    expect(
      codes(await call("PATCH", `/v1/me/team/${admin.id}`, admin.cookie, { role: "user" })),
    ).toEqual(refused);
    expect(codes(await call("DELETE", `/v1/me/team/${admin.id}`, admin.cookie))).toEqual(refused);
    expect(await memberRow(company, admin.id)).toEqual({ role: "admin", removed_at: null });
  });

  it("an admin whose account is closed does not count as the remaining admin", async () => {
    const { admin, company } = await team();
    const gone = await member(company, "admin");
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, password_hash = null, phone_verified_at = null where id = $1",
      [gone.id],
    );
    expect((await call("DELETE", `/v1/me/team/${admin.id}`, admin.cookie)).statusCode).toBe(409);
    expect((await call("DELETE", `/v1/me/team/${gone.id}`, admin.cookie)).statusCode).toBe(404);
    const list = (await call("GET", "/v1/me/team", admin.cookie)).json();
    expect(list.map((m: Json) => m.account_id)).not.toContain(gone.id);
  });

  it("EX12: two admins demoting themselves at once leave one admin", async () => {
    for (let i = 0; i < 5; i++) {
      const { company, admin } = await team();
      const other = await member(company, "admin");
      const [x, y] = await Promise.all([
        call("PATCH", `/v1/me/team/${admin.id}`, admin.cookie, { role: "user" }),
        call("PATCH", `/v1/me/team/${other.id}`, other.cookie, { role: "user" }),
      ]);
      expect([x.statusCode, y.statusCode].sort(), `${x.body} ${y.body}`).toEqual([200, 409]);
      expect(await admins(company)).toBe(1);
    }
  });

  it("EX12: two admins removing each other at once leave one admin", async () => {
    for (let i = 0; i < 5; i++) {
      const { company, admin } = await team();
      const other = await member(company, "admin");
      const [x, y] = await Promise.all([
        call("DELETE", `/v1/me/team/${other.id}`, admin.cookie),
        call("DELETE", `/v1/me/team/${admin.id}`, other.cookie),
      ]);
      const got = [x.statusCode, y.statusCode].sort();
      expect(got[0]).toBe(204);
      // the loser was removed: refused by the database (403), or its session is already gone (401)
      expect([401, 403]).toContain(got[1]);
      expect(await admins(company)).toBe(1);
    }
  });

  it("a removed member loses access: sessions end, sign-in refused, the row stays", async () => {
    const { company, admin, user } = await team();
    const signInAs = () =>
      call("POST", "/v1/sessions", undefined, { identifier: user.phone, password: PASSWORD });
    expect((await signInAs()).statusCode).toBe(201);
    expect((await call("DELETE", `/v1/me/team/${user.id}`, admin.cookie)).statusCode).toBe(204);
    expect((await call("GET", "/v1/me/team", user.cookie)).statusCode).toBe(401);
    expect(await redis.exists(`sess-by:${user.id}`)).toBe(0);
    // a session opened after the removal (none can be, but if one were) has no company either
    expect((await call("GET", "/v1/me/pickup-points", await signIn(user.id))).statusCode).toBe(401);
    expect(codes(await signInAs()).slice(0, 2)).toEqual([401, "AUTH_REQUIRED"]);
    expect((await memberRow(company, user.id)).removed_at).not.toBeNull();
    // replay (x-replay: state), and it is not listed; a role change on it is 404
    expect((await call("DELETE", `/v1/me/team/${user.id}`, admin.cookie)).statusCode).toBe(204);
    expect(
      (await call("PATCH", `/v1/me/team/${user.id}`, admin.cookie, { role: "admin" })).statusCode,
    ).toBe(404);
    expect(
      (await call("GET", "/v1/me/team", admin.cookie)).json().map((m: Json) => m.account_id),
    ).toEqual([admin.id]);
  });

  it("a removed member who joined Google signs in with it no more (401, not 500)", async () => {
    const { admin, user } = await team();
    const sub = `g-${randomUUID()}`;
    await q("update core.accounts set google_sub = $2 where id = $1", [user.id, sub]);
    const google = () =>
      call("POST", "/v1/sessions/google", undefined, { credential: `${sub}#${randomUUID()}` });
    expect((await google()).statusCode).toBe(201);
    await call("DELETE", `/v1/me/team/${user.id}`, admin.cookie);
    expect(codes(await google()).slice(0, 2)).toEqual([401, "AUTH_REQUIRED"]);
  });

  const account = async (id: string) =>
    (
      await q(
        "select full_name, email, phone_e164, password_hash, google_sub, phone_verified_at, status, closed_at is not null as closed from core.accounts where id = $1",
        [id],
      )
    ).rows[0] as Json;
  /** Every table of the two schemas that still holds the text, whatever the column (RV-18). */
  const holding = async (value: string) => {
    const tables = (
      await q(
        "select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('core', 'gestion')",
      )
    ).rows as { t: string }[];
    const found: string[] = [];
    for (const { t } of tables)
      if ((await q(`select 1 from ${t} x where strpos(x::text, $1) > 0 limit 1`, [value])).rowCount)
        found.push(t);
    return found;
  };

  it("EX12 PRO-01 R105: removing a person who never used their account erases them; phone and e-mail are free again", async () => {
    const { company, admin } = await team();
    const { id, phone } = await unused(company, { email: "jamais.venu@example.test" });
    await q(
      "insert into core.outbox (topic, payload) values ('sms.code', jsonb_build_object('phone', $1::text, 'code', '000000'))",
      [phone],
    );
    for (let i = 0; i < 2; i++)
      expect((await call("DELETE", `/v1/me/team/${id}`, admin.cookie)).statusCode).toBe(204);
    expect(await account(id)).toEqual({
      full_name: null,
      email: null,
      phone_e164: null,
      password_hash: null,
      google_sub: null,
      phone_verified_at: null,
      status: "closed",
      closed: true,
    });
    expect((await memberRow(company, id)).removed_at).not.toBeNull();
    for (const value of [phone, "Jamais Venu", "jamais.venu@example.test"])
      expect(await holding(value), value).toEqual([]);
  });

  it("SEC2 PRO-01 R105: a canceled invitation keeps nothing of the person, answers 204 again, and the phone can be invited anew", async () => {
    const { company, admin } = await team();
    const body = invitation({ name: "Jamais Invite", email: "jamais.invite@example.test" });
    const key = randomUUID();
    const id = (await call("POST", "/v1/me/team", admin.cookie, body, key)).json().account_id;
    const other = await team();
    expect((await call("DELETE", `/v1/me/team/${id}`, other.admin.cookie)).statusCode).toBe(404);
    for (let i = 0; i < 2; i++)
      expect((await call("DELETE", `/v1/me/team/${id}`, admin.cookie)).statusCode).toBe(204);
    for (const value of [body.phone, "Jamais Invite", "jamais.invite@example.test"])
      expect(await holding(value), value).toEqual([]);
    expect(await listed(admin)).toHaveLength(2);
    expect(
      (await call("PATCH", `/v1/me/team/${id}`, admin.cookie, { role: "admin" })).statusCode,
    ).toBe(404);
    // the same call, with the same key and body, is made again
    const again = await call("POST", "/v1/me/team", admin.cookie, body, key);
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json().account_id).not.toBe(id);
    expect(await invitationRows(company)).toHaveLength(2);
  });

  it("EX12 PRO-01: a removed person who used the account (password, Google or a verified phone) keeps it", async () => {
    const { admin } = await team();
    for (const used of [
      "password_hash = 'x'",
      "google_sub = 'g-' || id::text",
      "phone_verified_at = now()",
    ]) {
      const { id } = await unused(admin.company);
      await q(`update core.accounts set ${used} where id = $1`, [id]);
      const before = await account(id);
      expect((await call("DELETE", `/v1/me/team/${id}`, admin.cookie)).statusCode).toBe(204);
      expect(await account(id), used).toEqual(before);
    }
  });

  it("EX12 PRO-01: a password reset that commits during the removal keeps the account", async () => {
    const { admin } = await team();
    const { id } = await unused(admin.company);
    await q("begin");
    let removal: Promise<{ statusCode: number }>;
    try {
      await q("update core.accounts set password_hash = 'x' where id = $1", [id]);
      removal = call("DELETE", `/v1/me/team/${id}`, admin.cookie).then((r) => r);
      // the removal waits for the account row
      await new Promise((done) => setTimeout(done, 300));
    } finally {
      await q("commit");
    }
    expect((await removal).statusCode).toBe(204);
    expect(await account(id)).toMatchObject({ status: "active", password_hash: "x" });
  });

  const close = async (who: Who) =>
    call("DELETE", "/v1/me", who.cookie, await closingPassword({ query: q }, who.id));
  const activeAdmins = async (company: string) =>
    Number(
      (
        await q(
          "select count(*) as n from core.company_members m join core.accounts a on a.id = m.account_id where m.company_id = $1 and m.role = 'admin' and m.removed_at is null and a.status = 'active'",
          [company],
        )
      ).rows[0].n,
    );

  it("EX12 R105: the last admin cannot close the account while other members remain (409 lastAdmin)", async () => {
    const { company, admin, user } = await team();
    const r = await close(admin);
    expect(codes(r), r.body).toEqual([409, "STATE_CONFLICT", "role", "lastAdmin"]);
    expect((await account(admin.id)).status).toBe("active");
    expect(await activeAdmins(company)).toBe(1);
    // a user closes; then the admin is the only person and closes too
    expect((await close(user)).statusCode).toBe(204);
    expect((await close(admin)).statusCode).toBe(204);
  });

  it("EX12 R105: an admin closes when another admin stays; a removed member does not count as remaining", async () => {
    const a = await team();
    const second = await member(a.company, "admin");
    expect((await close(a.admin)).statusCode).toBe(204);
    expect((await close(second)).statusCode).toBe(409);
    expect((await call("DELETE", `/v1/me/team/${a.user.id}`, second.cookie)).statusCode).toBe(204);
    expect((await close(second)).statusCode).toBe(204);
  });

  it("EX12: closing and removing at the same time never leave members without an admin", async () => {
    for (let i = 0; i < 6; i++) {
      const { company, admin } = await team();
      const other = await member(company, "admin");
      // even runs: B removes A while A closes; odd runs: A removes B while A closes
      const [x, y] = await Promise.all([
        close(admin),
        i % 2 === 0
          ? call("DELETE", `/v1/me/team/${admin.id}`, other.cookie)
          : call("DELETE", `/v1/me/team/${other.id}`, admin.cookie),
      ]);
      expect([204, 401, 403, 404, 409], `${x.body} ${y.body}`).toContain(x.statusCode);
      expect([204, 401, 403, 404, 409], `${x.body} ${y.body}`).toContain(y.statusCode);
      expect(await activeAdmins(company), `${x.body} ${y.body}`).toBe(1);
    }
  });

  it("EX12 PRO-01: a member removed while the password is being checked is refused like an unknown account", async () => {
    const { user } = await team();
    const signInAs = (identifier: string) =>
      call("POST", "/v1/sessions", undefined, { identifier, password: PASSWORD });
    const real = passwords.verify.bind(passwords);
    const spy = vi.spyOn(passwords, "verify").mockImplementationOnce(async (stored, given) => {
      await q("update core.company_members set removed_at = now() where account_id = $1", [
        user.id,
      ]);
      return real(stored, given);
    });
    const refused = await signInAs(user.phone);
    spy.mockRestore();
    const unknown = await signInAs(nextPhone());
    const answer = (r: typeof refused) => [
      r.statusCode,
      { ...r.json().error, request_id: undefined, trace_id: undefined },
    ];
    expect(answer(refused)).toEqual(answer(unknown));
  });

  it("every definer role that resolves a company ignores a removed membership", async () => {
    const { user } = await team();
    for (const role of [
      "fastgo_public_reader",
      "fastgo_order_writer",
      "fastgo_invoice_writer",
      "fastgo_claim_writer",
    ]) {
      const seen = async () => {
        await q("begin");
        try {
          await q(`set local role ${role}`);
          await q("select set_config('app.user_id', $1, true)", [user.id]);
          return (
            await q("select account_id from core.company_members where account_id = $1", [user.id])
          ).rowCount;
        } finally {
          await q("rollback");
        }
      };
      expect(await seen(), role).toBe(1);
      await q("update core.company_members set removed_at = now() where account_id = $1", [
        user.id,
      ]);
      expect(await seen(), role).toBe(0);
      await q("update core.company_members set removed_at = null where account_id = $1", [user.id]);
    }
  });

  it("EX12 PRO-01: a removed member is refused like an unknown account, by password and by Google", async () => {
    const { admin, user } = await team();
    const bySub = await member(admin.company, "user");
    const sub = `g-${randomUUID()}`;
    await q("update core.accounts set google_sub = $2 where id = $1", [bySub.id, sub]);
    // found by e-mail only: no Google identity yet
    const byEmail = `g-${randomUUID()}`;
    await q("update core.accounts set email = $2 where id = $1", [
      user.id,
      `${byEmail}@example.test`,
    ]);
    // #213: only a proved e-mail is found by a Google sign-in (a second statement: the trigger drops the proof of a changed e-mail)
    await q("update core.accounts set email_verified_at = now() where id = $1", [user.id]);
    for (const who of [user, bySub])
      expect((await call("DELETE", `/v1/me/team/${who.id}`, admin.cookie)).statusCode).toBe(204);

    const signInAs = (identifier: string) =>
      call("POST", "/v1/sessions", undefined, { identifier, password: PASSWORD });
    const refused = await signInAs(user.phone);
    const unknown = await signInAs(nextPhone());
    // the same answer but for the id of the request
    const answer = (r: typeof refused) => [
      r.statusCode,
      { ...r.json().error, request_id: undefined, trace_id: undefined },
    ];
    expect(answer(refused)).toEqual(answer(unknown));

    const texts = async () =>
      Number((await q("select count(*) as n from core.outbox where topic = 'sms.code'")).rows[0].n);
    const before = await texts();
    for (const credential of [sub, byEmail])
      expect(
        codes(await call("POST", "/v1/sessions/google", undefined, { credential })),
        credential,
      ).toEqual([401, "AUTH_REQUIRED", "credential", "invalidCredentials"]);
    // nothing is sent and nothing is joined for the person found by e-mail
    expect(await texts()).toBe(before);
    expect(
      (await q("select google_sub from core.accounts where id = $1", [user.id])).rows[0],
    ).toEqual({ google_sub: null });
  });

  it("EX12 PRO-01: inviting the phone of a removed member brings the membership back with the role given", async () => {
    const { company, admin, user } = await team();
    await q("update core.accounts set email = 'revenu@example.test' where id = $1", [user.id]);
    const account = async () =>
      (
        await q(
          "select full_name, email, password_hash, phone_verified_at from core.accounts where id = $1",
          [user.id],
        )
      ).rows[0] as Json;
    const kept = await account();
    for (const email of ["revenu@example.test", "autre@example.test", null]) {
      expect((await call("DELETE", `/v1/me/team/${user.id}`, admin.cookie)).statusCode).toBe(204);
      const before = await accountsCount();
      const r = await call("POST", "/v1/me/team", admin.cookie, {
        name: "Autre Nom",
        phone: user.phone,
        role: "admin",
        ...(email ? { email } : {}),
      });
      expect(r.statusCode, r.body).toBe(201);
      expect(r.json()).toMatchObject({
        account_id: user.id,
        name: "Membre Fictif",
        email: "revenu@example.test",
        role: "admin",
        password_set: true,
      });
      expect(await accountsCount()).toBe(before);
      expect(await account()).toEqual(kept);
      expect(await memberRow(company, user.id)).toEqual({ role: "admin", removed_at: null });
    }
    const back = await call("POST", "/v1/sessions", undefined, {
      identifier: user.phone,
      password: PASSWORD,
    });
    expect(back.statusCode, back.body).toBe(201);
    // a current member is still taken
    expect(
      codes(await call("POST", "/v1/me/team", admin.cookie, invitation({ phone: user.phone }))),
    ).toEqual([422, "RULE_REFUSED", "phone", "phoneTaken"]);
  });

  it("EX12 PRO-01: 20 invites per company per rolling hour, then 429 with Retry-After; a replay is not counted", async () => {
    const { admin, user } = await team();
    const other = await team();
    const invite = (who: Who, over: Json = {}, key?: string) =>
      call("POST", "/v1/me/team", who.cookie, invitation(over), key);
    const key = randomUUID();
    const body = invitation();
    later = 0;
    expect((await call("POST", "/v1/me/team", admin.cookie, body, key)).statusCode).toBe(201);
    // a refused invite counts; a `user` (403) counts for nothing
    expect((await invite(admin, { phone: user.phone })).statusCode).toBe(422);
    expect((await invite(user)).statusCode).toBe(403);
    later = 30 * 60_000;
    for (let i = 0; i < 18; i++) expect((await invite(admin)).statusCode, `${i}`).toBe(201);
    const before = await invitationRows(admin.company);
    const over = await invite(admin);
    expect(codes(over).slice(0, 2)).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    const wait = Number(over.headers["retry-after"]);
    expect(wait).toBeGreaterThan(29 * 60);
    expect(wait).toBeLessThanOrEqual(30 * 60);
    expect(await invitationRows(admin.company)).toEqual(before);
    expect((await call("POST", "/v1/me/team", admin.cookie, body, key)).statusCode).toBe(201);
    expect((await invite(other.admin)).statusCode).toBe(201);
    // the two of the first minute leave the window, not the eighteen of half an hour later
    later = 61 * 60_000;
    for (let i = 0; i < 2; i++) expect((await invite(admin)).statusCode).toBe(201);
    expect((await invite(admin)).statusCode).toBe(429);
    later = 0;
  });

  it("R202 PRO-01: another admin of the company with the same key does not get the stored answer", async () => {
    const { company, admin } = await team();
    const second = await member(company, "admin");
    const plain = await member(company, "user");
    const body = invitation();
    const key = randomUUID();
    expect((await call("POST", "/v1/me/team", admin.cookie, body, key)).statusCode).toBe(201);
    expect((await call("POST", "/v1/me/team", plain.cookie, body, key)).statusCode).toBe(403);
    expect(codes(await call("POST", "/v1/me/team", second.cookie, body, key))).toEqual([
      422,
      "RULE_REFUSED",
      "phone",
      "alreadyInvited",
    ]);
  });

  it("only admin and user are roles; a new merchant sign-up is admin", async () => {
    const { user } = await team();
    await expect(
      q("update core.company_members set role = 'owner' where account_id = $1", [user.id]),
    ).rejects.toThrow(/company_members_role/);
    const made = (
      await q(
        `select new_account_id as a, new_company_id as c from core.create_account('merchant', 'Commerce Fictif', $1, null, 'x', 'fr', 'Commerce Fictif')`,
        [nextPhone()],
      )
    ).rows[0];
    expect((await memberRow(made.c, made.a)).role).toBe("admin");
  });
});

describe("PRO-03 EX12 the pickup points", () => {
  const point = (over: Json = {}) => ({
    label: "Entrepot",
    text: "3 Rue Fictive",
    landmark: "Porte bleue",
    ...over,
  });
  const create = (who: Who, over: Json = {}) =>
    call("POST", "/v1/me/pickup-points", who.cookie, point(over));
  const list = async (who: Who) =>
    (await call("GET", "/v1/me/pickup-points", who.cookie)).json() as Json[];
  const row = async (id: string) =>
    (await q("select * from core.addresses where id = $1", [id])).rows[0] as Json;

  it("an admin adds, changes and deletes; any member reads; the address book never shows them", async () => {
    const { company, admin, user } = await team();
    const made = await create(admin, { label: "  Entrepot  ", landmark: undefined });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().id as string;
    expect(made.json()).toEqual({
      id,
      label: "Entrepot",
      text: "3 Rue Fictive",
      landmark: "",
      pin: null,
      is_default: false,
    });
    expect(await row(id)).toMatchObject({
      owner_company_id: company,
      is_pickup_point: true,
      zone_id: null,
      archived_at: null,
    });
    const second = (await create(admin, { label: "Boutique" })).json().id as string;
    expect((await list(user)).map((p) => p.id)).toEqual([id, second]);
    expect((await call("GET", "/v1/me/addresses", admin.cookie)).json()).toEqual([]);
    const book = await call("PATCH", `/v1/me/addresses/${id}`, user.cookie, point());
    expect(book.statusCode).toBe(404);
    const changed = await call(
      "PATCH",
      `/v1/me/pickup-points/${id}`,
      admin.cookie,
      point({ text: "9 Rue Neuve" }),
    );
    expect([changed.statusCode, changed.json().text]).toEqual([200, "9 Rue Neuve"]);
    for (let i = 0; i < 2; i++)
      expect((await call("DELETE", `/v1/me/pickup-points/${id}`, admin.cookie)).statusCode).toBe(
        204,
      );
    expect((await row(id)).archived_at).not.toBeNull();
    expect((await list(admin)).map((p) => p.id)).toEqual([second]);
    expect(
      (await call("PATCH", `/v1/me/pickup-points/${id}`, admin.cookie, point())).statusCode,
    ).toBe(404);
  });

  const PIN = { x: 10.05, y: 36.05 };
  const patch = (who: Who, id: string, over: Json = {}) =>
    call("PATCH", `/v1/me/pickup-points/${id}`, who.cookie, point(over));

  it("PRO-03 CMD-02 R209: a pin is kept on create and listed; a PATCH replaces or removes it, and an omitted pin stays only with the same text", async () => {
    const { admin } = await team();
    const made = await create(admin, { pin: PIN });
    expect([made.statusCode, made.json().pin]).toEqual([201, PIN]);
    const id = made.json().id as string;
    const pinOf = async () => (await list(admin))[0]!.pin;
    expect(await pinOf()).toEqual(PIN);
    // omitted, the same text once trimmed: the stored pin stays
    const kept = await patch(admin, id, { label: "Depot", text: "  3 Rue Fictive " });
    expect([kept.statusCode, kept.json().pin]).toEqual([200, PIN]);
    // a value replaces
    const other = { x: 10.06, y: 36.04 };
    expect((await patch(admin, id, { pin: other })).json().pin).toEqual(other);
    expect(await pinOf()).toEqual(other);
    // null removes
    expect((await patch(admin, id, { pin: null })).json().pin).toBeNull();
    expect((await row(id)).location).toBeNull();
    // omitted with another text: removed
    await patch(admin, id, { pin: PIN });
    expect((await patch(admin, id, { text: "9 Rue Neuve" })).json().pin).toBeNull();
    expect((await row(id)).location).toBeNull();
  });

  it("EX12 CMD-02: a user (403) and another company (404) who send a pin leave it unmoved", async () => {
    const a = await team();
    const b = await team();
    const id = (await create(a.admin, { pin: PIN })).json().id as string;
    const moved = { pin: { x: 10.09, y: 36.09 } };
    expect((await patch(a.user, id, moved)).statusCode).toBe(403);
    expect((await patch(b.admin, id, moved)).statusCode).toBe(404);
    expect((await list(a.admin))[0]!.pin).toEqual(PIN);
  });

  it("EX12: a user writes no pickup point (403)", async () => {
    const { admin, user } = await team();
    const id = (await create(admin)).json().id as string;
    for (const r of [
      await create(user),
      await call("PATCH", `/v1/me/pickup-points/${id}`, user.cookie, point({ text: "Autre" })),
      await call("DELETE", `/v1/me/pickup-points/${id}`, user.cookie),
    ])
      expect(codes(r).slice(0, 2), r.body).toEqual([403, "ACCESS_DENIED"]);
    expect((await list(admin)).map((p) => p.text)).toEqual(["3 Rue Fictive"]);
  });

  it("EX12: another company's point is a 404 like an unknown id, and is not listed; an ordinary address is not a point", async () => {
    const a = await team();
    const b = await team();
    const theirs = (await create(b.admin)).json().id as string;
    const ordinary = (
      await q(
        "insert into core.addresses (owner_company_id, line) values ($1, 'Rue X') returning id",
        [a.company],
      )
    ).rows[0].id as string;
    for (const id of [theirs, ordinary, randomUUID()]) {
      expect(
        (await call("PATCH", `/v1/me/pickup-points/${id}`, a.admin.cookie, point())).statusCode,
      ).toBe(404);
      expect((await call("DELETE", `/v1/me/pickup-points/${id}`, a.admin.cookie)).statusCode).toBe(
        404,
      );
    }
    expect(await list(a.admin)).toEqual([]);
    expect((await row(theirs)).archived_at).toBeNull();
    expect((await row(ordinary)).archived_at).toBeNull();
  });

  const setDefault = (who: Who, id: string) =>
    call("POST", `/v1/me/pickup-points/${id}/default`, who.cookie);
  const defaults = async (who: Who) =>
    (await list(who)).filter((p) => p.is_default).map((p) => p.id);

  it("EX12 PRO-03: an admin sets the default point, the next one replaces it, and a repeat is 204", async () => {
    const { admin, user } = await team();
    const one = (await create(admin)).json().id as string;
    const two = (await create(admin, { label: "Boutique" })).json().id as string;
    expect(await defaults(admin)).toEqual([]);
    expect((await setDefault(admin, one)).statusCode).toBe(204);
    expect(await defaults(user)).toEqual([one]);
    for (let i = 0; i < 2; i++) expect((await setDefault(admin, two)).statusCode).toBe(204);
    expect(await defaults(user)).toEqual([two]);
    expect((await list(user)).map((p) => p.id)).toEqual([one, two]);
    const changed = await patch(admin, two, { text: "9 Rue Neuve" });
    expect(changed.json().is_default).toBe(true);
  });

  it("EX12 PRO-03: a user (403) and another company (404) move no default", async () => {
    const a = await team();
    const b = await team();
    const kept = (await create(a.admin)).json().id as string;
    const other = (await create(a.admin)).json().id as string;
    await setDefault(a.admin, kept);
    expect(codes(await setDefault(a.user, other)).slice(0, 2)).toEqual([403, "ACCESS_DENIED"]);
    const theirs = (await create(b.admin)).json().id as string;
    for (const id of [theirs, randomUUID()])
      expect((await setDefault(a.admin, id)).statusCode).toBe(404);
    expect(await defaults(a.admin)).toEqual([kept]);
    expect((await row(theirs)).is_default).toBe(false);
  });

  it("EX12 PRO-03: a deleted point is 404 and the default stays; deleting the default leaves none", async () => {
    const { admin } = await team();
    const kept = (await create(admin)).json().id as string;
    const gone = (await create(admin)).json().id as string;
    await setDefault(admin, kept);
    await call("DELETE", `/v1/me/pickup-points/${gone}`, admin.cookie);
    expect((await setDefault(admin, gone)).statusCode).toBe(404);
    expect(await defaults(admin)).toEqual([kept]);
    expect((await call("DELETE", `/v1/me/pickup-points/${kept}`, admin.cookie)).statusCode).toBe(
      204,
    );
    expect(await row(kept)).toMatchObject({ is_default: false });
    expect(await defaults(admin)).toEqual([]);
  });

  it("EX12 PRO-03: an API older than the column can still delete the default point, and another one takes its place", async () => {
    const { admin } = await team();
    const old = (await create(admin)).json().id as string;
    const next = (await create(admin)).json().id as string;
    await setDefault(admin, old);
    await q("update core.addresses set archived_at = now() where id = $1", [old]);
    expect(await defaults(admin)).toEqual([]);
    expect((await setDefault(admin, next)).statusCode).toBe(204);
    expect(await defaults(admin)).toEqual([next]);
  });

  it("EX12 PRO-03: two defaults set at once leave exactly one", async () => {
    const { admin } = await team();
    const one = (await create(admin)).json().id as string;
    const two = (await create(admin)).json().id as string;
    for (let i = 0; i < 5; i++) {
      const done = await Promise.all([setDefault(admin, one), setDefault(admin, two)]);
      expect(done.map((r) => r.statusCode)).toEqual([204, 204]);
      expect(await defaults(admin)).toHaveLength(1);
    }
  });

  it("a blank text is 400, nothing written", async () => {
    const { admin } = await team();
    expect(codes(await create(admin, { text: "  " }))).toEqual([
      400,
      "VALIDATION_FAILED",
      "text",
      "minLength",
    ]);
    expect(await list(admin)).toEqual([]);
  });
});
