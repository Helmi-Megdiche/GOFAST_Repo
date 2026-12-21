/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import {
  CASH_CEILING_B2B_MILLIMES,
  CASH_CEILING_B2C_MILLIMES,
  CASH_HANDOVER_CUTOFF_HOUR_TUNIS,
  CASH_WARN_PERCENT,
} from "@fastgo/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  account,
  asApp,
  codeOf,
  individual,
  ROLES,
  seedMission,
  seedOrder,
  type Caller,
} from "./cash-seed.ts";
import { expectDbError, seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-234 (C3), migration 0035, part 1: the cash tables, their CHECKs (RV-23: NULL on purpose), RLS (RV-21), the settings, the role groups.
// The definers are in cash-definers-db.int.test.ts.

let db: TestDb;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let driverA: string;
let cashier: string;
let accountantId: string;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];
const count = async (table: string, where = "true", values: unknown[] = []) =>
  Number((await q(`select count(*) as n from ${table} where ${where}`, values)).rows[0].n);

beforeAll(async () => {
  db = await startTestDb();
  merchants = await seedMerchants(db);
  driverA = await account(db, "driver");
  cashier = await account(db, "cashier");
  accountantId = await account(db, "accountant");
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const AT = "2026-12-01T08:00:00Z";
type Row = Record<string, unknown>;

/** The columns each status holds, written as the CHECKs say (so a case changes the smallest thing from a valid row). */
function sessionRow(status: string, over: Row = {}): Row {
  const declared = { declared_millimes: 1000, declared_at: AT };
  const counted = {
    counted_millimes: 1000,
    expected_at_count_millimes: 1000,
    counted_at: AT,
    counted_by: cashier,
  };
  const confirmed = { driver_confirmed_at: AT, driver_agreed: true };
  const base: Record<string, Row> = {
    open: {},
    declared: { ...declared },
    counted: { ...declared, ...counted },
    gapPending: {
      ...declared,
      ...counted,
      counted_millimes: 900,
      count_reason: "billet manquant",
      ...confirmed,
    },
    escalated: {
      ...declared,
      ...counted,
      counted_millimes: 900,
      count_reason: "billet manquant",
      ...confirmed,
      escalated_by: accountantId,
      escalated_at: AT,
      escalation_reason: "injustifié",
    },
    closed: { ...declared, ...counted, ...confirmed, closed_at: AT },
  };
  return { driver_id: driverA, status, opened_at: AT, ...base[status], ...over };
}
async function insertSession(row: Row): Promise<string> {
  const cols = Object.keys(row);
  return (
    await q(
      `insert into gestion.cash_sessions (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
      cols.map((c) => row[c]),
    )
  ).rows[0].id as string;
}
/** Each insert in its own driver (one open session per driver), so a case never meets another. */
async function freshDriver(): Promise<string> {
  return account(db, "driver");
}

describe("GH-234 schema: the CHECKs of cash_sessions (RV-23), each with the smallest input that breaks it", () => {
  it("a valid row of every status is accepted (CONTROL: the cases below change one thing)", async () => {
    for (const status of ["open", "declared", "counted", "gapPending", "escalated", "closed"])
      await insertSession(sessionRow(status, { driver_id: await freshDriver() }));
  });

  const cases: [string, string, () => Row, RegExp][] = [
    ["an unknown status", "open", () => ({ status: "paid" }), /cash_sessions_status\b/],
    ["a NULL status", "open", () => ({ status: null }), /null value|not-null/],
    [
      "a negative declared amount",
      "declared",
      () => ({ declared_millimes: -1 }),
      /cash_sessions_declared_millimes/,
    ],
    [
      "a declared amount with no declared time",
      "declared",
      () => ({ declared_at: null }),
      /cash_sessions_declared_pair/,
    ],
    [
      "a declared time with no declared amount",
      "declared",
      () => ({ declared_millimes: null }),
      /cash_sessions_declared_pair|cash_sessions_status_columns/,
    ],
    [
      "a negative counted amount",
      "counted",
      () => ({ counted_millimes: -1, expected_at_count_millimes: 0 }),
      /cash_sessions_counted_millimes/,
    ],
    [
      "a count with no counter",
      "counted",
      () => ({ counted_by: null }),
      /cash_sessions_count_group/,
    ],
    [
      "a count with no expected amount",
      "counted",
      () => ({ expected_at_count_millimes: null }),
      /cash_sessions_count_group/,
    ],
    ["a count with no time", "counted", () => ({ counted_at: null }), /cash_sessions_count_group/],
    [
      "a gap with no reason (R703)",
      "counted",
      () => ({ counted_millimes: 900 }),
      /cash_sessions_gap_reason/,
    ],
    [
      "a blank count reason",
      "counted",
      () => ({ count_reason: "   " }),
      /cash_sessions_reasons_not_blank/,
    ],
    [
      "an answer with no agreement",
      "gapPending",
      () => ({ driver_agreed: null }),
      /cash_sessions_confirm_pair/,
    ],
    [
      "an agreement with no time",
      "gapPending",
      () => ({ driver_confirmed_at: null }),
      /cash_sessions_confirm_pair/,
    ],
    [
      "a disagreement with no reason",
      "gapPending",
      () => ({ driver_agreed: false }),
      /cash_sessions_driver_reason/,
    ],
    [
      "a blank driver reason",
      "gapPending",
      () => ({ driver_agreed: false, driver_reason: " " }),
      /cash_sessions_reasons_not_blank/,
    ],
    [
      "an escalation with no reason",
      "escalated",
      () => ({ escalation_reason: null }),
      /cash_sessions_escalation_group/,
    ],
    [
      "a blank escalation reason",
      "escalated",
      () => ({ escalation_reason: "  " }),
      /cash_sessions_reasons_not_blank/,
    ],
    [
      "a resolution missing its reason",
      "closed",
      () => ({ resolved_decision: "justified", resolved_by: accountantId, resolved_at: AT }),
      /cash_sessions_resolution_group/,
    ],
    [
      "an unknown decision",
      "closed",
      () => ({
        resolved_decision: "maybe",
        resolved_by: accountantId,
        resolved_at: AT,
        resolution_reason: "x",
      }),
      /cash_sessions_resolved_decision/,
    ],
    [
      "the counter resolving (CC2)",
      "closed",
      () => ({
        resolved_decision: "justified",
        resolved_by: cashier,
        resolved_at: AT,
        resolution_reason: "x",
      }),
      /cash_sessions_other_resolver/,
    ],
    [
      "the counter escalating (CC2)",
      "escalated",
      () => ({ escalated_by: cashier }),
      /cash_sessions_other_resolver/,
    ],
    [
      "open with a declared amount",
      "open",
      () => ({ declared_millimes: 1, declared_at: AT }),
      /cash_sessions_status_columns/,
    ],
    [
      "declared with a count",
      "declared",
      () => ({
        counted_millimes: 0,
        expected_at_count_millimes: 0,
        counted_at: AT,
        counted_by: cashier,
      }),
      /cash_sessions_status_columns/,
    ],
    [
      "counted with an answer",
      "counted",
      () => ({ driver_confirmed_at: AT, driver_agreed: true }),
      /cash_sessions_status_columns/,
    ],
    [
      "gapPending with an escalation",
      "gapPending",
      () => ({ escalated_by: accountantId, escalated_at: AT, escalation_reason: "x" }),
      /cash_sessions_status_columns/,
    ],
    [
      "closed with no closing time",
      "closed",
      () => ({ closed_at: null }),
      /cash_sessions_status_columns/,
    ],
    [
      "a closing time on a session that is not closed",
      "gapPending",
      () => ({ closed_at: AT }),
      /cash_sessions_status_columns/,
    ],
    [
      "closed by the answer although the driver disagreed",
      "closed",
      () => ({ driver_agreed: false, driver_reason: "non" }),
      /cash_sessions_status_columns/,
    ],
    [
      "closed by the answer although there is a gap",
      "closed",
      () => ({ counted_millimes: 900, count_reason: "x" }),
      /cash_sessions_status_columns/,
    ],
    [
      "a reason on a session that was not counted",
      "declared",
      () => ({ count_reason: "x" }),
      /cash_sessions_status_columns/,
    ],
  ];
  for (const [name, status, over, pattern] of cases)
    it(`refuses ${name}`, async () => {
      await expectDbError(
        insertSession(sessionRow(status, { driver_id: await freshDriver(), ...over() })),
        pattern,
      );
    });

  it("a second `open` session of a driver is refused (23505), a declared one next to it is fine, and two drivers each have one", async () => {
    const d = await freshDriver();
    await insertSession(sessionRow("open", { driver_id: d }));
    expect(await codeOf(insertSession(sessionRow("open", { driver_id: d })))).toBe("23505");
    await expectDbError(
      insertSession(sessionRow("open", { driver_id: d })),
      /cash_sessions_one_open/,
    );
    await insertSession(sessionRow("declared", { driver_id: d }));
    await insertSession(sessionRow("declared", { driver_id: d }));
    await insertSession(sessionRow("open", { driver_id: await freshDriver() }));
  });

  it("the driver must be an account", async () => {
    await expectDbError(
      insertSession(sessionRow("open", { driver_id: randomUUID() })),
      /foreign key/,
    );
  });
});

async function liveSession(over: Row = {}): Promise<{ session: string; driver: string }> {
  const driver = await freshDriver();
  return {
    session: await insertSession(sessionRow("open", { driver_id: driver, ...over })),
    driver,
  };
}
async function freightOrder() {
  const o = await seedOrder(db, merchants, await individual(db), {
    segment: "b2b",
    parcels: [{ cod: 2000 }],
  });
  return o;
}

describe("GH-234 schema: cash_entries (append-only) and cash_receipts", () => {
  const entry = (
    session: string,
    driver: string,
    order: string,
    mission: string,
    over: Row = {},
  ): Row => ({
    session_id: session,
    driver_id: driver,
    mission_id: mission,
    order_id: order,
    parcel_id: null,
    segment: "b2b",
    kind: "freight",
    expected_millimes: 5000,
    collected_millimes: 5000,
    reason: null,
    collected_at: AT,
    ...over,
  });
  const insertEntry = (row: Row) => {
    const cols = Object.keys(row);
    return q(
      `insert into gestion.cash_entries (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
      cols.map((c) => row[c]),
    );
  };

  it("CHECKs: kind and parcel go together, amounts, the reason when the amount differs (RV-23)", async () => {
    const o = await freightOrder();
    const { session, driver } = await liveSession();
    const mission = await seedMission(db, o.id, driver);
    const e = (over: Row) => entry(session, driver, o.id, mission, over);
    await expectDbError(insertEntry(e({ kind: "cod" })), /cash_entries_kind_parcel/);
    await expectDbError(insertEntry(e({ parcel_id: o.parcels[0] })), /cash_entries_kind_parcel/);
    await expectDbError(insertEntry(e({ kind: "loan" })), /cash_entries_kind/);
    await expectDbError(insertEntry(e({ segment: "b3b" })), /cash_entries_segment/);
    await expectDbError(
      insertEntry(e({ expected_millimes: 0, collected_millimes: 0 })),
      /cash_entries_expected/,
    );
    await expectDbError(
      insertEntry(e({ collected_millimes: -1, reason: "x" })),
      /cash_entries_collected/,
    );
    await expectDbError(insertEntry(e({ collected_millimes: 4000 })), /cash_entries_gap_reason/);
    await expectDbError(
      insertEntry(e({ collected_millimes: 4000, reason: "  " })),
      /cash_entries_reason_not_blank|cash_entries_gap_reason/,
    );
    await expectDbError(insertEntry(e({ collected_at: null })), /null value/);
    // CONTROL: a short collection with a reason, and a zero collection with a reason, are valid
    await insertEntry(e({ collected_millimes: 4000, reason: "client a payé moins" }));
    expect(await count("gestion.cash_entries", "session_id = $1", [session])).toBe(1);
  });

  it("one freight entry per mission, one cod entry per (mission, parcel)", async () => {
    const o = await freightOrder();
    const { session, driver } = await liveSession();
    const mission = await seedMission(db, o.id, driver, { kind: "delivery" });
    const e = (over: Row) => entry(session, driver, o.id, mission, over);
    await insertEntry(e({}));
    await expectDbError(insertEntry(e({})), /cash_entries_one_freight/);
    const cod = e({
      kind: "cod",
      parcel_id: o.parcels[0],
      expected_millimes: 2000,
      collected_millimes: 2000,
    });
    await insertEntry(cod);
    await expectDbError(insertEntry(cod), /cash_entries_one_cod/);
  });

  it("R607 one freight entry per order and one cod entry per parcel, whatever the mission (23505)", async () => {
    const o = await freightOrder();
    const { session, driver } = await liveSession();
    const m1 = await seedMission(db, o.id, driver, { kind: "delivery" });
    const m2 = await seedMission(db, o.id, driver, { kind: "delivery" });
    await insertEntry(entry(session, driver, o.id, m1, {}));
    await expectDbError(
      insertEntry(entry(session, driver, o.id, m2, {})),
      /cash_entries_one_freight/,
    );
    const cod = (m: string) =>
      entry(session, driver, o.id, m, {
        kind: "cod",
        parcel_id: o.parcels[0],
        expected_millimes: 2000,
        collected_millimes: 2000,
      });
    await insertEntry(cod(m1));
    await expectDbError(insertEntry(cod(m2)), /cash_entries_one_cod/);
    expect(await codeOf(insertEntry(entry(session, driver, o.id, m2, {})))).toBe("23505");
  });

  it("an entry goes only to an `open` session of the same driver (trigger)", async () => {
    const o = await freightOrder();
    const declared = await insertSession(
      sessionRow("declared", { driver_id: await freshDriver() }),
    );
    const { session, driver } = await liveSession();
    const mission = await seedMission(db, o.id, driver);
    const other = await freshDriver();
    await expectDbError(
      insertEntry(
        entry(
          declared,
          (await rows("select driver_id from gestion.cash_sessions where id = $1", [declared]))[0]!
            .driver_id,
          o.id,
          mission,
        ),
      ),
      /open session/,
    );
    await expectDbError(insertEntry(entry(session, other, o.id, mission)), /open session/);
    await expectDbError(
      insertEntry(entry(randomUUID(), driver, o.id, mission)),
      /foreign key|open session/,
    );
  });

  it("append-only: UPDATE, DELETE and TRUNCATE are refused even for the superuser", async () => {
    const o = await freightOrder();
    const { session, driver } = await liveSession();
    const mission = await seedMission(db, o.id, driver);
    await insertEntry(entry(session, driver, o.id, mission));
    await insertSession(sessionRow("closed", { driver_id: await freshDriver() }));
    // INV3 (0066): payments reference the entries, so TRUNCATE is also stopped by the foreign key before the trigger runs.
    for (const stmt of [
      "update gestion.cash_entries set collected_millimes = 1",
      "delete from gestion.cash_entries",
      "truncate gestion.cash_entries",
    ])
      await expectDbError(
        q(stmt),
        /append-only|cannot truncate a table referenced in a foreign key/,
      );
    expect(await count("gestion.cash_entries", "session_id = $1", [session])).toBe(1);
  });

  it("receipts: two parties, one each per session, numbers `RC-` + 6 digits or more from a sequence, append-only", async () => {
    const s = await insertSession(sessionRow("closed", { driver_id: await freshDriver() }));
    const a = (
      await q(
        "insert into gestion.cash_receipts (session_id, party, issued_at) values ($1, 'driver', $2) returning number",
        [s, AT],
      )
    ).rows[0].number as string;
    const b = (
      await q(
        "insert into gestion.cash_receipts (session_id, party, issued_at) values ($1, 'cashier', $2) returning number",
        [s, AT],
      )
    ).rows[0].number as string;
    expect(a).toMatch(/^RC-\d{6,}$/);
    expect(b).toMatch(/^RC-\d{6,}$/);
    expect(a).not.toBe(b);
    await expectDbError(
      q(
        "insert into gestion.cash_receipts (session_id, party, issued_at) values ($1, 'driver', $2)",
        [s, AT],
      ),
      /cash_receipts_session_id_party_key|cash_receipts_one_per_party/,
    );
    await expectDbError(
      q(
        "insert into gestion.cash_receipts (session_id, party, issued_at) values ($1, 'auditor', $2)",
        [s, AT],
      ),
      /cash_receipts_party/,
    );
    await expectDbError(
      q(
        "insert into gestion.cash_receipts (session_id, party, number, issued_at) values ($1, 'driver', 'X-1', $2)",
        [await insertSession(sessionRow("closed", { driver_id: await freshDriver() })), AT],
      ),
      /cash_receipts_number_format/,
    );
    await expectDbError(q("update gestion.cash_receipts set number = 'RC-999999'"), /append-only/);
    await expectDbError(q("delete from gestion.cash_receipts"), /append-only/);
    await expectDbError(q("truncate gestion.cash_receipts"), /append-only/);
    const n = async (v: number) =>
      (await q("select gestion.cash_receipt_number($1) as n", [v])).rows[0].n;
    expect([await n(1), await n(999_999), await n(1_000_000), await n(12_345_678)]).toEqual([
      "RC-000001",
      "RC-999999",
      "RC-1000000",
      "RC-12345678",
    ]);
  });

  it("staff_alerts: the kinds of C3, a unique dedupe key, no blank rule", async () => {
    const ins = (over: Row) => {
      const row: Row = {
        kind: "cashGap",
        rule: "R703",
        recipient_role: "accountant",
        driver_id: driverA,
        entity: "cash_session",
        entity_id: randomUUID(),
        dedupe_key: `k:${randomUUID()}`,
        created_at: AT,
        ...over,
      };
      const cols = Object.keys(row);
      return q(
        `insert into gestion.staff_alerts (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
        cols.map((c) => row[c]),
      );
    };
    for (const kind of [
      "ceilingWarn",
      "cashCeiling",
      "cashNotRemitted",
      "cashGap",
      "cashEscalated",
    ])
      await ins({ kind });
    await expectDbError(ins({ kind: "other" }), /staff_alerts_kind/);
    await expectDbError(ins({ rule: " " }), /staff_alerts_rule/);
    await expectDbError(ins({ recipient_role: "" }), /staff_alerts_recipient/);
    await expectDbError(ins({ dedupe_key: null }), /null value/);
    await ins({ dedupe_key: "same" });
    await expectDbError(ins({ dedupe_key: "same" }), /staff_alerts_dedupe_key_key/);
    expect((await rows("select details from gestion.staff_alerts limit 1"))[0]!.details).toEqual(
      {},
    );
  });
});

describe("GH-234 schema: RV-21, the app and the worker write nothing; every write read back as the superuser", () => {
  const who = (role: string, user: string): Caller => ({ user, role });
  it("INSERT, UPDATE and DELETE are refused (42501) for a driver, the cashier, the accountant and admin, and the rows are unchanged", async () => {
    const { session, driver } = await liveSession();
    const o = await freightOrder();
    const mission = await seedMission(db, o.id, driver);
    const adminId = await account(db, "admin");
    const before = {
      s: await rows("select * from gestion.cash_sessions where id = $1", [session]),
    };
    const callers = [
      who("driver", driver),
      who("cashier", cashier),
      who("accountant", accountantId),
      who("admin", adminId),
    ];
    const statements: [string, unknown[]][] = [
      [
        "insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', now())",
        [driver],
      ],
      ["update gestion.cash_sessions set status = 'closed'", []],
      ["delete from gestion.cash_sessions", []],
      [
        `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
        values ($1, $2, $3, $4, 'b2b', 'freight', 1, 1, now())`,
        [session, driver, mission, o.id],
      ],
      ["update gestion.cash_entries set collected_millimes = 0", []],
      ["delete from gestion.cash_entries", []],
      [
        "insert into gestion.cash_receipts (session_id, party, issued_at) values ($1, 'driver', now())",
        [session],
      ],
      ["update gestion.cash_receipts set party = 'cashier'", []],
      ["delete from gestion.cash_receipts", []],
      [
        "insert into gestion.staff_alerts (kind, rule, recipient_role, entity, dedupe_key, created_at) values ('cashGap', 'R703', 'accountant', 'x', 'k', now())",
        [],
      ],
      ["update gestion.staff_alerts set recipient_role = 'admin'", []],
      ["delete from gestion.staff_alerts", []],
      ["truncate gestion.cash_entries", []],
    ];
    for (const c of callers)
      for (const [text, values] of statements)
        expect([c.role, text.slice(0, 40), await codeOf(asApp(db, c, text, values))]).toEqual([
          c.role,
          text.slice(0, 40),
          "42501",
        ]);
    // the worker too
    for (const [text, values] of statements)
      expect(await codeOf(asApp(db, null, text, values, "fastgo_worker"))).toBe("42501");
    expect(await rows("select * from gestion.cash_sessions where id = $1", [session])).toEqual(
      before.s,
    );
    expect(await count("gestion.cash_entries", "session_id = $1", [session])).toBe(0);
    expect(await count("gestion.cash_receipts", "session_id = $1", [session])).toBe(0);
  });

  it("DR27: management, operations, logistics, accountant and cashier read every session; agent, customer_service, admin, individual, merchant read none; a driver reads their own", async () => {
    const a = await liveSession();
    const b = await liveSession();
    const total = await count("gestion.cash_sessions");
    const visible = async (c: Caller) =>
      (await asApp(db, c, "select id from gestion.cash_sessions")).map((r) => r.id as string);
    for (const role of ["management", "operations", "logistics", "accountant", "cashier"]) {
      const ids = await visible(who(role, await account(db, role)));
      expect([role, ids.length]).toEqual([role, total]);
    }
    for (const role of ["agent", "customer_service", "admin", "individual", "merchant"])
      expect([role, await visible(who(role, await account(db, role)))]).toEqual([role, []]);
    expect(await visible(who("driver", a.driver))).toEqual([a.session]);
    expect(await visible(who("driver", b.driver))).toEqual([b.session]);
    // someone who is not a driver but carries a driver's id in the session: the policy reads the id, so it still shows only that id's rows
    expect(await visible(who("agent", a.driver))).toEqual([a.session]);
  });

  it("EX17: entries and receipts are as visible as their session", async () => {
    const o = await freightOrder();
    const { session, driver } = await liveSession();
    const other = await liveSession();
    const mission = await seedMission(db, o.id, driver);
    await q(
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
       values ($1, $2, $3, $4, 'b2b', 'freight', 5000, 5000, $5)`,
      [session, driver, mission, o.id, AT],
    );
    const seen = (c: Caller) => asApp(db, c, "select session_id from gestion.cash_entries");
    expect((await seen(who("driver", driver))).length).toBe(1);
    expect(await seen(who("driver", other.driver))).toEqual([]);
    expect(await seen(who("agent", await account(db, "agent")))).toEqual([]);
    expect((await seen(who("cashier", cashier))).length).toBeGreaterThanOrEqual(1);
    const s2 = await insertSession(sessionRow("closed", { driver_id: await freshDriver() }));
    await q(
      "insert into gestion.cash_receipts (session_id, party, issued_at) values ($1, 'driver', $2)",
      [s2, AT],
    );
    const receipts = (c: Caller) => asApp(db, c, "select session_id from gestion.cash_receipts");
    expect(await receipts(who("driver", driver))).toEqual([]);
    expect((await receipts(who("accountant", accountantId))).length).toBeGreaterThanOrEqual(1);
  });

  it("alerts: a role reads the alerts addressed to it, nobody else's", async () => {
    await q(
      `insert into gestion.staff_alerts (kind, rule, recipient_role, entity, dedupe_key, created_at) values
         ('cashGap', 'R703', 'accountant', 'cash_session', 'rls-1', $1), ('cashEscalated', 'R704', 'management', 'cash_session', 'rls-2', $1)`,
      [AT],
    );
    const mine = async (role: string) =>
      (
        await asApp(
          db,
          who(role, await account(db, role)),
          "select dedupe_key from gestion.staff_alerts where dedupe_key like 'rls-%'",
        )
      ).map((r) => r.dedupe_key);
    expect(await mine("accountant")).toEqual(["rls-1"]);
    expect(await mine("management")).toEqual(["rls-2"]);
    expect(await mine("cashier")).toEqual([]);
    expect(await mine("driver")).toEqual([]);
    expect(
      await asApp(db, null, "select 1 from gestion.staff_alerts", [], "fastgo_worker").catch(
        (e) => e.code,
      ),
    ).toBe("42501");
  });

  it("DR27 role groups: reads = management, operations, logistics, accountant, cashier; counts = cashier; resolves = accountant, management", async () => {
    const group = async (fn: string) => {
      const ok: string[] = [];
      for (const role of [...ROLES, "driver", "individual", "merchant"]) {
        const r = await asApp(db, { user: randomUUID(), role }, `select core.${fn}() as ok`);
        if (r[0]!.ok) ok.push(role);
      }
      return ok.sort();
    };
    expect(await group("staff_reads_cash")).toEqual([
      "accountant",
      "cashier",
      "logistics",
      "management",
      "operations",
    ]);
    expect(await group("staff_counts_cash")).toEqual(["cashier"]);
    expect(await group("staff_resolves_cash")).toEqual(["accountant", "management"]);
    // no role at all: nobody
    expect((await asApp(db, null, "select core.staff_reads_cash() as ok"))[0]!.ok).toBe(false);
  });
});

describe("GH-234 schema: the cash settings", () => {
  it("default to the domain's constants; a bad value or NULL is refused; the app reads them and cannot write them", async () => {
    const r = (
      await rows(
        "select cash_ceiling_b2b_millimes, cash_ceiling_b2c_millimes, cash_warn_percent, cash_handover_cutoff_hour from core.pricing_settings",
      )
    )[0]!;
    expect({
      b2b: Number(r.cash_ceiling_b2b_millimes),
      b2c: Number(r.cash_ceiling_b2c_millimes),
      warn: r.cash_warn_percent,
      cutoff: r.cash_handover_cutoff_hour,
    }).toEqual({
      b2b: CASH_CEILING_B2B_MILLIMES,
      b2c: CASH_CEILING_B2C_MILLIMES,
      warn: CASH_WARN_PERCENT,
      cutoff: CASH_HANDOVER_CUTOFF_HOUR_TUNIS,
    });
    for (const [col, bad] of [
      ["cash_ceiling_b2c_millimes", "-1"],
      ["cash_warn_percent", "0"],
      ["cash_warn_percent", "101"],
      ["cash_handover_cutoff_hour", "-1"],
      ["cash_handover_cutoff_hour", "24"],
      ["cash_ceiling_b2c_millimes", "null"],
      ["cash_warn_percent", "null"],
      ["cash_handover_cutoff_hour", "null"],
    ] as const)
      await expectDbError(q(`update core.pricing_settings set ${col} = ${bad}`), new RegExp(col));
    // boundaries are accepted, then put back
    await q(
      "update core.pricing_settings set cash_warn_percent = 1, cash_handover_cutoff_hour = 0, cash_ceiling_b2c_millimes = 0",
    );
    await q(
      "update core.pricing_settings set cash_warn_percent = 100, cash_handover_cutoff_hour = 23",
    );
    await q(
      "update core.pricing_settings set cash_warn_percent = default, cash_handover_cutoff_hour = default, cash_ceiling_b2c_millimes = default",
    );
    expect(
      await codeOf(
        asApp(
          db,
          { user: driverA, role: "driver" },
          "update core.pricing_settings set cash_warn_percent = 1",
        ),
      ),
    ).toBe("42501");
    expect(
      (
        await asApp(
          db,
          { user: driverA, role: "driver" },
          "select cash_warn_percent from core.pricing_settings",
        )
      )[0],
    ).toEqual({ cash_warn_percent: 80 });
  });
});
