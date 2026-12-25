/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account, seedMission } from "./cash-seed.ts";
import { codMerchant, codParcel, type CodMerchant } from "./cod-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// PRO-09: the returns of a merchant's company, against a real database and Redis. The clock is the API's (RV-08). Fake names and phones.

const ORIGIN = "https://gofast.example";
const NOW = "2026-12-21T09:00:00Z";
const LAST_30 = "from=2026-11-22&to=2026-12-21";
let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

const signIn = async (id: string, role: string) => {
  const from = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, role !== "merchant", from);
};
const get = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    headers: { origin: ORIGIN, ...(cookie ? { cookie: `session=${cookie}` } : {}) },
  }) as unknown as Promise<any>;
const analyse = async (m: CodMerchant, period = LAST_30) => {
  const r = await get(`/v1/me/returns-analysis?${period}`, await signIn(m.member, "merchant"));
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 4);
  const auth = authOptions(
    { nodeEnv: "test", allowedOrigins: [ORIGIN] },
    { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) },
  );
  const merged = mergeOptions(
    auth,
    merchantsOptions({ db: appDb, redis, now: () => new Date(NOW) }),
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
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

let zoneSeq = 0;
const zone = async (name: string) =>
  (
    await q(
      "insert into core.zones (name, name_ar, name_en, governorate) values ($1, $2, $3, 'Tunis') returning id",
      [`${name} ${++zoneSeq}`, `${name} ar ${zoneSeq}`, `${name} en ${zoneSeq}`],
    )
  ).rows[0].id as string;

type Sent = {
  at?: string;
  content?: string | null;
  zone?: string;
  created?: string;
  failures?: [string, string][];
};
/** One parcel of the merchant, handed over or sent back at `at`, after the failed deliveries given. */
async function sent(m: CodMerchant, status: "handed_over" | "returning", o: Sent = {}) {
  const p = await codParcel(testDb, m, {
    cod: 100,
    collected: 0,
    reason: "Test",
    status,
    countedAt: null,
  });
  await q("delete from core.status_events where order_id = $1", [p.order]);
  await q(
    "insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at, reason_note) values ($1, 'parcel', $2, $3, $4, 'Test')",
    [p.order, p.parcel, status, o.at ?? "2026-12-10T10:00:00Z"],
  );
  // `created_at` never changes (0131): the seed sets it past the trigger.
  await q("set session_replication_role = replica");
  await q(
    "update core.orders set content = $2, arrival_zone_id = $3, created_at = $4 where id = $1",
    [p.order, o.content ?? null, o.zone ?? null, o.created ?? "2026-12-01T10:00:00Z"],
  );
  await q("reset session_replication_role");
  for (const [reason, at] of o.failures ?? []) {
    const driver = await account(testDb, "driver");
    const mission = await seedMission(testDb, p.order, driver, { kind: "delivery" });
    const photo = (
      await q(
        `with f as (insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
                      values ($3, 'image/jpeg', 2000, repeat('a', 64), now()) returning id)
         insert into core.mission_photos (mission_id, driver_id, file_id) select $1, $2, id from f returning id`,
        [mission, driver, `photo/${randomUUID()}`],
      )
    ).rows[0].id;
    await q(
      `insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, photo_id, occurred_at, received_at)
       values ($1, $2, $3, $4, gen_random_uuid(), $5, $6, $7, $7)`,
      [p.order, mission, p.parcel, driver, reason, photo, at],
    );
  }
}
const failed = (reason: string): [string, string][] => [[reason, "2026-12-09T10:00:00Z"]];
const none = { rows: [], others: { count: 0, returned: 0 } };

describe("PRO-09 returns analysis", () => {
  it("PRO-09: a company with nothing gives zeros and empty lists, not stored; another company's parcels are never counted", async () => {
    const [m, other] = [await codMerchant(testDb), await codMerchant(testDb)];
    await sent(other, "returning", { content: "Robe", failures: failed("recipientAbsent") });
    await sent(other, "handed_over", { content: "Robe" });
    const r = await get(`/v1/me/returns-analysis?${LAST_30}`, await signIn(m.member, "merchant"));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.json()).toEqual({
      from: "2026-11-22",
      to: "2026-12-21",
      generated_at: new Date(NOW).toISOString(),
      total: { delivered: 0, returned: 0 },
      reasons: [],
      without_reason: 0,
      cities: none,
      products: none,
    });
  });

  it("PRO-09: by reason, city and product, with the delivered parcels beside; the same figures as the dashboard over 30 days", async () => {
    const m = await codMerchant(testDb);
    const [marsa, bardo, quiet] = [await zone("Marsa"), await zone("Bardo"), await zone("Calme")];
    await sent(m, "returning", {
      content: "Sac",
      zone: marsa,
      failures: failed("recipientRefused"),
    });
    // The last failure before the return gives the reason, not an earlier one, nor one after it.
    await sent(m, "returning", {
      content: "Sac",
      zone: marsa,
      failures: [
        ["phoneUnreachable", "2026-12-08T10:00:00Z"],
        ["recipientAbsent", "2026-12-09T10:00:00Z"],
        ["phoneUnreachable", "2026-12-11T10:00:00Z"],
      ],
    });
    // No failed delivery, no content, no zone.
    await sent(m, "returning");
    await sent(m, "returning", {
      content: "   ",
      zone: bardo,
      failures: failed("recipientAbsent"),
    });
    await sent(m, "handed_over", { content: "Sac", zone: marsa });
    await sent(m, "handed_over", { content: "Lampe", zone: quiet });
    await sent(m, "handed_over", { zone: bardo });
    // After the clock: not counted yet.
    await sent(m, "returning", { content: "Sac", at: "2026-12-21T09:00:01Z" });

    const body = await analyse(m);
    expect(body.total).toEqual({ delivered: 3, returned: 4 });
    expect(body.reasons).toEqual([
      { reason_code: "recipientAbsent", count: 2 },
      { reason_code: "recipientRefused", count: 1 },
    ]);
    expect(body.without_reason).toBe(1);
    const city = (id: string | null, name: string | null) => {
      const suffix = name?.split(" ");
      return {
        zone_id: id,
        name,
        name_ar: suffix ? `${suffix[0]} ar ${suffix[1]}` : null,
        name_en: suffix ? `${suffix[0]} en ${suffix[1]}` : null,
      };
    };
    const nameOf = async (id: string) =>
      (await q("select name from core.zones where id = $1", [id])).rows[0].name as string;
    expect(body.cities).toEqual({
      rows: [
        // A main reason tie goes to the first code in alphabetical order.
        {
          ...city(marsa, await nameOf(marsa)),
          delivered: 1,
          returned: 2,
          main_reason: "recipientAbsent",
        },
        // Equal returns: the higher rate first.
        { ...city(null, null), delivered: 0, returned: 1, main_reason: null },
        {
          ...city(bardo, await nameOf(bardo)),
          delivered: 1,
          returned: 1,
          main_reason: "recipientAbsent",
        },
      ],
      others: { count: 0, returned: 0 },
    });
    expect(body.products).toEqual({
      rows: [
        { content: "Sac", delivered: 1, returned: 2, main_reason: "recipientAbsent" },
        // No content and blank content are one row, the last among equals.
        { content: null, delivered: 1, returned: 2, main_reason: "recipientAbsent" },
      ],
      others: { count: 0, returned: 0 },
    });

    const home = await get("/v1/me/merchant-dashboard", await signIn(m.member, "merchant"));
    expect(home.statusCode, home.body).toBe(200);
    expect(body.total).toEqual(home.json().results_30d);
    expect(body.reasons).toEqual(home.json().return_reasons);
  });

  it("PRO-09: capitals, accents, Arabic marks and repeated spaces do not split a product; the most recent spelling is shown", async () => {
    const m = await codMerchant(testDb);
    await sent(m, "returning", { content: "Robe été", created: "2026-12-01T10:00:00Z" });
    await sent(m, "returning", { content: " robe  ete", created: "2026-12-02T10:00:00Z" });
    // No-break spaces, around and inside; delivered, and the most recent: its spelling is the one shown.
    await sent(m, "handed_over", {
      content: "\u00a0ROBE\u00a0\u202f Été \n",
      created: "2026-12-03T10:00:00Z",
    });
    await sent(m, "returning", { content: "فُسْتَانٌ أحمر", created: "2026-12-05T10:00:00Z" });
    await sent(m, "returning", { content: "فستان احمر", created: "2026-12-04T10:00:00Z" });
    // Outside the period: neither counted nor the label.
    await sent(m, "handed_over", {
      content: "robe ETE",
      created: "2026-12-20T10:00:00Z",
      at: "2026-10-01T10:00:00Z",
    });
    expect((await analyse(m)).products.rows).toEqual([
      { content: "فُسْتَانٌ أحمر", delivered: 0, returned: 2, main_reason: null },
      { content: "ROBE\u00a0\u202f Été", delivered: 1, returned: 2, main_reason: null },
    ]);
  });

  it("PRO-09: the days are Tunis days, both included", async () => {
    const m = await codMerchant(testDb);
    await sent(m, "handed_over", { at: "2026-12-09T22:59:59Z" }); // the 9th
    await sent(m, "returning", { at: "2026-12-09T23:00:00Z" }); // the 10th
    await sent(m, "returning", { at: "2026-12-10T22:59:59Z" }); // the 10th
    await sent(m, "handed_over", { at: "2026-12-10T23:00:00Z" }); // the 11th
    expect((await analyse(m, "from=2026-12-10&to=2026-12-10")).total).toEqual({
      delivered: 0,
      returned: 2,
    });
    expect((await analyse(m, "from=2026-12-09&to=2026-12-11")).total).toEqual({
      delivered: 2,
      returned: 2,
    });
  });

  it("PRO-09: 20 rows, the others counted apart; a group with no return is in neither", async () => {
    const m = await codMerchant(testDb);
    const names = Array.from({ length: 22 }, (_, i) => `Article ${String(i).padStart(2, "0")}`);
    for (const content of [...names].reverse()) await sent(m, "returning", { content });
    await sent(m, "returning", { content: "Article 21" });
    await sent(m, "handed_over", { content: "Jamais renvoyé" });
    const { products } = await analyse(m);
    expect(products.rows.map((r: any) => r.content)).toEqual(["Article 21", ...names.slice(0, 19)]);
    expect(products.others).toEqual({ count: 2, returned: 2 });
  }, 60_000);

  it("PRO-09: every member of the company reads it; a customer, the staff and nobody do not", async () => {
    const m = await codMerchant(testDb);
    const user = await account(testDb, "merchant");
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
      [m.company, user],
    );
    await sent(m, "returning");
    const url = `/v1/me/returns-analysis?${LAST_30}`;
    for (const id of [m.member, user]) {
      const r = await get(url, await signIn(id, "merchant"));
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().total).toEqual({ delivered: 0, returned: 1 });
    }
    for (const role of ["individual", "accountant", "admin"]) {
      const r = await get(url, await signIn(await account(testDb, role), role));
      expect(r.statusCode, role).toBe(403);
    }
    expect((await get(url)).statusCode).toBe(401);
    // RV-21 RV-23: the definer refuses the staff and a merchant with no company.
    const id = await account(testDb, "merchant");
    for (const role of ["accountant", "merchant"] as const)
      await expectDbError(
        // A merchant's account id in the actor is the company: empty here.
        appDb.withActor({ userId: id, accountId: role === "merchant" ? "" : id, role }, (tx) =>
          tx.execute(sql`select gestion.returns_analysis('2026-12-01', '2026-12-21', now())`),
        ),
        /forbidden/,
      );
  });

  it("PRO-09: a missing, reversed or too long period is refused", async () => {
    const cookie = await signIn((await codMerchant(testDb)).member, "merchant");
    for (const query of [
      "",
      "from=2026-12-01",
      "to=2026-12-01",
      "from=2026-12-02&to=2026-12-01",
      "from=2026-02-30&to=2026-03-01",
      "from=2025-12-20&to=2026-12-21",
    ]) {
      const r = await get(`/v1/me/returns-analysis?${query}`, cookie);
      expect(r.statusCode, query).toBe(400);
      expect(r.json().error.code).toBe("VALIDATION_FAILED");
    }
  });
});
