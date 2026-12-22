import { randomUUID } from "node:crypto";
import pg from "pg";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { runConfirmationAlerts } from "../orders/confirmation-alerts.ts";
import { individual, seedOrder } from "./cash-seed.ts";
import { expectDbError, seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// BOR4 (R210, T40): an order that waits too long in `received` raises one alert for the agents, sooner for Express. The worker (login
// `fastgo_worker`) runs `core.run_confirmation_alerts` at its own clock (RV-08). All data is fake.

const MIN = 60_000;
// Every order is created at CREATED; a pass is run `minutes` after it.
const CREATED = Date.UTC(2026, 11, 22, 8, 0);

let testDb: TestDb;
let db: Db;
let worker: Db;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const iso = (minutes: number) => new Date(CREATED + minutes * MIN).toISOString();

beforeAll(async () => {
  testDb = await startTestDb();
  merchants = await seedMerchants(testDb);
  db = new Db(testDb.url("fastgo_app"), 2);
  worker = new Db(testDb.url("fastgo_worker"), 2);
}, 240_000);
afterAll(async () => {
  await db?.close().catch(() => undefined);
  await worker?.close().catch(() => undefined);
  await testDb?.stop();
});

async function order(service = "standard", status = "received"): Promise<string> {
  const priv = await individual(testDb);
  const { id } = await seedOrder(testDb, merchants, priv, { segment: "b2c" });
  // `created_at` never changes once written (core.orders_freeze): the test date is set with the triggers off.
  await q(`begin;
    set local session_replication_role = replica;
    update core.orders set service = '${service}', status = '${status}', created_at = '${iso(0)}' where id = '${id}';
    commit`);
  return id;
}
const pass = (minutes: number) => runConfirmationAlerts(worker, () => new Date(iso(minutes)));
const alertsOf = async (orderId: string) =>
  (
    await q("select * from gestion.staff_alerts where entity = 'order' and entity_id = $1", [
      orderId,
    ])
  ).rows;
/** Each test starts with no order waiting. */
const quiet = () => q("update core.orders set status = 'confirmed' where status = 'received'");

describe("R210: the alert of an order that waits for its confirmation", () => {
  it("T40 R210: Express alerts at 15 minutes and not at 14, for the agents, with the service and the wait", async () => {
    await quiet();
    const id = await order("express");
    expect(await pass(14)).toEqual({ alerts: 0 });
    expect(await alertsOf(id)).toEqual([]);
    expect(await pass(15)).toEqual({ alerts: 1 });
    expect(await alertsOf(id)).toMatchObject([
      {
        kind: "confirmationWaiting",
        rule: "R210",
        recipient_role: "agent",
        entity: "order",
        driver_id: null,
        details: { service: "express", waited_minutes: 15 },
        dedupe_key: `R210:${id}`,
        created_at: new Date(iso(15)),
      },
    ]);
  });

  it("T40 R210: standard and scheduled alert at 60 minutes and not at 59", async () => {
    await quiet();
    const standard = await order("standard");
    const scheduled = await order("scheduled");
    expect(await pass(59)).toEqual({ alerts: 0 });
    expect(await pass(60)).toEqual({ alerts: 2 });
    for (const [id, service] of [
      [standard, "standard"],
      [scheduled, "scheduled"],
    ] as const)
      expect((await alertsOf(id)).map((a) => a.details)).toEqual([{ service, waited_minutes: 60 }]);
  });

  it("T40 R210: a confirmed or canceled order never alerts, and a second pass writes nothing", async () => {
    await quiet();
    const confirmed = await order("express", "confirmed");
    const canceled = await order("express", "canceled");
    const waiting = await order("express");
    expect(await pass(600)).toEqual({ alerts: 1 });
    expect(await alertsOf(confirmed)).toEqual([]);
    expect(await alertsOf(canceled)).toEqual([]);
    expect(await pass(1200)).toEqual({ alerts: 0 });
    expect(await alertsOf(waiting)).toHaveLength(1);
  });

  it("T40 R210: the delays in force are the ones used", async () => {
    await quiet();
    const express = await order("express");
    const standard = await order("standard");
    await q(
      "update core.pricing_settings set confirm_alert_express_minutes = 5, confirm_alert_standard_minutes = 120",
    );
    try {
      expect(await pass(60)).toEqual({ alerts: 1 });
      expect(await alertsOf(express)).toHaveLength(1);
      expect(await alertsOf(standard)).toEqual([]);
      expect(await pass(120)).toEqual({ alerts: 1 });
    } finally {
      await q(
        "update core.pricing_settings set confirm_alert_express_minutes = 15, confirm_alert_standard_minutes = 60",
      );
    }
  });

  it("T40 R210: the live outbox carries alert.created for the agents", async () => {
    await quiet();
    const id = await order("express");
    await pass(15);
    const sent = await q(
      `select payload from core.outbox where topic = 'live' and payload->>'name' = 'alert.created' and payload->'data'->>'order_id' = $1`,
      [id],
    );
    expect(sent.rows.map((r) => r.payload)).toMatchObject([
      {
        audience: { roles: ["agent"] },
        data: { kind: "confirmationWaiting", rule: "R210", recipient_role: "agent" },
      },
    ]);
  });

  it("T40 R210: an order another transaction holds is left to the next pass", async () => {
    await quiet();
    const held = await order("express");
    const other = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
    await other.connect();
    try {
      await other.query("begin");
      await other.query("set local role fastgo_order_writer");
      await other.query("select 1 from core.orders where id = $1 for no key update", [held]);
      expect(await pass(15)).toEqual({ alerts: 0 });
      await other.query("rollback");
    } finally {
      await other.end();
    }
    expect(await pass(16)).toEqual({ alerts: 1 });
  });

  it("T40 R210: an order confirmed while the pass is running raises nothing", async () => {
    await quiet();
    // The pass takes the orders by age, then by id: it stops on the first one's alert while the second is confirmed.
    const [first, second] = [await order("express"), await order("express")].sort() as [
      string,
      string,
    ];
    await q(`create function public.bor4_wait() returns trigger language plpgsql as $f$
             begin if new.entity_id = '${first}' then perform pg_advisory_xact_lock(4210); end if; return new; end $f$`);
    await q(
      "create trigger bor4_wait before insert on gestion.staff_alerts for each row execute function public.bor4_wait()",
    );
    const holder = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
    await holder.connect();
    try {
      await holder.query("select pg_advisory_lock(4210)");
      const running = pass(15);
      await expect
        .poll(
          async () =>
            (
              await q(
                "select 1 from pg_locks where locktype = 'advisory' and objid = 4210 and not granted",
              )
            ).rowCount,
          { timeout: 5_000 },
        )
        .toBe(1);
      await q("update core.orders set status = 'confirmed' where id = $1", [second]);
      await holder.query("select pg_advisory_unlock(4210)");
      expect(await running).toEqual({ alerts: 1 });
      expect(await alertsOf(first)).toHaveLength(1);
      expect(await alertsOf(second)).toEqual([]);
    } finally {
      await holder.end();
      await q("drop trigger bor4_wait on gestion.staff_alerts");
      await q("drop function public.bor4_wait()");
    }
  });

  it("T40 R210: one order that fails is skipped and does not stop the others", async () => {
    await quiet();
    const bad = await order("express");
    const good = await order("express");
    await q(`create function public.bor4_fail() returns trigger language plpgsql as $f$
             begin if new.entity_id = '${bad}' then raise exception 'boom'; end if; return new; end $f$`);
    await q(
      "create trigger bor4_fail before insert on gestion.staff_alerts for each row execute function public.bor4_fail()",
    );
    try {
      expect(await pass(15)).toEqual({ alerts: 1, skipped: 1 });
      expect(await alertsOf(good)).toHaveLength(1);
      expect(await alertsOf(bad)).toEqual([]);
    } finally {
      await q("drop trigger bor4_fail on gestion.staff_alerts");
      await q("drop function public.bor4_fail()");
    }
    expect(await pass(16)).toEqual({ alerts: 1 });
  });

  it("T40 R210: only the worker runs the job", async () => {
    const run = sql`select core.run_confirmation_alerts(now())`;
    const who = { userId: randomUUID(), accountId: randomUUID(), role: "admin" as const };
    await expectDbError(
      db.withActor(who, (tx) => tx.execute(run)),
      /permission denied/,
    );
  });

  it("T40 R210: order_alert takes the pairs of its two kinds only", async () => {
    for (const [kind, rule, role] of [
      ["confirmationWaiting", "R303", "agent"],
      ["confirmationWaiting", "R210", "logistics"],
      ["missionRefusals", "R210", "logistics"],
      ["cashGap", "R703", "accountant"],
    ])
      await expectDbError(
        q("select gestion.order_alert($1, $2, $3, gen_random_uuid(), '{}'::jsonb, 'k', now())", [
          kind,
          rule,
          role,
        ]),
        /kind refused/,
      );
  });
});
