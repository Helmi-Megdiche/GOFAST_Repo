/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handoverDueAt } from "@fastgo/domain";
import { Db } from "../db/index.ts";
import { runCashReconcile } from "../cash/cash-reconcile.ts";
import { account, asApp, codeOf, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-234 (C3): the worker's pass over the late handovers (R304), as the `fastgo_worker` login: one alert per late session, none twice, none for a
// session that is counted, and no right on the cash tables beyond the one definer.

let db: TestDb;
let worker: Db;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let priv: Awaited<ReturnType<typeof individual>>;
const rows = async (text: string, values: unknown[] = []) =>
  (await db.superClient.query(text, values)).rows as Record<string, any>[];

beforeAll(async () => {
  db = await startTestDb();
  worker = new Db(db.url("fastgo_worker"), 2);
  merchants = await seedMerchants(db);
  priv = await individual(db);
}, 240_000);
afterAll(async () => {
  await worker?.close();
  await db?.stop();
});

const T0 = "2026-12-01T09:00:00Z";
const DUE = handoverDueAt(Date.parse(T0), 18); // 2026-12-02 18:00 Tunis

async function opened(): Promise<{ driver: string; session: string }> {
  const driver = await account(db, "driver");
  const order = await seedOrder(db, merchants, priv, { total: 5000 });
  const mission = await seedMission(db, order.id, driver);
  const r = await asApp(
    db,
    { user: driver, role: "driver" },
    "select gestion.record_cash_collection($1::uuid, $2::timestamptz) as r",
    [mission, T0],
  );
  return { driver, session: r[0]!.r.session_id as string };
}

describe("R304 D8: the worker raises one cashNotRemitted alert per late session", () => {
  it("R304 a session past its handover time gets one alert for logistics, a second pass raises none, a pass before the time none", async () => {
    const { driver, session } = await opened();
    expect(await runCashReconcile(worker, () => new Date(DUE - 1000))).toBe(0);
    expect(
      await rows("select 1 from gestion.staff_alerts where entity_id = $1", [session]),
    ).toEqual([]);
    expect(await runCashReconcile(worker, () => new Date(DUE))).toBeGreaterThanOrEqual(1);
    const alerts = await rows(
      "select kind, rule, recipient_role, driver_id, dedupe_key from gestion.staff_alerts where entity_id = $1",
      [session],
    );
    expect(alerts).toEqual([
      {
        kind: "cashNotRemitted",
        rule: "R304",
        recipient_role: "logistics",
        driver_id: driver,
        dedupe_key: `cashNotRemitted:${session}`,
      },
    ]);
    expect(await runCashReconcile(worker, () => new Date(DUE + 3_600_000))).toBe(0);
    expect(
      (
        await rows("select count(*)::int as n from gestion.staff_alerts where entity_id = $1", [
          session,
        ])
      )[0]!.n,
    ).toBe(1);
    // the audit row of a system job has no actor
    expect(
      await rows(
        "select actor_id, actor_role from gestion.audit_events where action = 'cashNotRemittedRaised' and entity_id = $1",
        [session],
      ),
    ).toEqual([{ actor_id: null, actor_role: null }]);
  });

  it("R304 a counted session never raises an alert, whatever the time", async () => {
    const { driver, session } = await opened();
    const cashier = await account(db, "cashier");
    await asApp(
      db,
      { user: driver, role: "driver" },
      "select gestion.declare_cash_handover($1::uuid, 'open', 5000, $2::timestamptz)",
      [session, T0],
    );
    await asApp(
      db,
      { user: cashier, role: "cashier" },
      "select gestion.count_cash_session($1::uuid, 'declared', 5000, null, $2::timestamptz)",
      [session, T0],
    );
    await runCashReconcile(worker, () => new Date(DUE + 86_400_000));
    expect(
      await rows("select 1 from gestion.staff_alerts where entity_id = $1", [session]),
    ).toEqual([]);
  });

  it("R304 a declared session that is late is alerted too", async () => {
    const { driver, session } = await opened();
    await asApp(
      db,
      { user: driver, role: "driver" },
      "select gestion.declare_cash_handover($1::uuid, 'open', 5000, $2::timestamptz)",
      [session, T0],
    );
    await runCashReconcile(worker, () => new Date(DUE));
    expect(
      await rows("select kind from gestion.staff_alerts where entity_id = $1", [session]),
    ).toEqual([{ kind: "cashNotRemitted" }]);
  });
});

describe("RV-21: the worker has no right on the cash tables", () => {
  it("the worker login cannot select, insert, update or delete the cash tables (42501), and cannot call the steps", async () => {
    const { driver, session } = await opened();
    const as = (text: string, values: unknown[] = []) =>
      asApp(db, null, text, values, "fastgo_worker");
    for (const text of [
      "select * from gestion.cash_sessions",
      "select * from gestion.cash_entries",
      "select * from gestion.cash_receipts",
      "select * from gestion.staff_alerts",
      `insert into gestion.cash_sessions (driver_id, status, opened_at) values ('${driver}', 'open', now())`,
      `insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, dedupe_key) values ('cashGap', 'R703', 'accountant', 'cash_session', 'x', 'x')`,
      `update gestion.cash_sessions set status = 'closed' where id = '${session}'`,
      `delete from gestion.cash_entries`,
      `select gestion.record_cash_collection('${session}'::uuid, now())`,
      `select gestion.read_cash_session('${session}'::uuid, now())`,
      `select gestion.cash_blocked('${driver}'::uuid, now())`,
    ])
      expect([text, await codeOf(as(text))]).toEqual([text, "42501"]);
    expect(
      (await rows("select status from gestion.cash_sessions where id = $1", [session]))[0]!.status,
    ).toBe("open");
  });
});
