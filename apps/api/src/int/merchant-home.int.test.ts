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
import { codMerchant, codParcel, countSession, type CodMerchant } from "./cod-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// MER7 (PRO-04, PRO-05, EX11, P01, P04, P05): the merchant home and the payout PDF, against a real database and Redis. The clock is the
// API's (RV-08): 2026-12-22 is a Tuesday. Fake names, Tunisian-format fake phones.

const ORIGIN = "https://gofast.example";
let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let clock = new Date("2026-12-21T09:00:00Z");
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
const call = (method: "GET" | "POST", url: string, cookie: string, body?: object) =>
  app.inject({
    method,
    url,
    ...(body ? { payload: body } : {}),
    headers: {
      origin: ORIGIN,
      cookie: `session=${cookie}`,
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
  }) as unknown as Promise<any>;
const home = async (m: CodMerchant) => {
  const r = await call("GET", "/v1/me/merchant-dashboard", await signIn(m.member, "merchant"));
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};

let accountant: string;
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
  const merged = mergeOptions(auth, merchantsOptions({ db: appDb, redis, now: () => clock }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
  accountant = await signIn(await account(testDb, "accountant"), "accountant");
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

/** A parcel of the merchant in a state, with the events that led there (`at`: when), and the reasons of its failed deliveries. */
async function parcel(
  m: CodMerchant,
  status: string,
  o: { at?: string; pickup?: string; failures?: [string, string][] } = {},
): Promise<string> {
  const p = await codParcel(testDb, m, {
    cod: 100,
    collected: 0,
    reason: "Test",
    status,
    countedAt: null,
  });
  await q("delete from core.status_events where order_id = $1", [p.order]);
  if (o.at)
    await q(
      "insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at, reason_note) values ($1, 'parcel', $2, $3, $4, 'Test')",
      [p.order, p.parcel, status, o.at],
    );
  if (o.pickup)
    await q(
      "update core.orders set pickup_slot_start = $2, pickup_slot_end = $2::timestamptz + interval '2 hours' where id = $1",
      [p.order, o.pickup],
    );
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
  return p.parcel;
}

describe("MER7 P01: the figures of the home", () => {
  it("EX11: a company with nothing has 14 days at 0, no reason and no money; another company's parcels are never counted", async () => {
    const [m, other] = [await codMerchant(testDb), await codMerchant(testDb)];
    await parcel(other, "in_transit");
    await codParcel(testDb, other, { cod: 9_000 });
    const body = await home(m);
    expect(body.generated_at).toBe(clock.toISOString());
    expect(body.parcels).toEqual({ in_progress: 0, to_collect_today: 0, delivery_failed: 0 });
    expect(body.deliveries_by_day.map((d: any) => d.date)).toEqual(
      Array.from({ length: 14 }, (_, i) => `2026-12-${String(8 + i).padStart(2, "0")}`),
    );
    expect(body.deliveries_by_day.every((d: any) => d.delivered === 0)).toBe(true);
    expect(body.results_30d).toEqual({ delivered: 0, returned: 0 });
    expect(body.return_reasons).toEqual([]);
    expect(body.cod).toEqual({
      next_payout_on: "2026-12-22",
      to_prepare_millimes: 0,
      to_transfer_millimes: 0,
      with_drivers_millimes: 0,
      collected_week_millimes: 0,
    });
  });

  it("P01: the parcels in progress, to collect today (Tunis day) and failed; final states are out", async () => {
    const m = await codMerchant(testDb);
    // 23:30 UTC on the 20th is 00:30 on the 21st in Tunis; 23:30 UTC on the 21st is the 22nd.
    await parcel(m, "to_collect", { pickup: "2026-12-20T23:30:00Z" });
    await parcel(m, "to_collect", { pickup: "2026-12-21T23:30:00Z" });
    await parcel(m, "taken", { pickup: "2026-12-21T10:00:00Z" });
    for (const s of ["at_depot", "in_transit", "delivery_failed", "returning"]) await parcel(m, s);
    for (const s of ["handed_over", "returned", "lost", "canceled"]) await parcel(m, s);
    expect((await home(m)).parcels).toEqual({
      in_progress: 7,
      to_collect_today: 1,
      delivery_failed: 1,
    });
  });

  it("P01: deliveries fall on their Tunis day; 30 days for the results; the last failure before the return gives its reason", async () => {
    const m = await codMerchant(testDb);
    await parcel(m, "handed_over", { at: "2026-12-20T23:30:00Z" }); // the 21st in Tunis
    await parcel(m, "handed_over", { at: "2026-12-20T22:30:00Z" });
    await parcel(m, "handed_over", { at: "2026-12-07T23:00:00Z" }); // the first minute of the first day (the 8th)
    await parcel(m, "handed_over", { at: "2026-12-07T22:59:59Z" }); // before the 14 days, within the 30
    await parcel(m, "handed_over", { at: "2026-11-21T23:00:00Z" }); // the first minute of the 30 days (22 November)
    await parcel(m, "handed_over", { at: "2026-11-21T22:59:59Z" }); // before them
    await parcel(m, "returning", {
      at: "2026-12-10T10:00:00Z",
      failures: [
        ["phoneUnreachable", "2026-12-08T10:00:00Z"],
        ["recipientAbsent", "2026-12-09T10:00:00Z"],
      ],
    });
    await parcel(m, "returning", {
      at: "2026-12-11T10:00:00Z",
      failures: [["recipientAbsent", "2026-12-11T09:00:00Z"]],
    });
    await parcel(m, "returning", {
      at: "2026-12-12T10:00:00Z",
      failures: [
        ["recipientRefused", "2026-12-12T09:00:00Z"],
        ["phoneUnreachable", "2026-12-12T11:00:00Z"], // after the return: not its reason
      ],
    });
    await parcel(m, "returning", { at: "2026-12-13T10:00:00Z" }); // sent back with no failed delivery
    const body = await home(m);
    const days = Object.fromEntries(body.deliveries_by_day.map((d: any) => [d.date, d.delivered]));
    expect(days).toMatchObject({ "2026-12-21": 1, "2026-12-20": 1, "2026-12-08": 1 });
    expect(Object.values(days).reduce((a: any, b: any) => a + b, 0)).toBe(3);
    expect(body.results_30d).toEqual({ delivered: 5, returned: 4 });
    expect(body.return_reasons).toEqual([
      { reason_code: "recipientAbsent", count: 2 },
      { reason_code: "recipientRefused", count: 1 },
    ]);
  });
});

describe("MER7 PRO-04 T28: the COD on its way to the merchant", () => {
  it("each amount is in one figure from the driver to the transfer, to the millime; the Tuesday moves once its payout exists", async () => {
    const m = await codMerchant(testDb);
    clock = new Date("2026-12-21T09:00:00Z");
    // Another company, with its own payout for the same Tuesday below: never in these figures.
    const rival = await codMerchant(testDb);
    await codParcel(testDb, rival, { cod: 9_000 });
    await codParcel(testDb, m, { cod: 48_500 }); // counted on the 18th
    await codParcel(testDb, m, { cod: 1_300, status: "in_transit" }); // counted, but not delivered: not to pay
    const late = await codParcel(testDb, m, { cod: 5_000, countedAt: null });
    await codParcel(testDb, m, {
      cod: 700,
      deliveredAt: "2026-12-14T10:00:00Z",
      countedAt: "2026-12-14T16:00:00Z",
    });
    expect((await home(m)).cod).toEqual({
      next_payout_on: "2026-12-22",
      to_prepare_millimes: 49_200,
      to_transfer_millimes: 0,
      with_drivers_millimes: 5_000,
      collected_week_millimes: 54_800, // since Tuesday the 15th, the undelivered parcel included
    });

    // On the Tuesday: counted that day, so not for today's payout, and still in sight.
    clock = new Date("2026-12-22T09:00:00Z");
    await countSession(testDb, late.session, 5_000, "2026-12-22T08:00:00.000Z");
    const rivals = await call("POST", "/v1/cod-payouts", accountant, {
      company_id: rival.company,
      payout_on: "2026-12-22",
    });
    expect(rivals.statusCode, rivals.body).toBe(201);
    expect((await home(m)).cod).toMatchObject({
      next_payout_on: "2026-12-22",
      to_prepare_millimes: 54_200,
      to_transfer_millimes: 0,
      with_drivers_millimes: 0,
    });

    const made = await call("POST", "/v1/cod-payouts", accountant, {
      company_id: m.company,
      payout_on: "2026-12-22",
    });
    expect(made.statusCode, made.body).toBe(201);
    expect(made.json().net_millimes).toBe(49_200);
    expect((await home(m)).cod).toEqual({
      next_payout_on: "2026-12-29",
      to_prepare_millimes: 5_000,
      to_transfer_millimes: 49_200,
      with_drivers_millimes: 0,
      collected_week_millimes: 0,
    });

    const sent = await call("POST", `/v1/cod-payouts/${made.json().id}/transfer`, accountant, {
      reference: "VIR-TEST",
      transferred_on: "2026-12-22",
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect((await home(m)).cod).toMatchObject({
      to_prepare_millimes: 5_000,
      to_transfer_millimes: 0,
    });

    // P05: the statement in the three languages, for the merchant and the staff; another company's is 404 (EX11).
    const url = `/v1/cod-payouts/${made.json().id}/pdf`;
    for (const cookie of [await signIn(m.member, "merchant"), accountant])
      for (const lang of ["", "?lang=ar", "?lang=en"]) {
        const pdf = await call("GET", url + lang, cookie);
        expect(pdf.statusCode).toBe(200);
        expect(pdf.headers["content-type"]).toBe("application/pdf");
        expect(pdf.headers["content-disposition"]).toBe(
          'attachment; filename="cod-2026-12-22.pdf"',
        );
        expect(pdf.headers["cache-control"]).toBe("no-store");
        expect(pdf.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
      }
    const other = await codMerchant(testDb);
    expect((await call("GET", url, await signIn(other.member, "merchant"))).statusCode).toBe(404);
  });

  it("RV-21 RV-23: the definer refuses the staff and a session with no company", async () => {
    const id = await account(testDb, "accountant");
    const read = (role: "accountant" | "merchant", accountId: string) =>
      appDb.withActor({ userId: id, accountId, role }, (tx) =>
        tx.execute(sql`select gestion.merchant_dashboard(now())`),
      );
    await expectDbError(read("accountant", id), /forbidden/);
    expect((await call("GET", "/v1/me/merchant-dashboard", accountant)).statusCode).toBe(403);
  });
});
