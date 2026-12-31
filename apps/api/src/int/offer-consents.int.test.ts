/* eslint-disable @typescript-eslint/no-explicit-any */
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { customersOptions } from "../customers/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { meOptions } from "../me/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { closingPassword, expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// BO-18 (ZA8): when each person agreed to offers or withdrew, and where. Fake data.

const ORIGIN = "https://gofast.example";

let db: TestDb;
let appDb: Db;
let redis: Redis;
let stopRedis: () => Promise<void>;
let app: NestFastifyApplication;
let ops: string;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) => (await q(text, values)).rows as any[];

beforeAll(async () => {
  db = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(db.url("fastgo_app"), 6);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions(deps),
    meOptions(deps),
    customersOptions(deps),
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
  ops = await signIn(await account(db, "operations"), true);
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await db?.stop();
});

async function signIn(id: string, staff: boolean): Promise<string> {
  const v = await rows(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  return new SessionStore(redis).create(id, staff, v[0].v as string);
}
const call = async (
  method: "GET" | "PATCH" | "DELETE",
  url: string,
  cookie: string,
  body?: unknown,
) => {
  const res = await app.inject({
    method,
    url,
    payload: body as object | undefined,
    headers: { origin: ORIGIN, cookie: `session=${cookie}` },
  });
  return { status: res.statusCode, body: (res.body ? res.json() : {}) as any };
};
const customer = async () => {
  const id = await account(db, "individual");
  return { id, cookie: await signIn(id, false) };
};
const choose = async (cookie: string, notifications: Record<string, boolean>) =>
  expect((await call("PATCH", "/v1/me", cookie, { notifications })).status).toBe(200);
const consents = (id: string) =>
  rows("select agreed, source, at from core.offer_consents where account_id = $1 order by id", [
    id,
  ]);
const record = async (id: string) => {
  const r = await call("GET", `/v1/customer-records/${id}`, ops);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};

describe("BO-18: the date of each agreement", () => {
  it("BO-18: each change of the profile is a dated row; a PATCH that changes nothing is none", async () => {
    const c = await customer();
    const before = Date.now();
    await choose(c.cookie, { offers: true });
    await choose(c.cookie, { offers: true });
    await choose(c.cookie, { sms: false });
    await choose(c.cookie, { offers: false });
    await choose(c.cookie, { offers: true });
    const found = await consents(c.id);
    expect(found.map((r) => [r.agreed, r.source])).toEqual([
      [true, "profile"],
      [false, "profile"],
      [true, "profile"],
    ]);
    for (const r of found) expect(r.at.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("BO-18: a change by another path is kept too, and closing withdraws an agreement", async () => {
    const agreed = await customer();
    const never = await customer();
    await q("update core.accounts set notify_offers = true where id = $1", [agreed.id]);
    for (const c of [agreed, never])
      expect(
        (await call("DELETE", "/v1/me", c.cookie, await closingPassword({ query: q }, c.id)))
          .status,
      ).toBe(204);
    const closedAt = (
      await rows("select closed_at from core.accounts where id = $1", [agreed.id])
    )[0].closed_at;
    const found = await consents(agreed.id);
    expect(found.map((r) => [r.agreed, r.source])).toEqual([
      [true, "other"],
      [false, "account_closed"],
    ]);
    expect(found[1].at).toEqual(closedAt);
    expect(await consents(never.id)).toEqual([]);
  });

  it("BO-18: the rows are only added: no login changes or removes one", async () => {
    const c = await customer();
    await choose(c.cookie, { offers: true });
    const asApp = (text: string) =>
      appDb.withActor({ userId: c.id, role: "individual" } as never, (tx) =>
        tx.execute(sql.raw(text)),
      );
    await expectDbError(
      asApp(
        `insert into core.offer_consents (account_id, agreed, source, at) values ('${c.id}', true, 'other', now())`,
      ),
      /permission denied/,
    );
    for (const text of [
      "update core.offer_consents set agreed = false",
      "delete from core.offer_consents",
    ]) {
      await expectDbError(asApp(text), /permission denied/);
      await expectDbError(q(text), /BO-18/);
    }
    await expectDbError(q("truncate core.offer_consents"), /BO-18/);
  });

  it("BO-18: a customer reads only their own rows", async () => {
    const a = await customer();
    const b = await customer();
    await choose(a.cookie, { offers: true });
    await choose(b.cookie, { offers: true });
    const seen = await appDb.withActor({ userId: a.id, role: "individual" } as never, (tx) =>
      tx.execute(sql`select distinct account_id from core.offer_consents`),
    );
    expect(seen.rows).toEqual([{ account_id: a.id }]);
  });

  it("BO-18: the record of a private customer says when and where", async () => {
    const c = await customer();
    expect((await record(c.id)).offers).toEqual({ agreed: false, changed_at: null, source: null });
    await choose(c.cookie, { offers: true });
    const [row] = await consents(c.id);
    expect((await record(c.id)).offers).toEqual({
      agreed: true,
      changed_at: row.at.toISOString(),
      source: "profile",
    });
  });

  it("BO-18: an agreement older than the dates has none, and a row that disagrees is not shown", async () => {
    const c = await customer();
    await q("set session_replication_role = replica");
    await q("update core.accounts set notify_offers = true where id = $1", [c.id]);
    await q("set session_replication_role = origin");
    expect((await record(c.id)).offers).toEqual({ agreed: true, changed_at: null, source: null });
    await q(
      "insert into core.offer_consents (account_id, agreed, source, at) values ($1, false, 'profile', now())",
      [c.id],
    );
    expect((await record(c.id)).offers).toEqual({ agreed: true, changed_at: null, source: null });
  });

  it("BO-18: the record of a company has each person's choice and none of its own", async () => {
    const company = (
      await rows("insert into core.companies (legal_name) values ('Societe Consent') returning id")
    )[0].id as string;
    const people = [await account(db, "merchant"), await account(db, "merchant")];
    for (const [n, id] of people.entries())
      await q(
        `insert into core.company_members (company_id, account_id, role, created_at)
           values ($1, $2, 'admin', now() + make_interval(secs => $3))`,
        [company, id, n],
      );
    await q("update core.accounts set notify_offers = true where id = $1", [people[0]]);
    const [row] = await consents(people[0]!);
    const found = await record(company);
    expect(found.offers).toBeNull();
    expect(found.contacts.map((p: any) => [p.account_id, p.offers])).toEqual([
      [people[0], { agreed: true, changed_at: row.at.toISOString(), source: "other" }],
      [people[1], { agreed: false, changed_at: null, source: null }],
    ]);
  });

  it("BO-18: no name, phone or address is kept", async () => {
    const columns = await rows(
      "select column_name from information_schema.columns where table_name = 'offer_consents' order by ordinal_position",
    );
    expect(columns.map((c) => c.column_name)).toEqual([
      "id",
      "account_id",
      "agreed",
      "source",
      "at",
      "recorded_at",
    ]);
  });
});
