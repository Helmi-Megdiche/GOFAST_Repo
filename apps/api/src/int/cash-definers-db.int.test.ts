/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  cashMissionBlocked,
  ceilingState,
  CASH_CEILING_B2B_MILLIMES,
  CASH_CEILING_B2C_MILLIMES,
  CASH_HANDOVER_CUTOFF_HOUR_TUNIS,
  CASH_WARN_PERCENT,
  handoverDueAt,
} from "@fastgo/domain";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { bundledSpecPath } from "../http/spec.ts";
import {
  account,
  asApp,
  codeOf,
  individual,
  seedMission,
  seedOrder,
  type Caller,
  type OrderSeed,
} from "./cash-seed.ts";
import { expectDbError, seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-234 (C3), migration 0035 part 2: the cash definers. Scenario IDs: T27 (the full flow), T45 (the warning), DR27 (who reads), DR28 (only the
// cashier counts), DR29 (who resolves), EX17 (another driver's session), CC2 (the counter never resolves), R304, R701, R703, R705.

let db: TestDb;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let priv: Awaited<ReturnType<typeof individual>>;
let cashierId: string;
let accountantId: string;
let mgrId: string;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];
const count = async (table: string, where = "true", values: unknown[] = []) =>
  Number((await q(`select count(*) as n from ${table} where ${where}`, values)).rows[0].n);

beforeAll(async () => {
  db = await startTestDb();
  merchants = await seedMerchants(db);
  priv = await individual(db);
  cashierId = await account(db, "cashier");
  accountantId = await account(db, "accountant");
  mgrId = await account(db, "management");
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const T0 = "2026-12-01T09:00:00Z";
const ts = (ms: number) => new Date(ms).toISOString();
const drv = (id: string): Caller => ({ user: id, role: "driver" });
const cashier = (): Caller => ({ user: cashierId, role: "cashier" });
const accountant = (): Caller => ({ user: accountantId, role: "accountant" });
const mgr = (): Caller => ({ user: mgrId, role: "management" });

/** A finished mission of `driver` on a fresh order (B2B by default) with its parcels. */
async function finished(
  driver: string,
  o: OrderSeed & { kind?: "pickup" | "delivery" } = {},
): Promise<{ mission: string; order: string; parcels: string[] }> {
  const order = await seedOrder(db, merchants, priv, o);
  const mission = await seedMission(db, order.id, driver, { kind: o.kind ?? "pickup" });
  return { mission, order: order.id, parcels: order.parcels };
}
const collect = (driver: string, mission: string, at: string, amounts: unknown = null) =>
  asApp(
    db,
    drv(driver),
    "select gestion.record_cash_collection($1::uuid, $2::timestamptz, $3::jsonb) as r",
    [mission, at, amounts === null ? null : JSON.stringify(amounts)],
  ).then((r) => r[0]!.r as Record<string, any>);
const step = (who: Caller, fn: string, args: unknown[], types: string) =>
  asApp(db, who, `select gestion.${fn}(${types}) as r`, args).then(
    (r) => r[0]!.r as Record<string, any>,
  );
const declare = (who: Caller, s: string, from: string, amount: number, at = T0) =>
  step(
    who,
    "declare_cash_handover",
    [s, from, amount, at],
    "$1::uuid, $2, $3::bigint, $4::timestamptz",
  );
const countIt = (
  who: Caller,
  s: string,
  from: string,
  counted: number,
  reason: string | null,
  at = T0,
) =>
  step(
    who,
    "count_cash_session",
    [s, from, counted, reason, at],
    "$1::uuid, $2, $3::bigint, $4, $5::timestamptz",
  );
const confirm = (
  who: Caller,
  s: string,
  from: string,
  agree: boolean,
  reason: string | null,
  at = T0,
) =>
  step(
    who,
    "confirm_cash_count",
    [s, from, agree, reason, at],
    "$1::uuid, $2, $3::boolean, $4, $5::timestamptz",
  );
const resolve = (
  who: Caller,
  s: string,
  from: string,
  decision: string,
  reason: string | null,
  at = T0,
) =>
  step(
    who,
    "resolve_cash_gap",
    [s, from, decision, reason, at],
    "$1::uuid, $2, $3, $4, $5::timestamptz",
  );
const lock = (who: Caller, s: string) => step(who, "lock_cash_session", [s], "$1::uuid");
const sessionOf = async (driver: string, status = "open") =>
  (
    await rows("select * from gestion.cash_sessions where driver_id = $1 and status = $2", [
      driver,
      status,
    ])
  )[0];

/** Everything the steps write, to prove a refusal wrote nothing (RV-04). */
async function snapshot(): Promise<string> {
  // #679: one connection, so one query at a time.
  const parts = [
    await rows("select * from gestion.cash_sessions order by id"),
    await rows("select * from gestion.cash_entries order by id"),
    await rows("select * from gestion.cash_receipts order by id"),
    await rows("select * from gestion.staff_alerts order by id"),
    await count("gestion.audit_events"),
  ];
  return JSON.stringify(parts);
}

describe("core.mission_cash_lines: what a mission collects (RV-15), the offer and the collection variants", () => {
  const lines = async (mission: string, collected: boolean) =>
    (
      await rows(
        "select kind, parcel_id, amount from core.mission_cash_lines($1, $2) order by kind, parcel_id",
        [mission, collected],
      )
    ).map((r) => [r.kind, r.parcel_id, Number(r.amount)]);
  it("cashPickup: the price on the pickup leg only; cashDelivery: on the delivery leg only; account: nothing", async () => {
    const d = await account(db, "driver");
    const o1 = await finished(d, { paymentMode: "cashPickup", total: 7000, kind: "pickup" });
    expect(await lines(o1.mission, false)).toEqual([["freight", null, 7000]]);
    const o1d = await seedMission(db, o1.order, d, { kind: "delivery" });
    expect(await lines(o1d, false)).toEqual([]);
    const o2 = await finished(d, { paymentMode: "cashDelivery", total: 6000, kind: "pickup" });
    expect(await lines(o2.mission, false)).toEqual([]);
    const o2d = await seedMission(db, o2.order, d, { kind: "delivery" });
    expect(await lines(o2d, false)).toEqual([["freight", null, 6000]]);
    const o3 = await finished(d, { paymentMode: "account", total: 6000, kind: "pickup" });
    expect(await lines(o3.mission, false)).toEqual([]);
    const o4 = await finished(d, { paymentMode: "cashPickup", total: 0 });
    expect(await lines(o4.mission, false)).toEqual([]);
  });

  it("COD: one line per parcel with COD, on the delivery leg; offer = parcels still to deliver, collection = parcels handed over", async () => {
    const d = await account(db, "driver");
    const o = await finished(d, {
      paymentMode: "account",
      total: 100,
      kind: "delivery",
      parcels: [
        { cod: 1000, status: "handed_over" },
        { cod: 2000, status: "at_depot" },
        { cod: 3000, status: "canceled" },
        { status: "handed_over" },
      ],
    });
    const [p1, p2] = o.parcels;
    // B1: the offer is what is still to deliver (not the handed-over parcel, nor the canceled one)
    expect(await lines(o.mission, false)).toEqual([["cod", p2, 2000]]);
    expect(await lines(o.mission, true)).toEqual([["cod", p1, 1000]]);
    // COD is never on a pickup leg
    const pk = await finished(d, {
      paymentMode: "account",
      parcels: [{ cod: 1000, status: "handed_over" }],
      kind: "pickup",
    });
    expect(await lines(pk.mission, true)).toEqual([]);
  });

  it("B1 R607 collection: a failed first delivery records nothing; the second, after the hand-over, records the freight once and the count expects it", async () => {
    const d = await account(db, "driver");
    const o = await seedOrder(db, merchants, priv, {
      paymentMode: "cashDelivery",
      total: 7000,
      parcels: [{ status: "delivery_failed" }],
    });
    const m1 = await seedMission(db, o.id, d, { kind: "delivery" });
    expect(await collect(d, m1, T0)).toBeNull();
    expect(await count("gestion.cash_entries", "order_id = $1", [o.id])).toBe(0);
    await q("update core.parcels set status = 'handed_over' where id = $1", [o.parcels[0]]);
    const m2 = await seedMission(db, o.id, d, { kind: "delivery" });
    const r = await collect(d, m2, "2026-12-01T10:00:00Z");
    expect(r).toMatchObject({ total_millimes: 7000 });
    const e = await rows(
      "select kind, collected_millimes from gestion.cash_entries where order_id = $1",
      [o.id],
    );
    expect(e.map((x) => [x.kind, Number(x.collected_millimes)])).toEqual([["freight", 7000]]);
    await declare(drv(d), r!.session_id, "open", 7000);
    expect(await countIt(cashier(), r!.session_id, "declared", 7000, null)).toMatchObject({
      status: "counted",
      gap_millimes: 0,
    });
    expect(Number((await stateOf(r!.session_id)).expected_at_count_millimes)).toBe(7000);
  });

  it("B1 R607 collection: the cashDelivery freight is collected on the delivery leg only, and once for the order", async () => {
    const d = await account(db, "driver");
    const o = await seedOrder(db, merchants, priv, {
      paymentMode: "cashDelivery",
      total: 6000,
      parcels: [{ status: "handed_over" }],
    });
    const pk = await seedMission(db, o.id, d, { kind: "pickup" });
    expect(await lines(pk, true)).toEqual([]);
    const dl = await seedMission(db, o.id, d, { kind: "delivery" });
    expect(await lines(dl, true)).toEqual([["freight", null, 6000]]);
    await collect(d, dl, T0);
    const dl2 = await seedMission(db, o.id, d, { kind: "delivery" });
    expect(await lines(dl2, true)).toEqual([]);
  });

  it("B1 R607 collection: no parcel handed over yet, no freight line", async () => {
    const d = await account(db, "driver");
    const o = await seedOrder(db, merchants, priv, {
      paymentMode: "cashDelivery",
      total: 6000,
      parcels: [{ status: "delivery_failed" }, { status: "returned" }],
    });
    expect(await lines(await seedMission(db, o.id, d, { kind: "delivery" }), true)).toEqual([]);
  });

  it("B1 R304 offer: COD only of the parcels still to deliver, and no freight once the order's freight is recorded", async () => {
    const d = await account(db, "driver");
    const o = await seedOrder(db, merchants, priv, {
      paymentMode: "cashDelivery",
      total: 5000,
      parcels: [
        { cod: 1000, status: "handed_over" },
        { cod: 2000, status: "at_depot" },
        { cod: 4000, status: "returned" },
        { cod: 8000, status: "lost" },
        { cod: 16000, status: "canceled" },
        // #437: a failed parcel stays behind until staff retry it, so the driver who takes this leg never holds its cash
        { cod: 32000, status: "delivery_failed" },
      ],
    });
    const m = await seedMission(db, o.id, d, { kind: "delivery" });
    expect(await lines(m, false)).toEqual(
      [
        ["cod", o.parcels[1], 2000],
        ["freight", null, 5000],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    await collect(d, m, T0); // records the freight and the handed-over COD
    expect(await lines(m, false)).toEqual([["cod", o.parcels[1], 2000]]);
  });

  it("B1 R304 R607 offer: a returning or returned parcel is not offered, and the freight needs a parcel still to deliver", async () => {
    const d = await account(db, "driver");
    const o = await seedOrder(db, merchants, priv, {
      paymentMode: "cashDelivery",
      total: 5000,
      parcels: [
        { cod: 3000, status: "returning" },
        { cod: 1000, status: "returned" },
      ],
    });
    expect(await lines(await seedMission(db, o.id, d, { kind: "delivery" }), false)).toEqual([]);
    const o2 = await seedOrder(db, merchants, priv, {
      paymentMode: "cashDelivery",
      total: 5000,
      parcels: [{ status: "handed_over" }, { status: "lost" }],
    });
    expect(await lines(await seedMission(db, o2.id, d, { kind: "delivery" }), false)).toEqual([]);
  });

  it("B1 R304 offer: a mission whose cash is already recorded does not block the driver twice (no over-block at the ceiling)", async () => {
    const d = await account(db, "driver");
    const o = await seedOrder(db, merchants, priv, {
      segment: "b2c",
      paymentMode: "cashDelivery",
      total: 450_000,
      parcels: [{ status: "handed_over" }, { status: "delivery_failed" }],
    });
    const m1 = await seedMission(db, o.id, d, { kind: "delivery" });
    await collect(d, m1, T0);
    const m2 = await seedMission(db, o.id, d, { kind: "delivery" });
    const r = await asApp(
      db,
      { user: accountantId, role: "operations" },
      "select gestion.cash_blocked($1::uuid, $2::uuid, $3::timestamptz) as b",
      [d, m2, T0],
    );
    expect(r[0]!.b).toBeNull();
  });

  it("is internal: the app and the worker cannot call it", async () => {
    const r = await rows(
      `select has_function_privilege('fastgo_app', 'core.mission_cash_lines(uuid, boolean)', 'execute') as app,
              has_function_privilege('fastgo_worker', 'core.mission_cash_lines(uuid, boolean)', 'execute') as worker`,
    );
    expect(r[0]).toEqual({ app: false, worker: false });
  });
});

describe("gestion.record_cash_collection (R304, R701, R705)", () => {
  it("records one session with the entries of the mission; replaying it returns the same summary and writes nothing (RV-25)", async () => {
    const d = await account(db, "driver");
    const m = await finished(d, { paymentMode: "cashPickup", total: 5000 });
    const r1 = await collect(d, m.mission, T0);
    expect(r1).toMatchObject({ mission_id: m.mission, total_millimes: 5000, replayed: false });
    const before = await snapshot();
    const r2 = await collect(d, m.mission, "2026-12-01T10:00:00Z");
    expect(r2).toMatchObject({ session_id: r1.session_id, total_millimes: 5000, replayed: true });
    expect(await snapshot()).toBe(before);
    const s = await sessionOf(d);
    expect(s).toMatchObject({ id: r1.session_id, status: "open" });
    expect(new Date(s!.opened_at).toISOString()).toBe(new Date(T0).toISOString());
    const e = await rows("select * from gestion.cash_entries where session_id = $1", [s!.id]);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ kind: "freight", segment: "b2b", parcel_id: null, reason: null });
    expect(Number(e[0]!.expected_millimes)).toBe(5000);
    expect(Number(e[0]!.collected_millimes)).toBe(5000);
    expect(
      await rows(
        "select action, actor_id, entity_id from gestion.audit_events where action = 'cashCollected' and entity_id = $1",
        [s!.id],
      ),
    ).toEqual([{ action: "cashCollected", actor_id: d, entity_id: s!.id }]);
  });

  it("S1 R703 AL12: a collected amount that differs from the expected one raises a cashCollectionGap alert (accountant), one per line; as expected, none", async () => {
    const d = await account(db, "driver");
    const o = await seedOrder(db, merchants, priv, {
      paymentMode: "cashDelivery",
      total: 5000,
      parcels: [
        { cod: 1000, status: "handed_over" },
        { cod: 2000, status: "handed_over" },
      ],
    });
    const m = await seedMission(db, o.id, d, { kind: "delivery" });
    await collect(d, m, T0, [
      { kind: "freight", parcel_id: null, collected_millimes: 4500, reason: "remise" },
      { kind: "cod", parcel_id: o.parcels[0], collected_millimes: 1000, reason: null },
      { kind: "cod", parcel_id: o.parcels[1], collected_millimes: 0, reason: "refusé" },
    ]);
    const a = await rows(
      "select rule, recipient_role, dedupe_key, driver_id, details from gestion.staff_alerts where kind = 'cashCollectionGap' order by dedupe_key",
    );
    expect(a.map((x) => x.dedupe_key)).toEqual(
      [`cashCollectionGap:${m}:freight:`, `cashCollectionGap:${m}:cod:${o.parcels[1]}`].sort(),
    );
    for (const x of a)
      expect(x).toMatchObject({ rule: "R703", recipient_role: "accountant", driver_id: d });
    const none = await finished(d, { total: 3000 });
    await collect(d, none.mission, T0);
    expect(await count("gestion.staff_alerts", "kind = 'cashCollectionGap'")).toBe(2);
  });

  it("a second collection joins the open session; after the handover is declared a new session opens; segments come from the order's owner", async () => {
    const d = await account(db, "driver");
    const a = await finished(d, { total: 5000 });
    const b = await finished(d, { segment: "b2c", total: 3000 });
    const ra = await collect(d, a.mission, T0);
    const rb = await collect(d, b.mission, T0);
    expect(rb.session_id).toBe(ra.session_id);
    expect(
      (
        await rows(
          "select segment, collected_millimes from gestion.cash_entries where session_id = $1 order by segment",
          [ra.session_id],
        )
      ).map((e) => [e.segment, Number(e.collected_millimes)]),
    ).toEqual([
      ["b2b", 5000],
      ["b2c", 3000],
    ]);
    await declare(drv(d), ra.session_id, "open", 8000);
    const c = await finished(d, { total: 1000 });
    const rc = await collect(d, c.mission, "2026-12-01T11:00:00Z");
    expect(rc.session_id).not.toBe(ra.session_id);
    expect(await count("gestion.cash_sessions", "driver_id = $1", [d])).toBe(2);
    expect(await count("gestion.cash_sessions", "driver_id = $1 and status = 'open'", [d])).toBe(1);
  });

  it("COD: only the parcels handed over, one entry each, plus the freight of a cashDelivery order; a parcel is never collected twice", async () => {
    const d = await account(db, "driver");
    const m = await finished(d, {
      paymentMode: "cashDelivery",
      total: 4000,
      kind: "delivery",
      parcels: [
        { cod: 1000, status: "handed_over" },
        { cod: 2500, status: "delivery_failed" },
        { cod: 700, status: "handed_over" },
      ],
    });
    const r = await collect(d, m.mission, T0);
    expect(r.total_millimes).toBe(5700);
    const e = await rows(
      "select kind, parcel_id, collected_millimes from gestion.cash_entries where session_id = $1 order by kind, collected_millimes",
      [r.session_id],
    );
    expect(e.map((x) => [x.kind, Number(x.collected_millimes)])).toEqual([
      ["cod", 700],
      ["cod", 1000],
      ["freight", 4000],
    ]);
    // a second delivery mission of the same order collects what is new only: the failed parcel is now handed over, the freight is already in
    await q("update core.parcels set status = 'handed_over' where id = $1", [m.parcels[1]]);
    const m2 = await seedMission(db, m.order, d, { kind: "delivery" });
    const r2 = await collect(d, m2, T0);
    expect(r2.total_millimes).toBe(2500);
    expect(
      await count("gestion.cash_entries", "order_id = $1 and kind = 'freight'", [m.order]),
    ).toBe(1);
  });

  it("T27 enter_mission_cash refuses a 0 amount with the invalid hint and changes nothing", async () => {
    const d = await account(db, "driver");
    const m = await finished(d, { total: 5000 });
    await collect(d, m.mission, T0);
    const before = await snapshot();
    const err = await asApp(
      db,
      drv(d),
      "select gestion.enter_mission_cash($1, $2, 0, 'paidLess', null)",
      [m.mission, T0],
    ).then(
      () => undefined,
      (e: any) => e,
    );
    const cause = err?.cause ?? err;
    expect([cause?.code, cause?.hint]).toEqual(["22023", "invalid"]);
    expect(await snapshot()).toBe(before);
  });

  it("zero cash: answers null and opens no session", async () => {
    const d = await account(db, "driver");
    const m = await finished(d, { paymentMode: "account" });
    const before = await snapshot();
    const r = await asApp(db, drv(d), "select gestion.record_cash_collection($1, $2) as r", [
      m.mission,
      T0,
    ]);
    expect(r[0]!.r).toBeNull();
    expect(await snapshot()).toBe(before);
  });

  it("a different collected amount needs a non-blank reason, is stored with it; the total is what was collected", async () => {
    const d = await account(db, "driver");
    const m = await finished(d, { total: 5000 });
    const before = await snapshot();
    for (const bad of [
      [{ kind: "freight", parcel_id: null, collected_millimes: 4000 }],
      [{ kind: "freight", parcel_id: null, collected_millimes: 4000, reason: "   " }],
      [{ kind: "freight", parcel_id: null, collected_millimes: -1, reason: "x" }],
      [{ kind: "freight", parcel_id: null, collected_millimes: 1.5, reason: "x" }],
      [{ kind: "freight", parcel_id: null, collected_millimes: "4000", reason: "x" }],
      [{ kind: "cod", parcel_id: randomUUID(), collected_millimes: 1, reason: "x" }],
      [
        { kind: "freight", parcel_id: null, collected_millimes: 5000 },
        { kind: "freight", parcel_id: null, collected_millimes: 5000 },
      ],
      { kind: "freight" },
    ])
      expect([JSON.stringify(bad), await codeOf(collect(d, m.mission, T0, bad))]).toEqual([
        JSON.stringify(bad),
        "22023",
      ]);
    expect(await snapshot()).toBe(before);
    const r = await collect(d, m.mission, T0, [
      { kind: "freight", parcel_id: null, collected_millimes: 4000, reason: "client a payé moins" },
    ]);
    expect(r.total_millimes).toBe(4000);
    const e = (
      await rows(
        "select expected_millimes, collected_millimes, reason from gestion.cash_entries where session_id = $1",
        [r.session_id],
      )
    )[0]!;
    expect([Number(e.expected_millimes), Number(e.collected_millimes), e.reason]).toEqual([
      5000,
      4000,
      "client a payé moins",
    ]);
    // an amount equal to the expected one drops the reason
    const m2 = await finished(d, { total: 100 });
    await collect(d, m2.mission, T0, [
      { kind: "freight", parcel_id: null, collected_millimes: 100, reason: "inutile" },
    ]);
    expect(
      (
        await rows("select reason from gestion.cash_entries where mission_id = $1", [m2.mission])
      )[0]!.reason,
    ).toBeNull();
  });

  it("refuses, with nothing written: not finished (55000 notFinished), finished with an end reason, no driver, another driver, staff, a customer, an unknown mission, no time", async () => {
    const d = await account(db, "driver");
    const other = await account(db, "driver");
    const cases: [string, string, Caller | null][] = [];
    const mk = async (o: {
      status?: string;
      endReason?: string | null;
      driver?: string | null;
    }) => {
      const order = await seedOrder(db, merchants, priv, { total: 5000 });
      return seedMission(db, order.id, o.driver === undefined ? d : o.driver, {
        status: o.status,
        endReason: o.endReason,
      });
    };
    const refusals: [string, string, string][] = [];
    for (const status of ["proposed", "accepted", "arrived"])
      refusals.push([`status ${status}`, await mk({ status }), "55000"]);
    refusals.push(["end reason", await mk({ endReason: "driverRemoved" }), "55000"]);
    refusals.push(["no driver", await mk({ driver: null }), "42501"]);
    const ok = await mk({});
    refusals.push(["another driver", ok, "42501"]);
    void cases;
    const before = await snapshot();
    for (const [name, mission, code] of refusals) {
      const who = name === "another driver" ? other : d;
      expect([name, await codeOf(collect(who, mission, T0))]).toEqual([name, code]);
    }
    for (const role of [
      "cashier",
      "accountant",
      "management",
      "operations",
      "admin",
      "individual",
      "merchant",
    ])
      expect([
        role,
        await codeOf(
          asApp(
            db,
            { user: await account(db, role), role },
            "select gestion.record_cash_collection($1, $2)",
            [ok, T0],
          ),
        ),
      ]).toEqual([role, "42501"]);
    expect(await codeOf(collect(d, randomUUID(), T0))).toBe("P0002");
    expect(
      await codeOf(asApp(db, drv(d), "select gestion.record_cash_collection($1, null)", [ok])),
    ).toBe("22004");
    // the account of the driver is checked in the database, not read from the session: a closed driver and a session that says driver for a customer
    const gone = await account(db, "driver", "closed");
    const gm = await mk({ driver: gone });
    expect(await codeOf(collect(gone, gm, T0))).toBe("42501");
    const imposter = await account(db, "individual");
    expect(await codeOf(collect(imposter, ok, T0))).toBe("42501");
    expect(await snapshot()).toBe(before);
    expect(await codeOf(collect(d, ok, T0))).toBe("ok");
  });

  it("T45 R701: the warning comes exactly at 80 % of the ceiling (400 000 of 500 000 for B2C) and the ceiling alert at the ceiling; each once", async () => {
    const d = await account(db, "driver");
    const a = await finished(d, { segment: "b2c", total: 399_999 });
    const r1 = await collect(d, a.mission, T0);
    const alerts = () =>
      rows(
        "select kind, rule, recipient_role, driver_id, dedupe_key, details from gestion.staff_alerts where driver_id = $1 order by created_at, kind",
        [d],
      );
    expect(await alerts()).toEqual([]);
    const b = await finished(d, { segment: "b2c", total: 1 });
    await collect(d, b.mission, T0);
    expect(await alerts()).toEqual([
      expect.objectContaining({
        kind: "ceilingWarn",
        rule: "R701",
        recipient_role: "logistics",
        dedupe_key: `ceilingWarn:${d}:b2c:${r1.session_id}`,
      }),
    ]);
    const c = await finished(d, { segment: "b2c", total: 50_000 });
    await collect(d, c.mission, T0);
    expect(await alerts()).toHaveLength(1); // warn → warn: nothing new
    const e = await finished(d, { segment: "b2c", total: 50_000 });
    await collect(d, e.mission, T0);
    expect((await alerts()).map((x) => x.kind).sort()).toEqual(["cashCeiling", "ceilingWarn"]);
    expect((await alerts()).find((x) => x.kind === "cashCeiling")).toMatchObject({
      rule: "R304",
      recipient_role: "logistics",
    });
    // the segments are separate: B2B cash stays ok
    const f = await finished(d, { segment: "b2b", total: 10_000 });
    await collect(d, f.mission, T0);
    expect(await alerts()).toHaveLength(2);
  });

  it("the state function is the domain's ceilingState (R701), integer rules, over a sweep", async () => {
    for (const ceiling of [0, 1, 7, 500_000, 1_000_000])
      for (const warn of [1, 80, 99, 100])
        for (const held of [
          0, 1, 5, 6, 7, 8, 399_999, 400_000, 400_001, 499_999, 500_000, 500_001, 800_000, 999_999,
          1_000_000, 1_000_001,
        ]) {
          const r = await rows(
            "select gestion.cash_ceiling_state($1::bigint, $2::bigint, $3::int) as s",
            [held, ceiling, warn],
          );
          expect([held, ceiling, warn, r[0]!.s]).toEqual([
            held,
            ceiling,
            warn,
            ceilingState(held, ceiling, warn),
          ]);
        }
  });
});

describe("gestion.cash_blocked: parity with cashMissionBlocked (R304, D8)", () => {
  type Held = {
    segment: "b2b" | "b2c";
    amount: number;
    at: string;
    status?: "open" | "declared" | "counted" | "closed";
  };
  /** A driver holding sessions with one entry each. */
  async function holder(held: Held[]): Promise<string> {
    const d = await account(db, "driver");
    for (const h of held) {
      const o = await finished(d, { segment: h.segment, total: h.amount });
      const status = h.status ?? "open";
      let s = await sessionOf(d);
      if (!s || status !== "open")
        s = (
          await rows(
            "insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning *",
            [d, h.at],
          )
        )[0];
      await q(
        `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
         values ($1, $2, $3, $4, $5, 'freight', $6, $6, $7)`,
        [s!.id, d, o.mission, o.order, h.segment, h.amount, h.at],
      );
      if (status !== "open")
        await q(
          `update gestion.cash_sessions set status = $2::text, declared_millimes = $3::bigint, declared_at = $4::timestamptz,
                  counted_millimes = case when $2::text in ('counted', 'closed') then $3::bigint end, expected_at_count_millimes = case when $2::text in ('counted', 'closed') then $3::bigint end,
                  counted_at = case when $2::text in ('counted', 'closed') then $4::timestamptz end, counted_by = case when $2::text in ('counted', 'closed') then $5::uuid end,
                  driver_confirmed_at = case when $2::text = 'closed' then $4::timestamptz end, driver_agreed = case when $2::text = 'closed' then true end,
                  closed_at = case when $2::text = 'closed' then $4::timestamptz end where id = $1`,
          [s!.id, status, h.amount, h.at, cashierId],
        );
    }
    return d;
  }
  const blocked = async (driver: string, mission: string, at: string) =>
    (
      await asApp(
        db,
        { user: accountantId, role: "operations" },
        "select gestion.cash_blocked($1::uuid, $2::uuid, $3::timestamptz) as b",
        [driver, mission, at],
      )
    )[0]!.b as string | null;

  const OLD = Date.UTC(2026, 11, 1, 10, 0); // 11:00 Tunis, 1 Dec: due 2 Dec 18:00 Tunis = 17:00Z
  const DUE = handoverDueAt(OLD, CASH_HANDOVER_CUTOFF_HOUR_TUNIS);
  const cases: {
    name: string;
    held: Held[];
    offer: { segment: "b2b" | "b2c"; total: number; mode?: "cashPickup" | "account" };
    at: number;
  }[] = [
    {
      name: "nothing held, small offer",
      held: [],
      offer: { segment: "b2b", total: 5000 },
      at: OLD,
    },
    {
      name: "held + toCollect == ceiling is allowed (B2C)",
      held: [{ segment: "b2c", amount: 400_000, at: ts(OLD) }],
      offer: { segment: "b2c", total: 100_000 },
      at: OLD,
    },
    {
      name: "held + toCollect == ceiling + 1 is blocked (B2C)",
      held: [{ segment: "b2c", amount: 400_000, at: ts(OLD) }],
      offer: { segment: "b2c", total: 100_001 },
      at: OLD,
    },
    {
      name: "== ceiling allowed (B2B)",
      held: [{ segment: "b2b", amount: 900_000, at: ts(OLD) }],
      offer: { segment: "b2b", total: 100_000 },
      at: OLD,
    },
    {
      name: "ceiling + 1 blocked (B2B)",
      held: [{ segment: "b2b", amount: 900_000, at: ts(OLD) }],
      offer: { segment: "b2b", total: 100_001 },
      at: OLD,
    },
    {
      name: "the other segment's cash does not count (B2B held, B2C offer)",
      held: [{ segment: "b2b", amount: 900_000, at: ts(OLD) }],
      offer: { segment: "b2c", total: 500_000 },
      at: OLD,
    },
    {
      name: "the other segment's cash does not count (B2C held, B2B offer)",
      held: [{ segment: "b2c", amount: 500_000, at: ts(OLD) }],
      offer: { segment: "b2b", total: 1_000_000 },
      at: OLD,
    },
    {
      name: "one second before the cutoff: not late",
      held: [{ segment: "b2b", amount: 1000, at: ts(OLD) }],
      offer: { segment: "b2b", total: 1000 },
      at: DUE - 1000,
    },
    {
      name: "at the cutoff: late",
      held: [{ segment: "b2b", amount: 1000, at: ts(OLD) }],
      offer: { segment: "b2b", total: 1000 },
      at: DUE,
    },
    {
      name: "one millisecond before the cutoff: not late",
      held: [{ segment: "b2b", amount: 1000, at: ts(OLD) }],
      offer: { segment: "b2b", total: 1000 },
      at: DUE - 1,
    },
    {
      name: "late wins over the ceiling",
      held: [{ segment: "b2c", amount: 500_000, at: ts(OLD) }],
      offer: { segment: "b2c", total: 1 },
      at: DUE,
    },
    {
      name: "a collection at 23:30Z (00:30 Tunis the next day) is due the day after that",
      held: [{ segment: "b2b", amount: 1000, at: "2026-12-01T23:30:00Z" }],
      offer: { segment: "b2b", total: 1000 },
      at: Date.UTC(2026, 11, 2, 17, 0),
    },
    {
      name: "the same one, at its own cutoff",
      held: [{ segment: "b2b", amount: 1000, at: "2026-12-01T23:30:00Z" }],
      offer: { segment: "b2b", total: 1000 },
      at: Date.UTC(2026, 11, 3, 17, 0),
    },
    {
      name: "a declared session still counts as held and can be late",
      held: [{ segment: "b2b", amount: 1000, at: ts(OLD), status: "declared" }],
      offer: { segment: "b2b", total: 1000 },
      at: DUE,
    },
    {
      name: "a declared session counts toward the ceiling",
      held: [{ segment: "b2c", amount: 500_000, at: ts(OLD), status: "declared" }],
      offer: { segment: "b2c", total: 1 },
      at: OLD,
    },
    {
      name: "a counted old session is not late and holds nothing",
      held: [{ segment: "b2c", amount: 500_000, at: ts(OLD), status: "counted" }],
      offer: { segment: "b2c", total: 500_000 },
      at: DUE + 86_400_000,
    },
    {
      name: "a closed old session is not late",
      held: [{ segment: "b2b", amount: 500_000, at: ts(OLD), status: "closed" }],
      offer: { segment: "b2b", total: 1000 },
      at: DUE + 86_400_000,
    },
    {
      name: "toCollect 0 (account order) is never blocked, even late",
      held: [{ segment: "b2c", amount: 500_000, at: ts(OLD) }],
      offer: { segment: "b2c", total: 5000, mode: "account" },
      at: DUE + 1,
    },
    {
      name: "the oldest of two open/declared sessions decides",
      held: [
        { segment: "b2b", amount: 10, at: ts(OLD + 7_200_000), status: "declared" },
        { segment: "b2b", amount: 10, at: ts(OLD) },
      ],
      offer: { segment: "b2b", total: 10 },
      at: DUE,
    },
    {
      name: "an offer of exactly the ceiling with nothing held is allowed",
      held: [],
      offer: { segment: "b2c", total: CASH_CEILING_B2C_MILLIMES },
      at: OLD,
    },
    {
      name: "an offer one above the ceiling with nothing held is blocked",
      held: [],
      offer: { segment: "b2b", total: CASH_CEILING_B2B_MILLIMES + 1 },
      at: OLD,
    },
  ];
  for (const c of cases)
    it(`R304 D8: ${c.name}`, async () => {
      const d = await holder(c.held);
      const offerOrder = await seedOrder(db, merchants, priv, {
        segment: c.offer.segment,
        total: c.offer.total,
        paymentMode: c.offer.mode ?? "cashPickup",
      });
      const mission = await seedMission(db, offerOrder.id, d, { status: "proposed" });
      const ceiling =
        c.offer.segment === "b2b" ? CASH_CEILING_B2B_MILLIMES : CASH_CEILING_B2C_MILLIMES;
      const unremitted = c.held.filter(
        (h) => (h.status ?? "open") === "open" || h.status === "declared",
      );
      const expected = cashMissionBlocked({
        toCollectMillimes: c.offer.mode === "account" ? 0 : c.offer.total,
        held: unremitted
          .filter((h) => h.segment === c.offer.segment)
          .reduce((n, h) => n + h.amount, 0),
        ceiling,
        oldestUnremittedAt: unremitted.length
          ? Math.min(...unremitted.map((h) => Date.parse(h.at)))
          : null,
        at: c.at,
        cutoffHour: CASH_HANDOVER_CUTOFF_HOUR_TUNIS,
        overrideActive: false,
      });
      expect(await blocked(d, mission, ts(c.at))).toBe(expected);
    });

  it("S2 R304: cash_blocked is for the driver themself, cash staff and dispatch staff; anyone else, and no actor, is 42501 (both forms)", async () => {
    const d = await account(db, "driver");
    const other = await account(db, "driver");
    const m = await finished(d, {
      total: 1000,
      kind: "delivery",
      paymentMode: "cashDelivery",
      parcels: [{}],
    });
    const three = (who: Caller | null) =>
      asApp(db, who, "select gestion.cash_blocked($1::uuid, $2::uuid, $3::timestamptz) as b", [
        d,
        m.mission,
        T0,
      ]);
    const two = (who: Caller | null) =>
      asApp(db, who, "select gestion.cash_blocked($1::uuid, $2::timestamptz) as b", [d, T0]);
    for (const call of [three, two]) {
      expect(await codeOf(call({ user: (await individual(db)).owner, role: "individual" }))).toBe(
        "42501",
      );
      expect(await codeOf(call(null))).toBe("42501");
      expect(await codeOf(call(drv(other)))).toBe("42501");
      expect(await codeOf(call(drv(d)))).toBe("ok");
      for (const role of [
        "operations",
        "logistics",
        "admin",
        "agent",
        "accountant",
        "cashier",
        "management",
      ])
        expect(await codeOf(call({ user: await account(db, role), role }))).toBe("ok");
      expect(
        await codeOf(
          call({ user: await account(db, "customer_service"), role: "customer_service" }),
        ),
      ).toBe("42501");
    }
  });

  it("the mission-agnostic form: late, else the ceiling reached in any segment, else null; and an unknown mission is P0002", async () => {
    const two = (d: string, at: number) =>
      asApp(
        db,
        { user: accountantId, role: "operations" },
        "select gestion.cash_blocked($1::uuid, $2::timestamptz) as b",
        [d, ts(at)],
      ).then((r) => r[0]!.b as string | null);
    expect(await two(await holder([]), OLD)).toBeNull();
    expect(
      await two(await holder([{ segment: "b2c", amount: 499_999, at: ts(OLD) }]), OLD),
    ).toBeNull();
    expect(await two(await holder([{ segment: "b2c", amount: 500_000, at: ts(OLD) }]), OLD)).toBe(
      "cashCeiling",
    );
    expect(await two(await holder([{ segment: "b2b", amount: 1_000_000, at: ts(OLD) }]), OLD)).toBe(
      "cashCeiling",
    );
    const late = await holder([{ segment: "b2c", amount: 500_000, at: ts(OLD) }]);
    expect(await two(late, DUE - 1)).toBe("cashCeiling");
    expect(await two(late, DUE)).toBe("cashNotRemitted");
    expect(
      await two(
        await holder([{ segment: "b2c", amount: 500_000, at: ts(OLD), status: "counted" }]),
        DUE + 1,
      ),
    ).toBeNull();
    expect(await codeOf(blocked(late, randomUUID(), ts(OLD)))).toBe("P0002");
  });

  it("is callable by the app and by fastgo_order_writer (dispatch, P2), not by the worker or PUBLIC", async () => {
    const r = await rows(
      `select p.oid::regprocedure::text as sig, has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_order_writer', p.oid, 'execute') as ow, has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro, pg_get_userbyid(p.proowner) as owner
         from pg_proc p where p.pronamespace = 'gestion'::regnamespace and p.proname = 'cash_blocked' order by 1`,
    );
    expect(r).toHaveLength(2);
    for (const f of r)
      expect(f).toMatchObject({
        app: true,
        ow: true,
        worker: false,
        ro: false,
        owner: "fastgo_cash_writer",
      });
  });
});

/** A session with `total` collected by `driver`, declared and counted by the cashier. */
async function flow(driver: string, total: number) {
  const m = await finished(driver, { total });
  const r = await collect(driver, m.mission, T0);
  return r.session_id as string;
}
const stateOf = async (s: string) =>
  (await rows("select * from gestion.cash_sessions where id = $1", [s]))[0]!;

describe("the steps: handover, count, confirm, resolve (T27, DR28, DR29, EX17, CC2, R702-R705)", () => {
  const gapAlerts = (s: string) =>
    rows(
      "select rule, recipient_role, dedupe_key, details from gestion.staff_alerts where kind = 'cashGap' and entity_id = $1",
      [s],
    );
  it("B2 R703: a count with a gap raises the cashGap alert at once (accountant); the driver's confirm adds no second one", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 10_000);
    await declare(drv(d), s, "open", 10_000);
    await countIt(cashier(), s, "declared", 9_000, "un billet manquant");
    expect(await gapAlerts(s)).toEqual([
      expect.objectContaining({
        rule: "R703",
        recipient_role: "accountant",
        dedupe_key: `cashGap:${s}`,
      }),
    ]);
    await confirm(drv(d), s, "counted", false, "pas d'accord");
    expect(await gapAlerts(s)).toHaveLength(1);
  });
  it("B2 R703: no gap, no alert at the count; a disagreement with gap 0 raises it at the confirm, once", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 10_000);
    await declare(drv(d), s, "open", 10_000);
    await countIt(cashier(), s, "declared", 10_000, null);
    expect(await gapAlerts(s)).toHaveLength(0);
    await confirm(drv(d), s, "counted", false, "je conteste");
    expect(await gapAlerts(s)).toHaveLength(1);
  });

  it("T27: the full flow with a gap: declare, count with a reason, the driver disagrees, two receipts, cashGap; the accountant escalates, management closes", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 10_000);
    expect(await lock(drv(d), s)).toMatchObject({
      status: "open",
      driver_id: d,
      counted_by: null,
      expected_millimes: 10_000,
    });
    expect(await declare(drv(d), s, "open", 10_000)).toMatchObject({
      status: "declared",
      declared_millimes: 10_000,
    });
    expect(await codeOf(countIt(cashier(), s, "declared", 9_000, null))).toBe("22023"); // R703: a gap without a reason
    const counted = await countIt(cashier(), s, "declared", 9_000, "un billet de 1 000 manquant");
    expect(counted).toMatchObject({
      status: "counted",
      counted_millimes: 9_000,
      gap_millimes: -1_000,
      count_reason: "un billet de 1 000 manquant",
    });
    expect(counted.counted_by).toMatchObject({ id: cashierId });
    expect((await stateOf(s)).expected_at_count_millimes).toBe("10000");
    expect(await codeOf(confirm(drv(d), s, "counted", false, "  "))).toBe("22023");
    const confirmed = await confirm(drv(d), s, "counted", false, "je n'étais pas là");
    expect(confirmed).toMatchObject({
      status: "gapPending",
      driver_agreed: false,
      driver_reason: "je n'étais pas là",
    });
    expect(confirmed.receipts.map((r: any) => r.party).sort()).toEqual(["cashier", "driver"]);
    expect(confirmed.receipts[0].number).toMatch(/^RC-\d{6,}$/);
    expect(
      await rows(
        "select kind, rule, recipient_role, dedupe_key, details from gestion.staff_alerts where entity_id = $1",
        [s],
      ),
    ).toEqual([
      expect.objectContaining({
        kind: "cashGap",
        rule: "R703",
        recipient_role: "accountant",
        dedupe_key: `cashGap:${s}`,
      }),
    ]);
    const escalated = await resolve(accountant(), s, "gapPending", "unjustified", "pas de preuve");
    expect(escalated).toMatchObject({
      status: "escalated",
      resolution: null,
      escalation: { decision: "unjustified", reason: "pas de preuve", by: { id: accountantId } },
    });
    expect(
      await rows(
        "select kind, recipient_role, rule from gestion.staff_alerts where entity_id = $1 and kind = 'cashEscalated'",
        [s],
      ),
    ).toEqual([{ kind: "cashEscalated", recipient_role: "management", rule: "R704" }]);
    const closed = await resolve(mgr(), s, "escalated", "justified", "preuve reçue");
    expect(closed).toMatchObject({
      status: "closed",
      resolution: { decision: "justified", reason: "preuve reçue", by: { id: mgrId } },
      escalation: { decision: "unjustified", by: { id: accountantId } },
    });
    expect(await count("gestion.cash_receipts", "session_id = $1", [s])).toBe(2);
    const audit = await rows(
      "select action from gestion.audit_events where entity = 'cash_session' and entity_id = $1 order by at, action",
      [s],
    );
    expect(audit.map((a) => a.action).sort()).toEqual([
      "cashCollected",
      "cashConfirmed",
      "cashCounted",
      "cashDeclared",
      "cashEscalated",
      "cashResolved",
    ]);
  });

  it("T27 R702: the driver agrees with a count of gap 0: closed at once, both receipts, no alert; agreeing with a gap goes to gapPending, still two receipts", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 4_000);
    await declare(drv(d), s, "open", 4_000);
    await countIt(cashier(), s, "declared", 4_000, null);
    const c = await confirm(drv(d), s, "counted", true, null);
    expect(c).toMatchObject({ status: "closed", gap_millimes: 0, resolution: null });
    expect(c.receipts).toHaveLength(2);
    expect(await count("gestion.staff_alerts", "entity_id = $1", [s])).toBe(0);
    expect((await stateOf(s)).closed_at).not.toBeNull();
    const s2 = await flow(d, 4_000);
    await declare(drv(d), s2, "open", 4_000);
    await countIt(cashier(), s2, "declared", 4_100, "monnaie en trop");
    const c2 = await confirm(drv(d), s2, "counted", true, null);
    expect(c2).toMatchObject({ status: "gapPending", gap_millimes: 100, driver_agreed: true });
    expect(c2.receipts).toHaveLength(2);
    expect(await count("gestion.staff_alerts", "entity_id = $1 and kind = 'cashGap'", [s2])).toBe(
      1,
    );
    // management may close a gapPending directly; justified by the accountant closes it
    const s3 = await flow(d, 1_000);
    await declare(drv(d), s3, "open", 1_000);
    await countIt(cashier(), s3, "declared", 0, "perdu");
    await confirm(drv(d), s3, "counted", true, null);
    expect(await resolve(accountant(), s3, "gapPending", "justified", "ok")).toMatchObject({
      status: "closed",
      escalation: null,
      resolution: { by: { id: accountantId } },
    });
    const s4 = await flow(d, 1_000);
    await declare(drv(d), s4, "open", 1_000);
    await countIt(cashier(), s4, "declared", 0, "perdu");
    await confirm(drv(d), s4, "counted", true, null);
    expect(await resolve(mgr(), s4, "gapPending", "unjustified", "faute")).toMatchObject({
      status: "closed",
      escalation: null,
      resolution: { decision: "unjustified" },
    });
  });

  it("refusals write nothing (RV-04): wrong from-state, wrong role (DR28, DR29), another driver's session (EX17), bad input, a session of nobody", async () => {
    const d = await account(db, "driver");
    const other = await account(db, "driver");
    const s = await flow(d, 10_000);
    const bad = async (work: Promise<unknown>, code: string, label: string) => {
      const before = await snapshot();
      expect([label, await codeOf(work)]).toEqual([label, code]);
      expect([label, await snapshot()]).toEqual([label, before]);
    };
    await bad(declare(drv(d), s, "declared", 10_000), "40001", "declare with the wrong from");
    await bad(declare(drv(d), s, "open", -1), "22023", "declare a negative amount");
    await bad(declare(drv(other), s, "open", 10_000), "P0002", "EX17 another driver declares");
    await bad(lock(drv(other), s), "P0002", "EX17 another driver locks");
    await bad(lock(drv(d), randomUUID()), "P0002", "unknown session");
    await bad(declare(cashier(), s, "open", 10_000), "42501", "the cashier declares");
    await bad(
      declare({ user: await account(db, "agent"), role: "agent" }, s, "open", 10_000),
      "P0002",
      "an agent cannot even see it",
    );
    // a session with nothing collected cannot be declared (noCash net)
    const empty = (
      await rows(
        "insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id",
        [await account(db, "driver"), T0],
      )
    )[0]!.id as string;
    await bad(
      declare(drv((await stateOf(empty)).driver_id), empty, "open", 0),
      "22023",
      "declare an empty session",
    );
    await declare(drv(d), s, "open", 10_000);
    await bad(declare(drv(d), s, "open", 10_000), "40001", "declare twice");
    // DR28: only the cashier counts
    for (const role of [
      "agent",
      "operations",
      "logistics",
      "customer_service",
      "accountant",
      "management",
      "admin",
      "driver",
      "individual",
      "merchant",
    ]) {
      const who = { user: role === "driver" ? d : await account(db, role), role };
      const code = ["agent", "customer_service", "admin", "individual", "merchant"].includes(role)
        ? "P0002"
        : "42501";
      await bad(countIt(who, s, "declared", 10_000, null), code, `DR28 ${role} counts`);
    }
    await bad(countIt(cashier(), s, "open", 10_000, null), "40001", "count with the wrong from");
    await bad(countIt(cashier(), s, "declared", -5, "x"), "22023", "count a negative amount");
    await bad(confirm(drv(d), s, "counted", true, null), "40001", "confirm before the count");
    await countIt(cashier(), s, "declared", 9_000, "x");
    await bad(
      confirm(drv(other), s, "counted", true, null),
      "P0002",
      "EX17 another driver confirms",
    );
    await bad(confirm(cashier(), s, "counted", true, null), "42501", "the cashier confirms");
    await bad(confirm(drv(d), s, "counted", false, null), "22023", "disagree with no reason");
    await bad(
      resolve(accountant(), s, "gapPending", "justified", "x"),
      "40001",
      "resolve before the answer",
    );
    await confirm(drv(d), s, "counted", true, null);
    // DR29: accountant and management resolve; the others do not
    for (const role of [
      "agent",
      "operations",
      "logistics",
      "customer_service",
      "cashier",
      "admin",
      "driver",
      "individual",
      "merchant",
    ]) {
      const who = { user: role === "driver" ? d : await account(db, role), role };
      const invisible = ["agent", "customer_service", "admin", "individual", "merchant"].includes(
        role,
      );
      await bad(
        resolve(who, s, "gapPending", "justified", "x"),
        invisible ? "P0002" : "42501",
        `DR29 ${role} resolves`,
      );
    }
    await bad(resolve(accountant(), s, "gapPending", "maybe", "x"), "22023", "unknown decision");
    await bad(resolve(accountant(), s, "gapPending", "justified", "  "), "22023", "blank reason");
    await bad(resolve(accountant(), s, "escalated", "justified", "x"), "40001", "wrong from");
    // the accountant cannot decide an escalated session
    await resolve(accountant(), s, "gapPending", "unjustified", "x");
    await bad(
      resolve(accountant(), s, "escalated", "justified", "x"),
      "40001",
      "notPending: accountant on escalated",
    );
    await bad(resolve(accountant(), s, "gapPending", "justified", "x"), "40001", "stale from");
  });

  it("the role is read from the stored account (RV-19): a closed driver, or a driver whose role changed, is refused", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 3_000);
    await q("update core.accounts set role = 'agent' where id = $1", [d]);
    expect(await codeOf(declare(drv(d), s, "open", 3_000))).toBe("P0002");
    await q(
      "update core.accounts set role = 'driver', status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [d],
    );
    expect(await codeOf(declare(drv(d), s, "open", 3_000))).toBe("42501");
    expect((await stateOf(s)).status).toBe("open");
    // a cashier whose stored role is no longer cashier is refused although the session still says cashier
    const d2 = await account(db, "driver");
    const s2 = await flow(d2, 3_000);
    await declare(drv(d2), s2, "open", 3_000);
    const c2 = await account(db, "cashier");
    await q("update core.accounts set role = 'agent' where id = $1", [c2]);
    expect(await codeOf(countIt({ user: c2, role: "cashier" }, s2, "declared", 3_000, null))).toBe(
      "P0002",
    );
  });

  it("CC2 R705: whoever counted can neither escalate nor resolve; the table says so even when the stored role changed in between", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 5_000);
    await declare(drv(d), s, "open", 5_000);
    const counter = await account(db, "cashier");
    await countIt({ user: counter, role: "cashier" }, s, "declared", 4_000, "écart");
    await confirm(drv(d), s, "counted", true, null);
    // the counter becomes an accountant after the count
    await q("update core.accounts set role = 'accountant' where id = $1", [counter]);
    const before = await snapshot();
    const ctx = { user: counter, role: "accountant" };
    for (const decision of ["justified", "unjustified"]) {
      const err = await resolve(ctx, s, "gapPending", decision, "x").then(
        () => null,
        (e) => e,
      );
      expect(err).toMatchObject({ code: "23514", constraint: "cash_sessions_other_resolver" });
    }
    await q("update core.accounts set role = 'management' where id = $1", [counter]);
    await expectDbError(
      resolve({ user: counter, role: "management" }, s, "gapPending", "justified", "x"),
      /cash_sessions_other_resolver/,
    );
    expect(await snapshot()).toBe(before);
    // somebody else can
    expect(await resolve(accountant(), s, "gapPending", "justified", "ok")).toMatchObject({
      status: "closed",
    });
  });

  it("lock_cash_session: a driver sees their own, staff who read cash see any, the others get nothing (DR27, EX17)", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 2_000);
    for (const role of ["cashier", "accountant", "management", "operations", "logistics"])
      expect((await lock({ user: await account(db, role), role }, s)).id).toBe(s);
    for (const role of ["agent", "customer_service", "admin", "individual", "merchant"])
      expect([role, await codeOf(lock({ user: await account(db, role), role }, s))]).toEqual([
        role,
        "P0002",
      ]);
    expect(await codeOf(lock(drv(await account(db, "driver")), s))).toBe("P0002");
  });

  it("the steps are not callable by the worker, readonly or PUBLIC; the helpers are internal", async () => {
    const r = (
      await rows(
        `select p.proname, has_function_privilege('fastgo_app', p.oid, 'execute') as app, has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
                has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro, pg_get_userbyid(p.proowner) as owner, p.prosecdef as def,
                p.proconfig::text as cfg
           from pg_proc p where p.pronamespace = 'gestion'::regnamespace order by 1`,
      )
    ).filter(
      (f) =>
        /cash|reconcile|unanswered/.test(f.proname) &&
        ![
          "cash_append_only",
          "cash_entries_guard",
          "cash_entries_amend",
          "cash_receipt_number",
          // INV3 (0067): the trigger of the invoice writer that settles an invoice with the freight cash
          "cash_entries_apply",
          "invoice_apply_cash",
          "invoices_apply_cash",
        ].includes(f.proname),
    );
    const app = new Set([
      "record_cash_collection",
      "cash_blocked",
      "lock_cash_session",
      "declare_cash_handover",
      "count_cash_session",
      "confirm_cash_count",
      "resolve_cash_gap",
      "read_cash_session",
      "enter_mission_cash",
      "driver_cash", // 0119: the cash card of A13, checks the role itself (DR27)
      "order_cash_receipts", // LIV-08 (0166): the sender's own order
      "recipient_cash_receipts", // LIV-08 (0166): the live link
    ]);
    expect(r.map((x) => x.proname)).toEqual(
      expect.arrayContaining([
        ...app,
        "reconcile_cash",
        "close_unanswered_counts", // WA8 (0202)
        "declare_unreachable_cash", // WA5 (0202): fastgo_driver_writer only, never the app
        "cash_session_json",
        "cash_lock_driver",
        "cash_offer",
        "cash_round_blocked", // #537 (0169): fastgo_order_writer only, never the app
        "approve_cash_ceiling", // 0117: fastgo_order_writer only, never the app
        "driver_cash_open", // ZB3 (0185): fastgo_driver_writer only, never the app
        "cash_receipts_paid", // LIV-08 (0166): internal, never the app
      ]),
    );
    for (const f of r) {
      expect([f.proname, f.owner, f.app, f.ro]).toEqual([
        f.proname,
        "fastgo_cash_writer",
        app.has(f.proname),
        false,
      ]);
      expect([f.proname, f.worker]).toEqual([
        f.proname,
        // WA8 (0202): the worker also closes the right counts nobody confirmed
        f.proname === "reconcile_cash" || f.proname === "close_unanswered_counts",
      ]);
      if (f.def) expect(f.cfg).toContain("search_path=pg_catalog, core, gestion, pg_temp");
    }
  });
});

describe("gestion.order_alert (GH-296, 0048): the alert of an order", () => {
  it("T42 R303: owned by fastgo_cash_writer, executable by fastgo_order_writer only; the app, worker, readonly and PUBLIC cannot", async () => {
    const r = await rows(
      `select pg_get_userbyid(p.proowner) as owner, p.prosecdef as def,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app, has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro, has_function_privilege('fastgo_order_writer', p.oid, 'execute') as writer,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_
         from pg_proc p where p.pronamespace = 'gestion'::regnamespace and p.proname = 'order_alert'`,
    );
    expect(r).toEqual([
      {
        owner: "fastgo_cash_writer",
        def: true,
        app: false,
        worker: false,
        ro: false,
        writer: true,
        public_: false,
      },
    ]);
  });

  it("T42 R303: refuses any kind but missionRefusals", async () => {
    await expect(
      q(
        `select gestion.order_alert('cashGap', 'R303', 'logistics', gen_random_uuid(), '{}'::jsonb, 'k', now())`,
      ),
    ).rejects.toThrow(/kind refused/);
  });
});

describe("gestion.cash_session_json: the one builder, in the shape of the contract (CashSession, CashSessionDetail)", () => {
  const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Record<string, any>;
  const ajv = new Ajv2020({ strict: false, validateSchema: false });
  const check = (name: "CashSession" | "CashSessionDetail", body: unknown) => {
    const validate = ajv.compile({
      $ref: `#/components/schemas/${name}`,
      components: spec.components,
    });
    const ok = validate(body);
    return ok ? null : JSON.stringify(validate.errors);
  };
  const read = (who: Caller, s: string, at: string) =>
    asApp(db, who, "select gestion.read_cash_session($1::uuid, $2::timestamptz) as r", [
      s,
      at,
    ]).then((r) => r[0]!.r as Record<string, any>);

  it("every status, as list shape and as detail, validates against the contract; entries only in the detail", async () => {
    const d = await account(db, "driver");
    const cod = await finished(d, {
      paymentMode: "cashDelivery",
      total: 4000,
      kind: "delivery",
      parcels: [{ cod: 1000, status: "handed_over" }],
    });
    const s = (await collect(d, cod.mission, T0)).session_id as string;
    const shapes: Record<string, any>[] = [];
    const snap = async () => {
      const detail = await read(drv(d), s, T0);
      expect(check("CashSessionDetail", detail), JSON.stringify(detail)).toBeNull();
      const base = { ...detail };
      delete base.entries;
      expect(check("CashSession", base)).toBeNull();
      shapes.push(detail);
      return detail;
    };
    const open = await snap();
    expect(open.expected).toEqual({
      total_millimes: 5000,
      b2b_millimes: 5000,
      b2c_millimes: 0,
      cod_millimes: 1000,
      freight_millimes: 4000,
    });
    expect(open.ceilings).toEqual({
      b2b: { held_millimes: 5000, ceiling_millimes: CASH_CEILING_B2B_MILLIMES, state: "ok" },
      b2c: { held_millimes: 0, ceiling_millimes: CASH_CEILING_B2C_MILLIMES, state: "ok" },
    });
    expect(open.entries).toHaveLength(2);
    expect(open.entries.find((e: any) => e.kind === "cod")).toMatchObject({
      tracking_number: expect.stringMatching(/^FG-/),
      parcel_id: cod.parcels[0],
      collected_millimes: 1000,
    });
    expect(open).toMatchObject({
      status: "open",
      opened_at: "2026-12-01T09:00:00.000Z",
      handover_due_at: "2026-12-02T17:00:00.000Z",
      late: false,
      declared_millimes: null,
      counted_by: null,
      gap_millimes: null,
      resolution: null,
      escalation: null,
      receipts: [],
      driver: { id: d },
    });
    await declare(drv(d), s, "open", 5000);
    expect((await snap()).ceilings).toBeNull();
    await countIt(cashier(), s, "declared", 4500, "écart");
    await snap();
    await confirm(drv(d), s, "counted", false, "non");
    await snap();
    await resolve(accountant(), s, "gapPending", "unjustified", "preuve");
    await snap();
    const last = (await resolve(mgr(), s, "escalated", "unjustified", "décision")) as Record<
      string,
      any
    >;
    expect(check("CashSession", last), JSON.stringify(last)).toBeNull();
    expect(last).not.toHaveProperty("entries");
    expect(shapes.map((x) => x.status)).toEqual([
      "open",
      "declared",
      "counted",
      "gapPending",
      "escalated",
    ]);
    expect((await read(mgr(), s, T0)).status).toBe("closed");
  });

  it("late is true only for open and declared sessions whose due time is past (R304); a counted one is never late; ceilings reach the warn and reached states", async () => {
    const d = await account(db, "driver");
    const m = await finished(d, { segment: "b2c", total: 450_000 });
    const s = (await collect(d, m.mission, T0)).session_id as string;
    expect((await read(drv(d), s, "2026-12-02T16:59:59Z")).late).toBe(false);
    expect((await read(drv(d), s, "2026-12-02T17:00:00Z")).late).toBe(true);
    expect((await read(drv(d), s, T0)).ceilings.b2c).toMatchObject({
      held_millimes: 450_000,
      state: "warn",
    });
    await declare(drv(d), s, "open", 450_000);
    expect((await read(drv(d), s, "2026-12-05T00:00:00Z")).late).toBe(true);
    await countIt(cashier(), s, "declared", 450_000, null);
    expect((await read(drv(d), s, "2026-12-05T00:00:00Z")).late).toBe(false);
    // the cutoff comes from the setting
    await q("update core.pricing_settings set cash_handover_cutoff_hour = 0");
    try {
      expect((await read(drv(d), s, T0)).handover_due_at).toBe("2026-12-01T23:00:00.000Z");
    } finally {
      await q("update core.pricing_settings set cash_handover_cutoff_hour = default");
    }
  });

  it("read_cash_session: the driver's own, staff who read cash, nobody else (DR27, EX17)", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 1_000);
    for (const role of ["cashier", "accountant", "management", "operations", "logistics"])
      expect((await read({ user: await account(db, role), role }, s, T0)).id).toBe(s);
    for (const role of ["agent", "customer_service", "admin", "individual", "merchant"])
      expect([role, await codeOf(read({ user: await account(db, role), role }, s, T0))]).toEqual([
        role,
        "P0002",
      ]);
    expect(await codeOf(read(drv(await account(db, "driver")), s, T0))).toBe("P0002");
  });
});

describe("gestion.reconcile_cash (worker, R304)", () => {
  const run = (at: string) =>
    asApp(
      db,
      null,
      "select gestion.reconcile_cash($1::timestamptz) as n",
      [at],
      "fastgo_worker",
    ).then((r) => Number(r[0]!.n));
  it("raises one cashNotRemitted alert per late open or declared session, once; never for a counted or closed one or one not yet late", async () => {
    const d = await account(db, "driver");
    const late = await flow(d, 1_000);
    const declaredLate = await flow(d, 1_000);
    const d2 = await account(db, "driver");
    const notYet = await flow(d2, 1_000);
    const d3 = await account(db, "driver");
    const counted = await flow(d3, 1_000);
    await declare(drv(d3), counted, "open", 1_000);
    await countIt(cashier(), counted, "declared", 1_000, null);
    void declaredLate;
    // late and declaredLate are both the open one of d (the second collection joined it): declare it, so d holds two sessions
    await declare(drv(d), late, "open", 2_000);
    const second = await flow(d, 500);
    const justBefore = "2026-12-02T16:59:59Z";
    expect(await run(justBefore)).toBe(0);
    const before = await count("gestion.audit_events", "action = 'cashNotRemittedRaised'");
    const alertsBefore = await count("gestion.staff_alerts", "kind = 'cashNotRemitted'");
    const n = await run("2026-12-02T17:00:00Z");
    // `late` (declared), `second` (open) and `notYet` (open) were all collected at T0, so all three are due now; `counted` is not. Sessions of the
    // other tests of this file (also collected at T0) are late too, so the count is at least 3 and the new alerts are exactly n.
    expect(n).toBeGreaterThanOrEqual(3);
    expect(await count("gestion.staff_alerts", "kind = 'cashNotRemitted'")).toBe(alertsBefore + n);
    const alerts = await rows(
      "select entity_id, kind, rule, recipient_role, dedupe_key, driver_id from gestion.staff_alerts where kind = 'cashNotRemitted' and entity_id = any($1) order by dedupe_key",
      [[late, second, notYet, counted]],
    );
    expect(alerts.map((a) => a.entity_id).sort()).toEqual([late, second, notYet].sort());
    for (const a of alerts)
      expect(a).toMatchObject({
        rule: "R304",
        recipient_role: "logistics",
        dedupe_key: `cashNotRemitted:${a.entity_id}`,
      });
    expect(await run("2026-12-03T10:00:00Z")).toBe(0);
    expect(await count("gestion.staff_alerts", "kind = 'cashNotRemitted'")).toBe(alertsBefore + n);
    expect(
      await count("gestion.audit_events", "action = 'cashNotRemittedRaised' and actor_id is null"),
    ).toBe(before + n);
  });

  it("only the worker may run it; it skips a session another transaction holds", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 1_000);
    for (const who of [drv(d), cashier(), accountant()])
      expect(
        await codeOf(
          asApp(db, who, "select gestion.reconcile_cash($1::timestamptz)", [
            "2026-12-09T00:00:00Z",
          ]),
        ),
      ).toBe("42501");
    // a transaction holds the row FOR UPDATE: the reconcile does not wait and does not alert for it
    const pg = (await import("pg")).default;
    const holder = new pg.Client({ connectionString: db.url("postgres") });
    await holder.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from gestion.cash_sessions where id = $1 for update", [s]);
      await run("2026-12-09T00:00:00Z");
      expect(await count("gestion.staff_alerts", "entity_id = $1", [s])).toBe(0);
    } finally {
      await holder.query("rollback");
      await holder.end();
    }
    await run("2026-12-09T00:00:00Z");
    expect(await count("gestion.staff_alerts", "entity_id = $1", [s])).toBe(1);
    // the worker reads no cash table directly
    expect(
      await codeOf(asApp(db, null, "select 1 from gestion.cash_sessions", [], "fastgo_worker")),
    ).toBe("42501");
  });
});

describe("races: two clients, one lock order (account, order, missions, parcels, driver, session)", () => {
  it("two first collections of one driver at once: one open session, both entries", async () => {
    for (let i = 0; i < 3; i += 1) {
      const d = await account(db, "driver");
      const a = await finished(d, { total: 1000 });
      const b = await finished(d, { segment: "b2c", total: 2000 });
      const [ra, rb] = await Promise.all([collect(d, a.mission, T0), collect(d, b.mission, T0)]);
      expect(ra.session_id).toBe(rb.session_id);
      expect(await count("gestion.cash_sessions", "driver_id = $1", [d])).toBe(1);
      expect(await count("gestion.cash_entries", "session_id = $1", [ra.session_id])).toBe(2);
    }
  });

  it("R607 two collections on two missions of the same order at once: the freight is recorded once", async () => {
    for (let i = 0; i < 3; i += 1) {
      const d = await account(db, "driver");
      const a = await finished(d, {
        paymentMode: "cashDelivery",
        total: 4000,
        kind: "delivery",
        parcels: [{ status: "handed_over" }, { status: "handed_over" }],
      });
      const d2 = await account(db, "driver");
      const m2 = await seedMission(db, a.order, d2, { kind: "delivery" });
      const res = await Promise.allSettled([collect(d, a.mission, T0), collect(d2, m2, T0)]);
      expect(res.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(
        await count("gestion.cash_entries", "order_id = $1 and kind = 'freight'", [a.order]),
      ).toBe(1);
      expect(await count("gestion.cash_entries", "order_id = $1 and kind = 'cod'", [a.order])).toBe(
        0,
      );
    }
  });

  it("the same mission collected twice at once: one set of entries, both answers the same session", async () => {
    const d = await account(db, "driver");
    const a = await finished(d, { total: 1000 });
    const [r1, r2] = await Promise.all([collect(d, a.mission, T0), collect(d, a.mission, T0)]);
    expect(r1.session_id).toBe(r2.session_id);
    expect([r1.replayed, r2.replayed].sort()).toEqual([false, true]);
    expect(await count("gestion.cash_entries", "mission_id = $1", [a.mission])).toBe(1);
  });

  it("a handover and a collection at once: no entry is ever added to a declared session after its handover", async () => {
    for (let i = 0; i < 4; i += 1) {
      const d = await account(db, "driver");
      const first = await finished(d, { total: 1000 });
      const s = (await collect(d, first.mission, T0)).session_id as string;
      const second = await finished(d, { total: 2000 });
      const res = await Promise.allSettled([
        declare(drv(d), s, "open", 1000),
        collect(d, second.mission, T0),
      ]);
      expect(res.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      const sess = await rows("select id, status from gestion.cash_sessions where driver_id = $1", [
        d,
      ]);
      expect(sess.filter((x) => x.status === "open").length).toBeLessThanOrEqual(1);
      const inDeclared = await count("gestion.cash_entries", "session_id = $1", [s]);
      // either the collection came first (the declared session has both and the handover amount is the driver's word) or second (new session)
      expect([1, 2]).toContain(inDeclared);
      expect(sess.length).toBe(inDeclared === 2 ? 1 : 2);
    }
  });

  it("two counts at once: one wins, the other is a state conflict (40001)", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 5_000);
    await declare(drv(d), s, "open", 5_000);
    const c2 = await account(db, "cashier");
    const res = await Promise.all([
      codeOf(countIt(cashier(), s, "declared", 5_000, null)),
      codeOf(countIt({ user: c2, role: "cashier" }, s, "declared", 4_000, "écart")),
    ]);
    expect(res.sort()).toEqual(["40001", "ok"]);
    expect(
      await count("gestion.audit_events", "action = 'cashCounted' and entity_id = $1", [s]),
    ).toBe(1);
  });

  it("a count and the driver's answer at once: the answer either waits for the count or conflicts, never sees a half count", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 5_000);
    await declare(drv(d), s, "open", 5_000);
    const res = await Promise.all([
      codeOf(countIt(cashier(), s, "declared", 5_000, null)),
      codeOf(confirm(drv(d), s, "counted", true, null)),
    ]);
    expect(res[0]).toBe("ok");
    expect(["ok", "40001"]).toContain(res[1]);
    const st = await stateOf(s);
    expect(st.status).toBe(res[1] === "ok" ? "closed" : "counted");
  });

  it("two resolutions at once: one wins, the other conflicts (40001)", async () => {
    const d = await account(db, "driver");
    const s = await flow(d, 5_000);
    await declare(drv(d), s, "open", 5_000);
    await countIt(cashier(), s, "declared", 4_000, "écart");
    await confirm(drv(d), s, "counted", true, null);
    const res = await Promise.all([
      codeOf(resolve(accountant(), s, "gapPending", "justified", "a")),
      codeOf(resolve(mgr(), s, "gapPending", "unjustified", "b")),
    ]);
    expect(res.sort()).toEqual(["40001", "ok"]);
    expect(
      await count("gestion.audit_events", "action = 'cashResolved' and entity_id = $1", [s]),
    ).toBe(1);
  });
});

describe("defaults of the settings are the domain's (the plan's provisional values)", () => {
  it("the warn percent and the cutoff in the definers' reads are the domain constants", async () => {
    const r = (
      await rows("select cash_warn_percent, cash_handover_cutoff_hour from core.pricing_settings")
    )[0]!;
    expect([r.cash_warn_percent, r.cash_handover_cutoff_hour]).toEqual([
      CASH_WARN_PERCENT,
      CASH_HANDOVER_CUTOFF_HOUR_TUNIS,
    ]);
  });
});
