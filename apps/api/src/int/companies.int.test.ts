/* eslint-disable @typescript-eslint/no-explicit-any */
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
import { codMerchant, type CodMerchant } from "./cod-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// MER9 (BO-10, DR12, PRO-01): the merchant companies as the back-office reads them, against a real database and Redis. Fake data.

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let agentCookie: string;
let merchant: CodMerchant;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

async function signIn(id: string, role: string): Promise<string> {
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, role !== "merchant", validFrom);
}
const staff = async (role: string) => signIn(await account(testDb, role), role);

const company = async (name: string, taxNumber: string | null = null, status = "active") =>
  (
    await q(
      "insert into core.companies (legal_name, tax_number, status, created_at) values ($1, $2, $3, '2025-03-01T10:00:00Z') returning id",
      [name, taxNumber, status],
    )
  ).rows[0].id as string;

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
  agentCookie = await staff("agent");
  merchant = await codMerchant(testDb, { name: "Zed Boutique" });
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
});

const get = (url: string, cookie: string | undefined = agentCookie) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.44.0.1",
    headers: cookie ? { cookie: `session=${cookie}` } : {},
  });
const names = async (url: string) => {
  const r = await get(url);
  expect(r.statusCode, r.body).toBe(200);
  return (r.json().items as { legal_name: string }[]).map((c) => c.legal_name);
};
const search = (text: string) => names(`/v1/companies?q=${encodeURIComponent(text)}`);

describe("BO-10 companies", () => {
  it("BO-10 DR12: a company has its head fields only; a closed one is listed, filtered and read", async () => {
    const id = await company("Ariana Ferme", "1234567A", "closed");
    const expected = {
      id,
      legal_name: "Ariana Ferme",
      tax_number: "1234567A",
      status: "closed",
      created_at: "2025-03-01T10:00:00.000Z",
    };
    const one = await get(`/v1/companies/${id}`);
    expect([one.statusCode, one.json()]).toEqual([200, expected]);
    const closed = await get("/v1/companies?status=closed");
    expect(closed.json()).toEqual({ items: [expected], next_cursor: null });
    expect(await names("/v1/companies?status=active")).not.toContain("Ariana Ferme");
    expect(await names("/v1/companies")).toContain("Ariana Ferme");
    const zed = await get(`/v1/companies/${merchant.company}`);
    expect(zed.json().tax_number).toBeNull();
  });

  it("BO-10 DR12: an unknown company is 404", async () => {
    const r = await get("/v1/companies/00000000-0000-4000-8000-000000000000");
    expect(r.statusCode).toBe(404);
  });

  it("BO-10 DR12: the six staff roles of the row read; a merchant, other staff and no session do not", async () => {
    for (const role of [
      "management",
      "operations",
      "agent",
      "customer_service",
      "accountant",
      "admin",
    ])
      expect((await get("/v1/companies", await staff(role))).statusCode, role).toBe(200);
    const member = await signIn(merchant.member, "merchant");
    for (const url of ["/v1/companies", `/v1/companies/${merchant.company}`]) {
      expect((await get(url, member)).statusCode, url).toBe(403);
      for (const role of ["logistics", "cashier"])
        expect((await get(url, await staff(role))).statusCode, `${role} ${url}`).toBe(403);
      expect((await get(url, "")).statusCode, url).toBe(401);
    }
  });

  it("PRO-01 H5: an admin reads their own company, a user of it does not; another company gets its own; an individual, staff and no session do not", async () => {
    const other = await codMerchant(testDb, { name: "Autre Boutique" });
    const user = await account(testDb, "merchant");
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
      [merchant.company, user],
    );
    const mine = async (id: string) => get("/v1/me/company", await signIn(id, "merchant"));
    const r = await mine(merchant.member);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({
      id: merchant.company,
      legal_name: "Zed Boutique",
      tax_number: null,
      status: "active",
    });
    const refused = await mine(user);
    expect([refused.statusCode, refused.json().error.code]).toEqual([403, "ACCESS_DENIED"]);
    const theirs = await mine(other.member);
    expect(theirs.json()).toMatchObject({ id: other.company, legal_name: "Autre Boutique" });
    for (const role of ["individual", "agent", "admin"])
      expect((await get("/v1/me/company", await staff(role))).statusCode, role).toBe(403);
    expect((await get("/v1/me/company", "")).statusCode).toBe(401);
  });

  it("BO-10: q finds a part of the name or the start of the tax number, case ignored, LIKE characters as themselves", async () => {
    await company("Pourcent 100% Bio", "7778888B");
    await company("Pourcent 1000 Bio");
    await company("Tiret a_b");
    await company("Tiret axb");
    await company("Barre c\\d");
    expect(await search("  pourCENT 100% ")).toEqual(["Pourcent 100% Bio"]);
    expect(await search("a_b")).toEqual(["Tiret a_b"]);
    expect(await search("c\\d")).toEqual(["Barre c\\d"]);
    expect(await search("%")).toEqual(["Pourcent 100% Bio"]);
    expect(await search("7778888b")).toEqual(["Pourcent 100% Bio"]);
    // the tax number is a prefix, not a part
    expect(await search("78888")).toEqual([]);
    expect(await search("   ")).toContain("Zed Boutique");
    const nul = await get("/v1/companies?q=a%00b");
    expect(nul.statusCode).toBe(400);
  });

  it("BO-10: pages by legal name then id, equal names included; a bad cursor is 400 invalid", async () => {
    const twins = [
      await company("Jumeau"),
      await company("Jumeau"),
      await company("Jumeau"),
    ].sort();
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r: any = (
        await get(`/v1/companies?q=Jumeau&limit=2${cursor ? `&cursor=${cursor}` : ""}`)
      ).json();
      seen.push(...r.items.map((c: any) => c.id));
      cursor = r.next_cursor;
    } while (cursor);
    expect(seen).toEqual(twins);
    for (const bad of [
      "nope",
      Buffer.from('["a"]').toString("base64url"),
      Buffer.from('["a\\u0000","00000000-0000-4000-8000-000000000000"]').toString("base64url"),
    ]) {
      const r = await get(`/v1/companies?cursor=${bad}`);
      expect([r.statusCode, r.json().error.fields[0]], bad).toEqual([
        400,
        { name: "cursor", reason: "invalid" },
      ]);
    }
  });
});
