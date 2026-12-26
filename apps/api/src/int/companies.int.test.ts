/* eslint-disable @typescript-eslint/no-explicit-any */
import { sql } from "drizzle-orm";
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
      billing_address: null,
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

describe("WA2 updateMyCompany: the company's identity on its invoices", () => {
  const patch = (body: unknown, cookie?: string) =>
    app.inject({
      method: "PATCH",
      url: "/v1/me/company",
      remoteAddress: "10.44.0.2",
      headers: { origin: ORIGIN, ...(cookie ? { cookie: `session=${cookie}` } : {}) },
      payload: body as object,
    });
  const audits = async (id: string) =>
    (
      await q(
        "select action, entity, actor_role, details from gestion.audit_events where entity_id = $1 order by at, ctid",
        [id],
      )
    ).rows;

  it("PRO-01 FIN-01: an admin sets, changes and removes the tax number and the billing address; only the fields sent change", async () => {
    const shop = await codMerchant(testDb, { name: "Boutique Identite" });
    const cookie = await signIn(shop.member, "merchant");
    const set = await patch(
      { tax_number: " 1234567A/M/000 ", billing_address: "  12 rue des Tests,\n 1000 Tunis " },
      cookie,
    );
    expect(set.statusCode, set.body).toBe(200);
    // one line of text, as the invoice prints it
    expect(set.json()).toMatchObject({
      id: shop.company,
      legal_name: "Boutique Identite",
      tax_number: "1234567A/M/000",
      billing_address: "12 rue des Tests, 1000 Tunis",
    });
    expect((await get("/v1/me/company", cookie)).json()).toEqual(set.json());
    expect((await get(`/v1/companies/${shop.company}`)).json()).toEqual(set.json());
    const moved = await patch({ billing_address: "3 avenue Fictive, Sfax" }, cookie);
    expect(moved.json()).toMatchObject({
      tax_number: "1234567A/M/000",
      billing_address: "3 avenue Fictive, Sfax",
    });
    const cleared = await patch({ tax_number: null, billing_address: null }, cookie);
    expect(cleared.json()).toMatchObject({ tax_number: null, billing_address: null });
    // R105: a replaced or removed address is not kept
    const kept = await q("select line from core.addresses where owner_company_id = $1", [
      shop.company,
    ]);
    expect(kept.rows).toEqual([{ line: "Rue Test" }]);
  });

  it("R805: each change is one audit line, the address by its name only; a call that changes nothing writes nothing", async () => {
    const shop = await codMerchant(testDb, { name: "Boutique Audit" });
    const cookie = await signIn(shop.member, "merchant");
    const body = { tax_number: "7654321B", billing_address: "5 rue Secrete, Tunis" };
    await patch(body, cookie);
    expect((await patch(body, cookie)).statusCode).toBe(200);
    const lines = await audits(shop.company);
    expect(lines).toEqual([
      {
        action: "customer.updated",
        entity: "company",
        actor_role: "merchant",
        details: {
          before: { tax_number: null },
          after: { tax_number: "7654321B" },
          fields: ["billing_address"],
        },
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("Secrete");
  });

  it("H5 EX12: a user of the company, another role and no session are refused and nothing is written", async () => {
    const shop = await codMerchant(testDb, { name: "Boutique Roles" });
    const user = await account(testDb, "merchant");
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
      [shop.company, user],
    );
    const body = { tax_number: "1111111A", billing_address: "Rue Refusee" };
    expect((await patch(body, await signIn(user, "merchant"))).statusCode).toBe(403);
    for (const role of ["individual", "agent", "admin"])
      expect((await patch(body, await staff(role))).statusCode, role).toBe(403);
    expect((await patch(body)).statusCode).toBe(401);
    // the database refuses the user too, whatever the service does (RV-19)
    await expect(
      appDb.withActor({ accountId: shop.company, userId: user, role: "merchant" } as any, (tx) =>
        tx.execute(
          sql`select core.set_company_identity(${shop.company}::uuid, true, '1111111A', false, null, now())`,
        ),
      ),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
    // an admin of one company never writes another
    await expect(
      appDb.withActor(
        { accountId: shop.company, userId: shop.member, role: "merchant" } as any,
        (tx) =>
          tx.execute(
            sql`select core.set_company_identity(${merchant.company}::uuid, true, '1111111A', false, null, now())`,
          ),
      ),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
    expect(await audits(shop.company)).toEqual([]);
    expect((await get(`/v1/companies/${shop.company}`)).json()).toMatchObject({
      tax_number: null,
      billing_address: null,
    });
  });

  it("a wrong tax number, a blank address, the legal name and an empty body are 400", async () => {
    const cookie = await signIn(merchant.member, "merchant");
    for (const body of [
      { tax_number: "SANS CHIFFRE" },
      { tax_number: "1234567<A>" },
      { billing_address: "   " },
      { billing_address: "a\u0000b" },
      { legal_name: "Autre" },
      {},
    ])
      expect((await patch(body, cookie)).statusCode, JSON.stringify(body)).toBe(400);
  });

  it("the pickup address of an order stays when it stops being the billing address", async () => {
    const shop = await codMerchant(testDb, { name: "Boutique Collecte" });
    await q(
      `insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer,
                                total_millimes, pickup_address_id, recipient_id)
       values ('FG-WA2A-0001', $1, $2, 'standard', 'account', 'sender', 7000, $3, $4)`,
      [shop.company, shop.member, shop.address, shop.recipient],
    );
    await q("update core.companies set billing_address_id = $2 where id = $1", [
      shop.company,
      shop.address,
    ]);
    const cookie = await signIn(shop.member, "merchant");
    const r = await patch({ billing_address: "Nouvelle adresse" }, cookie);
    expect([r.statusCode, r.json().billing_address]).toEqual([200, "Nouvelle adresse"]);
    const row = await q("select line from core.addresses where id = $1", [shop.address]);
    expect(row.rows).toEqual([{ line: "Rue Test" }]);
  });

  it("an address another row uses stays when it stops being the billing address", async () => {
    const shop = await codMerchant(testDb, { name: "Boutique Commande" });
    await q("update core.companies set billing_address_id = $2 where id = $1", [
      shop.company,
      shop.address,
    ]);
    await q("update core.recipients set address_id = $2 where id = $1", [
      shop.recipient,
      shop.address,
    ]);
    const cookie = await signIn(shop.member, "merchant");
    const r = await patch({ billing_address: null }, cookie);
    expect([r.statusCode, r.json().billing_address]).toEqual([200, null]);
    const row = await q("select line from core.addresses where id = $1", [shop.address]);
    expect(row.rows).toEqual([{ line: "Rue Test" }]);
  });

  it("a pickup point that is also the billing address stays a pickup point when the billing address changes", async () => {
    const shop = await codMerchant(testDb, { name: "Boutique Point" });
    await q("update core.addresses set is_pickup_point = true where id = $1", [shop.address]);
    await q("update core.companies set billing_address_id = $2 where id = $1", [
      shop.company,
      shop.address,
    ]);
    const cookie = await signIn(shop.member, "merchant");
    await patch({ billing_address: "Nouvelle adresse" }, cookie);
    const point = await q("select line, archived_at from core.addresses where id = $1", [
      shop.address,
    ]);
    expect(point.rows).toEqual([{ line: "Rue Test", archived_at: null }]);
  });
});
