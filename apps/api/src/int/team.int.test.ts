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
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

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
/** Moved forward by the tests of the hourly invite cap. */
let later = 0;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  await passwords.ready();
  hash = await passwords.hash(PASSWORD);
  const deps = {
    db: appDb,
    redis,
    authSecret: SECRET,
    totpKey: Buffer.alloc(32, 6),
    passwords,
    // the credential is the Google `sub` itself
    google: { verify: async (sub: string) => ({ sub, email: `${sub}@example.test`, name: null }) },
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merchants = merchantsOptions({
    db: appDb,
    redis,
    now: () => new Date(Date.now() + later),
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
const accountsCount = async () =>
  Number((await q("select count(*) as n from core.accounts")).rows[0].n);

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

  it("an admin invites: a merchant account with no password, not verified, a member of the company", async () => {
    const { company, admin } = await team();
    const body = invitation({ email: "invite@example.test", role: "admin", name: "  Sami Test  " });
    const r = await call("POST", "/v1/me/team", admin.cookie, body);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({
      name: "Sami Test",
      phone: body.phone,
      email: "invite@example.test",
      role: "admin",
      password_set: false,
    });
    const a = (
      await q(
        "select kind, role, status, password_hash, phone_verified_at from core.accounts where id = $1",
        [r.json().account_id],
      )
    ).rows[0];
    expect(a).toEqual({
      kind: "merchant",
      role: "merchant",
      status: "active",
      password_hash: null,
      phone_verified_at: null,
    });
    expect((await memberRow(company, r.json().account_id)).role).toBe("admin");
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

  it("R101: a taken phone or e-mail is 422, nothing written", async () => {
    const { admin, user } = await team();
    await q("update core.accounts set email = 'pris@example.test' where id = $1", [user.id]);
    const before = await accountsCount();
    expect(
      codes(await call("POST", "/v1/me/team", admin.cookie, invitation({ phone: user.phone }))),
    ).toEqual([422, "RULE_REFUSED", "phone", "phoneTaken"]);
    expect(
      codes(
        await call("POST", "/v1/me/team", admin.cookie, invitation({ email: "PRIS@example.test" })),
      ),
    ).toEqual([422, "RULE_REFUSED", "email", "emailTaken"]);
    expect(await accountsCount()).toBe(before);
  });

  it("a blank name is 400", async () => {
    const { admin } = await team();
    expect(
      codes(await call("POST", "/v1/me/team", admin.cookie, invitation({ name: "   " }))),
    ).toEqual([400, "VALIDATION_FAILED", "name", "minLength"]);
  });

  it("R202: the same key replays the first answer, one account; another body is KEY_REUSED", async () => {
    const { admin } = await team();
    const body = invitation();
    const key = randomUUID();
    const first = await call("POST", "/v1/me/team", admin.cookie, body, key);
    const before = await accountsCount();
    const again = await call("POST", "/v1/me/team", admin.cookie, body, key);
    expect([again.statusCode, again.json()]).toEqual([201, first.json()]);
    expect(await accountsCount()).toBe(before);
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
    const google = () => call("POST", "/v1/sessions/google", undefined, { credential: sub });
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

  it("EX12 PRO-01 R105: removing a never-used invite erases the person; phone and e-mail are free again", async () => {
    const { company, admin } = await team();
    const other = await team();
    const body = { ...invitation({ name: "Jamais Venu" }), email: "jamais.venu@example.test" };
    const key = randomUUID();
    const first = (await call("POST", "/v1/me/team", admin.cookie, body, key)).json();
    const id = first.account_id as string;
    await q(
      "insert into core.outbox (topic, payload) values ('sms.code', jsonb_build_object('phone', $1::text, 'code', '000000'))",
      [body.phone],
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
    for (const value of [body.phone, "Jamais Venu", "jamais.venu@example.test"])
      expect(await holding(value), value).toEqual([]);

    // the same invite, with the same key and body, is made again: a NEW account with what is sent now
    const again = await call("POST", "/v1/me/team", admin.cookie, body, key);
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json().account_id).not.toBe(id);
    expect(again.json()).toMatchObject({ name: "Jamais Venu", email: body.email });

    // removed again: another company can invite them, and they can sign up
    const second = again.json().account_id as string;
    expect((await call("DELETE", `/v1/me/team/${second}`, admin.cookie)).statusCode).toBe(204);
    const elsewhere = await call("POST", "/v1/me/team", other.admin.cookie, body);
    expect(elsewhere.statusCode, elsewhere.body).toBe(201);
    const third = elsewhere.json().account_id as string;
    expect((await call("DELETE", `/v1/me/team/${third}`, other.admin.cookie)).statusCode).toBe(204);
    await expect(
      q("select * from core.create_account('individual', 'Jamais Venu', $1, $2, 'x', 'fr', null)", [
        body.phone,
        body.email,
      ]),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  it("EX12 PRO-01: an invited person who used the account (password, Google or a verified phone) keeps it", async () => {
    const { admin } = await team();
    for (const used of [
      "password_hash = 'x'",
      "google_sub = 'g-' || id::text",
      "phone_verified_at = now()",
    ]) {
      const id = (await call("POST", "/v1/me/team", admin.cookie, invitation())).json().account_id;
      await q(`update core.accounts set ${used} where id = $1`, [id]);
      const before = await account(id);
      expect((await call("DELETE", `/v1/me/team/${id}`, admin.cookie)).statusCode).toBe(204);
      expect(await account(id), used).toEqual(before);
    }
  });

  it("EX12 PRO-01: a password reset that commits during the removal keeps the account", async () => {
    const { admin } = await team();
    const id = (await call("POST", "/v1/me/team", admin.cookie, invitation())).json().account_id;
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

  const close = (who: Who) => call("DELETE", "/v1/me", who.cookie);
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

  it("EX12 PRO-01: a member removed from another company stays phoneTaken", async () => {
    const a = await team();
    const b = await team();
    expect((await call("DELETE", `/v1/me/team/${b.user.id}`, b.admin.cookie)).statusCode).toBe(204);
    expect(
      codes(await call("POST", "/v1/me/team", a.admin.cookie, invitation({ phone: b.user.phone }))),
    ).toEqual([422, "RULE_REFUSED", "phone", "phoneTaken"]);
    expect((await memberRow(b.company, b.user.id)).removed_at).not.toBeNull();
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
    // a refused invite counts (it tells that a phone has an account); a `user` (403) counts for nothing
    expect((await invite(admin, { phone: user.phone })).statusCode).toBe(422);
    expect((await invite(user)).statusCode).toBe(403);
    later = 30 * 60_000;
    for (let i = 0; i < 18; i++) expect((await invite(admin)).statusCode, `${i}`).toBe(201);
    const before = await accountsCount();
    const over = await invite(admin);
    expect(codes(over).slice(0, 2)).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    const wait = Number(over.headers["retry-after"]);
    expect(wait).toBeGreaterThan(29 * 60);
    expect(wait).toBeLessThanOrEqual(30 * 60);
    expect(await accountsCount()).toBe(before);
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
      "phoneTaken",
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
