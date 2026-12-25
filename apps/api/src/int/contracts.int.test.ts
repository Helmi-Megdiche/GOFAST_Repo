/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// MER1 (PRO-01, CMD-05, R104, T36): the merchant contracts over HTTP, against a real database and Redis. Operations or admin prepares, operations
// approves (admin cannot). The end to end of T36 (an order on account) is in orders.api.int.test.ts.

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, merchantsOptions({ db: appDb, redis }));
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
const post = (url: string, body: unknown, cookie?: string, key: string = randomUUID()) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.36.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {}),
      "idempotency-key": key,
    },
  });

type Who = { id: string; cookie: string; company?: string; address?: string; recipient?: string };
async function signIn(id: string, role: string): Promise<string> {
  const customer = role === "individual" || role === "merchant";
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await q(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  return new SessionStore(redis).create(id, !customer, validFrom, driver);
}
async function person(role: string, company?: string): Promise<Who> {
  const id = await account(testDb, role);
  let companyId = company;
  if (role === "merchant") {
    companyId ??= (
      await q(
        `insert into core.companies (legal_name, tax_number) values ('Societe Fictive', 'TN-FAKE-77') returning id`,
      )
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [companyId, id],
    );
  }
  return { id, cookie: await signIn(id, role), company: companyId };
}

const get = (url: string, cookie: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.36.0.2",
    headers: { cookie: `session=${cookie}` },
  });
const codes = (r: { statusCode: number; json: () => any }) => [
  r.statusCode,
  r.json().error?.code,
  r.json().error?.fields?.[0]?.reason,
];
const company = async (name = "Boutique Fictive") =>
  (await q("insert into core.companies (legal_name) values ($1) returning id", [name])).rows[0]
    .id as string;
const row = async (id: string) =>
  (await q("select * from core.contracts where id = $1", [id])).rows[0] as Json;
const terms = (company_id: string, over: Json = {}) => ({
  company_id,
  credit_limit_millimes: 5_000_000,
  payment_terms_days: 30,
  cod_cycle: "weekly",
  ...over,
});

let ops: Who;
let admin: Who;
let sc: Who;
let acct: Who;
let mgmt: Who;
beforeAll(async () => {
  ops = await person("operations");
  admin = await person("admin");
  sc = await person("customer_service");
  acct = await person("accountant");
  mgmt = await person("management");
});
const create = (co: string, who = ops, over: Json = {}, key?: string) =>
  post("/v1/contracts", terms(co, over), who.cookie, key);
const approve = (id: string, who = ops, key?: string) =>
  post(`/v1/contracts/${id}/approve`, undefined, who.cookie, key);

describe("R104 T36: preparing a contract (createContract)", () => {
  it("T36 R104: operations and admin prepare a draft; the answer carries the terms, the company name and the preparer; nothing is approved", async () => {
    const co = await company("Societe Alpha");
    for (const who of [ops, admin]) {
      const res = await create(co, who);
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        company_id: co,
        company_name: "Societe Alpha",
        status: "draft",
        credit_limit_millimes: 5_000_000,
        payment_terms_days: 30,
        cod_cycle: "weekly",
        created_by: who.id,
        approved_by: null,
        approved_at: null,
        ended_at: null,
      });
    }
    expect(
      (await q("select count(*)::int as n from core.contracts where company_id = $1", [co])).rows[0]
        .n,
    ).toBe(2);
  });

  it("T36 R104: a limit of 0 and the bounds of the terms are accepted; every other role is 403, a merchant too; nothing written", async () => {
    const co = await company();
    expect(
      (
        await create(co, ops, {
          credit_limit_millimes: 0,
          payment_terms_days: 0,
          cod_cycle: "weekly",
        })
      ).statusCode,
    ).toBe(201);
    expect((await create(co, ops, { payment_terms_days: 365 })).statusCode).toBe(201);
    const merchant = await person("merchant", co);
    for (const who of [merchant, sc, acct, mgmt])
      expect((await create(co, who)).statusCode).toBe(403);
    expect((await create(co, ops, { payment_terms_days: 366 })).statusCode).toBe(400);
    expect((await create(co, ops, { credit_limit_millimes: -1 })).statusCode).toBe(400);
    expect((await create(co, ops, { cod_cycle: "daily" })).statusCode).toBe(400);
    expect(
      (await q("select count(*)::int as n from core.contracts where company_id = $1", [co])).rows[0]
        .n,
    ).toBe(2);
  });

  it("R104: an unknown or a closed company is 404, nothing written", async () => {
    const closed = await company("Fermee");
    await q("update core.companies set status = 'closed' where id = $1", [closed]);
    for (const id of [randomUUID(), closed]) {
      expect(codes(await create(id))).toEqual([404, "NOT_FOUND", undefined]);
    }
    expect(
      (await q("select count(*)::int as n from core.contracts where company_id = $1", [closed]))
        .rows[0].n,
    ).toBe(0);
  });

  it("R202: the same key and content answers the same contract once; the same key with other content is KEY_REUSED", async () => {
    const co = await company();
    const key = randomUUID();
    const first = await create(co, ops, {}, key);
    const again = await create(co, ops, {}, key);
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json()).toEqual(first.json());
    const other = await create(co, ops, { payment_terms_days: 45 }, key);
    expect(codes(other).slice(0, 2)).toEqual([409, "KEY_REUSED"]);
    expect(
      (await q("select count(*)::int as n from core.contracts where company_id = $1", [co])).rows[0]
        .n,
    ).toBe(1);
  });
});

describe("R104 T36: approving a contract (approveContract)", () => {
  it("T36 R104: operations approves a draft; admin, a merchant and the other roles are 403 and the draft stays a draft", async () => {
    const co = await company();
    const id = (await create(co, admin)).json().id as string;
    const merchant = await person("merchant", co);
    for (const who of [admin, merchant, sc, acct, mgmt])
      expect((await approve(id, who)).statusCode).toBe(403);
    expect((await row(id)).status).toBe("draft");
    const res = await approve(id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id,
      status: "approved",
      approved_by: ops.id,
      ended_at: null,
    });
    expect(res.json().approved_at).not.toBeNull();
  });

  it("R104: an unknown contract is 404; an approved or ended one is 409 notDraft", async () => {
    expect(codes(await approve(randomUUID())).slice(0, 2)).toEqual([404, "NOT_FOUND"]);
    const co = await company();
    const id = (await create(co)).json().id as string;
    expect((await approve(id)).statusCode).toBe(200);
    expect(codes(await approve(id))).toEqual([409, "STATE_CONFLICT", "notDraft"]);
    const next = (await create(co)).json().id as string;
    expect((await approve(next)).statusCode).toBe(200);
    expect((await row(id)).status).toBe("ended");
    expect(codes(await approve(id))).toEqual([409, "STATE_CONFLICT", "notDraft"]);
  });

  it("T36 R104: approving a second contract ends the first in the same transaction: one approved per company, the other company untouched", async () => {
    const co = await company();
    const other = await company();
    const a = (await create(co)).json().id as string;
    const b = (await create(co, ops, { credit_limit_millimes: 9_000_000 })).json().id as string;
    const o = (await create(other)).json().id as string;
    await approve(o);
    expect((await approve(a)).statusCode).toBe(200);
    const res = await approve(b);
    expect(res.statusCode).toBe(200);
    const [ra, rb, ro] = [await row(a), await row(b), await row(o)];
    expect([ra.status, rb.status, ro.status]).toEqual(["ended", "approved", "approved"]);
    expect(ra.ended_at.toISOString()).toBe(rb.approved_at.toISOString());
    expect(ra.approved_by).toBe(ops.id);
    expect(Number(rb.credit_limit_millimes)).toBe(9_000_000);
    expect(
      (
        await q(
          "select count(*)::int as n from core.contracts where company_id = $1 and status = 'approved'",
          [co],
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it("R104: a draft of a company closed since is 409 companyClosed and stays a draft", async () => {
    const co = await company();
    const id = (await create(co)).json().id as string;
    await q("update core.companies set status = 'closed' where id = $1", [co]);
    expect(codes(await approve(id))).toEqual([409, "STATE_CONFLICT", "companyClosed"]);
    expect((await row(id)).status).toBe("draft");
  });

  it("R202: the same key answers the same approval; the same key on another contract is KEY_REUSED", async () => {
    const co = await company();
    const id = (await create(co)).json().id as string;
    const id2 = (await create(co)).json().id as string;
    const key = randomUUID();
    const first = await approve(id, ops, key);
    const again = await approve(id, ops, key);
    expect([first.statusCode, again.statusCode]).toEqual([200, 200]);
    expect(again.json()).toEqual(first.json());
    expect(codes(await approve(id2, ops, key)).slice(0, 2)).toEqual([409, "KEY_REUSED"]);
    expect((await row(id2)).status).toBe("draft");
  });
});

describe("R104 T36: reading contracts (listContracts)", () => {
  it("T36: a merchant reads only its own company's contracts (drafts included), whatever the others hold", async () => {
    const mine = await company("Ma societe");
    const theirs = await company("Autre societe");
    const merchant = await person("merchant", mine);
    const stranger = await person("merchant", theirs);
    const d = (await create(mine)).json().id as string;
    const t = (await create(theirs)).json().id as string;
    const list = (await get("/v1/contracts", merchant.cookie)).json();
    expect(list.items.map((c: Json) => c.id)).toEqual([d]);
    expect(list.items[0].company_name).toBe("Ma societe");
    expect(
      (await get("/v1/contracts", stranger.cookie)).json().items.map((c: Json) => c.id),
    ).toEqual([t]);
  });

  it("T36: company_id is a staff filter: a merchant gets 400 staffOnly (its own id too); staff filter by company and status", async () => {
    const co = await company();
    const merchant = await person("merchant", co);
    expect(codes(await get(`/v1/contracts?company_id=${co}`, merchant.cookie))).toEqual([
      400,
      "VALIDATION_FAILED",
      "staffOnly",
    ]);
    const a = (await create(co)).json().id as string;
    const b = (await create(co)).json().id as string;
    await approve(b);
    for (const who of [ops, admin, acct, mgmt]) {
      const all = (await get(`/v1/contracts?company_id=${co}`, who.cookie)).json();
      expect(all.items.map((c: Json) => c.id)).toEqual([b, a]);
    }
    const drafts = (await get(`/v1/contracts?company_id=${co}&status=draft`, ops.cookie)).json();
    expect(drafts.items.map((c: Json) => c.id)).toEqual([a]);
    const both = (
      await get(`/v1/contracts?company_id=${co}&status=draft&status=approved`, ops.cookie)
    ).json();
    expect(both.items).toHaveLength(2);
    for (const who of [sc]) expect((await get("/v1/contracts", who.cookie)).statusCode).toBe(403);
  });

  it("the pages follow one cursor, newest first; a cursor that is not ours is 400", async () => {
    const co = await company();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.unshift((await create(co)).json().id as string);
    const p1 = (await get(`/v1/contracts?company_id=${co}&limit=2`, ops.cookie)).json();
    expect(p1.items.map((c: Json) => c.id)).toEqual(ids.slice(0, 2));
    expect(p1.next_cursor).not.toBeNull();
    const p2 = (
      await get(`/v1/contracts?company_id=${co}&limit=2&cursor=${p1.next_cursor}`, ops.cookie)
    ).json();
    expect(p2.items.map((c: Json) => c.id)).toEqual(ids.slice(2));
    expect(p2.next_cursor).toBeNull();
    expect(codes(await get(`/v1/contracts?cursor=bad`, ops.cookie))).toEqual([
      400,
      "VALIDATION_FAILED",
      "invalid",
    ]);
  });

  it("T36 R104: /v1/me tells a merchant the company's real contract state: pending until one is approved, another company's never counts", async () => {
    const [mine, other] = [await company(), await company("Autre Boutique")];
    const [admin, stranger] = [await person("merchant", mine), await person("merchant", other)];
    const user = await person("merchant", mine);
    await q("update core.company_members set role = 'user' where account_id = $1", [user.id]);
    const state = async (who: Who) => (await get("/v1/me", who.cookie)).json().contract;
    expect([await state(admin), await state(user)]).toEqual(["pending", "pending"]);
    const id = (await create(mine)).json().id as string;
    expect(await state(admin)).toBe("pending");
    expect((await approve(id)).statusCode).toBe(200);
    expect([await state(admin), await state(user), await state(stranger)]).toEqual([
      "validated",
      "validated",
      "pending",
    ]);
    // A second approval ends the first: the company still has one approved contract.
    expect((await approve((await create(mine)).json().id as string)).statusCode).toBe(200);
    expect(await state(admin)).toBe("validated");
    await q(
      "update core.contracts set status = 'ended', ended_at = now() where company_id = $1 and status = 'approved'",
      [mine],
    );
    expect(await state(admin)).toBe("pending");
    expect((await get("/v1/me", ops.cookie)).json().contract).toBeNull();
  });

  it("a signed-out call is 401", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/v1/contracts",
      remoteAddress: "10.36.0.3",
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("R104: the table itself (guard trigger, RLS)", () => {
  it("R104: the terms and the company never change, a contract is never deleted or truncated, the owner included", async () => {
    const co = await company();
    const id = (await create(co)).json().id as string;
    await approve(id);
    for (const sql of [
      "update core.contracts set credit_limit_millimes = 1 where id = $1",
      "update core.contracts set payment_terms_days = 1 where id = $1",
      "update core.contracts set cod_cycle = 'monthly' where id = $1",
      "update core.contracts set company_id = gen_random_uuid() where id = $1",
      "update core.contracts set status = 'draft', approved_by = null, approved_at = null where id = $1",
      "delete from core.contracts where id = $1",
    ])
      await expect(q(sql, [id]), sql).rejects.toThrow(/R104|violates/);
    // the foreign key of the price grids (0083) refuses it before the guard does
    await expect(q("truncate core.contracts")).rejects.toThrow(/R104|foreign key/);
    // born draft only; two approved for one company never.
    await expect(
      q(
        "insert into core.contracts (company_id, status, credit_limit_millimes, payment_terms_days, cod_cycle, created_by) values ($1, 'approved', 1, 1, 'weekly', $2)",
        [co, ops.id],
      ),
    ).rejects.toThrow();
    expect((await row(id)).status).toBe("approved");
  });

  it("R104: the app login reads under RLS and writes nothing; the order question answers the company's own merchant and the phone-order staff only", async () => {
    const co = await company();
    const other = await company();
    const id = (await create(co)).json().id as string;
    await approve(id);
    const as = async (
      role: string,
      companyId: string | null,
      text: string,
      values: unknown[] = [],
    ) => {
      const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
      await c.connect();
      try {
        await c.query("begin");
        await c.query(
          "select set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.role', $3, true)",
          [randomUUID(), companyId ?? "", role],
        );
        return (await c.query(text, values)).rows;
      } finally {
        await c.query("rollback").catch(() => undefined);
        await c.end();
      }
    };
    const asked = (role: string, mine: string | null, about: string) =>
      as(role, mine, "select core.company_has_approved_contract($1) as ok", [about]).then(
        (r) => r[0].ok,
      );
    expect(await asked("merchant", co, co)).toBe(true);
    expect(await asked("merchant", other, co)).toBe(false);
    expect(await asked("individual", null, co)).toBe(false);
    expect(await asked("customer_service", null, co)).toBe(false);
    for (const role of ["agent", "operations", "admin"])
      expect(await asked(role, null, co)).toBe(true);
    expect(await asked("operations", null, other)).toBe(false);
    expect(
      (await as("merchant", other, "select id from core.contracts")).map((r) => r.id),
    ).not.toContain(id);
    expect((await as("merchant", co, "select id from core.contracts")).map((r) => r.id)).toContain(
      id,
    );
    expect((await as("customer_service", null, "select id from core.contracts")).length).toBe(0);
    await expect(
      as("operations", null, "update core.contracts set status = 'ended'"),
    ).rejects.toThrow(/permission denied/);
    await expect(as("operations", null, "delete from core.contracts")).rejects.toThrow(
      /permission denied/,
    );
  });
});
