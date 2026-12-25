/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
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
  type OrderSeed,
} from "./cash-seed.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// INV3 (FIN-05, R608, R605, DR26), the database side: migration 0067. The payments of the accountant, the settle of the invoice, the cash a driver
// collected (#349) and the amount due that reads the invoices. Scenario IDs: T26, DR26, R608, R602, R605, T25.

let db: TestDb;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let priv: Awaited<ReturnType<typeof individual>>;
let accountantId: string;
const T0 = "2026-12-10T09:00:00Z";
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];
const acc = (): Caller => ({ user: accountantId, role: "accountant" });

beforeAll(async () => {
  db = await startTestDb();
  merchants = await seedMerchants(db);
  priv = await individual(db);
  accountantId = await account(db, "accountant");
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/** A delivered order of the private customer: its invoice (freight `base + weight`, and the return fees when `fees` is given). */
async function invoiced(
  o: OrderSeed & { fees?: number[]; status?: string } = {},
  base = 10000,
  weight = 2000,
): Promise<{ order: string; invoice: string; total: number; parcels: string[] }> {
  const seeded = await seedOrder(db, merchants, priv, { segment: "b2c", ...o });
  await q(
    `update core.orders set lines = $2::jsonb, null_lines = array['vat', 'stamp'], total_millimes = $3 where id = $1`,
    [
      seeded.id,
      JSON.stringify([
        { kind: "base", millimes: base },
        { kind: "weight", millimes: weight },
        { kind: "vat", millimes: null },
        { kind: "stamp", millimes: null },
      ]),
      base + weight,
    ],
  );
  await q("begin");
  for (const [i, fee] of (o.fees ?? []).entries())
    await q(
      "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, $4)",
      [seeded.parcels[i], seeded.id, priv.owner, fee],
    );
  await q("update core.orders set status = $2 where id = $1", [seeded.id, o.status ?? "delivered"]);
  await q("commit");
  const inv = (
    await rows("select * from gestion.invoices where source_order_id = $1", [seeded.id])
  )[0]!;
  return {
    order: seeded.id,
    invoice: inv.id,
    total: Number(inv.total_millimes),
    parcels: seeded.parcels,
  };
}
const pay = (
  invoice: string,
  amount: number,
  ref = "VIR-001",
  paidOn = "2026-12-09",
  at = T0,
  method = "transfer",
) =>
  asApp(
    db,
    acc(),
    "select gestion.create_payment($1::uuid, $2::bigint, $3, $4, $5::date, $6::timestamptz) as r",
    [invoice, amount, method, ref, paidOn, at],
  ).then((r) => r[0]!.r as Record<string, any>);
const cancel = (id: string, reason = "bounced cheque", at = T0, who: Caller = acc()) =>
  asApp(db, who, "select gestion.cancel_payment($1::uuid, $2, $3::timestamptz) as r", [
    id,
    reason,
    at,
  ]).then((r) => r[0]!.r as Record<string, any> | null);
const invoiceOf = async (id: string) =>
  (
    await rows("select status, due_millimes, total_millimes from gestion.invoices where id = $1", [
      id,
    ])
  )[0]!;
const paymentsCount = async () =>
  Number((await rows("select count(*) as n from gestion.payments"))[0]!.n);
const hintOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "ok",
    (e: { code?: string; hint?: string }) => `${e.code}:${e.hint ?? ""}`,
  );

describe("T26 DR26: who enters and cancels a payment", () => {
  it("T26 DR26 only the accountant enters a payment; every other role is refused 42501 and nothing is written", async () => {
    const inv = await invoiced();
    const before = await paymentsCount();
    for (const role of [...ROLES, "individual", "merchant", "driver"].filter(
      (r) => r !== "accountant",
    )) {
      const id = await account(db, role);
      const r = await codeOf(
        asApp(
          db,
          { user: id, role },
          "select gestion.create_payment($1::uuid, 1000::bigint, 'cash', 'R-1', $2::date, $3::timestamptz)",
          [inv.invoice, "2026-12-09", T0],
        ),
      );
      expect(r, role).toBe("42501");
    }
    // a session that says "accountant" while the stored role is another one (RV-19)
    const other = await account(db, "management");
    expect(
      await codeOf(
        asApp(
          db,
          { user: other, role: "accountant" },
          "select gestion.create_payment($1::uuid, 1000::bigint, 'cash', 'R-1', $2::date, $3::timestamptz)",
          [inv.invoice, "2026-12-09", T0],
        ),
      ),
    ).toBe("42501");
    expect(
      await codeOf(
        asApp(
          db,
          null,
          "select gestion.create_payment($1::uuid, 1000::bigint, 'cash', 'R-1', $2::date, $3::timestamptz)",
          [inv.invoice, "2026-12-09", T0],
        ),
      ),
    ).toBe("42501");
    expect(await paymentsCount()).toBe(before);
  });

  it("DR26 RV-21: the app login writes nothing in the payments table; only the accountant and the invoice's own customer read it (INV7)", async () => {
    const inv = await invoiced();
    const p = await pay(inv.invoice, 1000);
    expect(
      await codeOf(
        asApp(
          db,
          acc(),
          "insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at) values ($1, 1, 'cash', 'x', current_date, 'manual', $2, now())",
          [inv.invoice, accountantId],
        ),
      ),
    ).toBe("42501");
    expect(
      await codeOf(
        asApp(db, acc(), "update gestion.payments set cancel_reason = 'x' where id = $1", [p.id]),
      ),
    ).toBe("42501");
    expect(
      await codeOf(asApp(db, acc(), "delete from gestion.payments where id = $1", [p.id])),
    ).toBe("42501");
    expect(
      (await asApp(db, acc(), "select id from gestion.payments where id = $1", [p.id])).length,
    ).toBe(1);
    // INV7 (0070): the receipt shows the customer the payments of their own invoice; other staff still read none (DR26).
    const seen = async (user: string, role: string) =>
      (await asApp(db, { user, role }, "select id from gestion.payments where id = $1", [p.id]))
        .length;
    for (const role of [
      "management",
      "operations",
      "admin",
      "customer_service",
      "agent",
      "logistics",
      "cashier",
      "driver",
      "individual",
    ])
      expect(await seen(await account(db, role), role), role).toBe(0);
    expect(await seen(priv.owner, "individual")).toBe(1);
  });

  it("T26 R608 a cancel keeps the payment with who, when and why, writes an audit event, and the invoice is due again", async () => {
    const inv = await invoiced();
    const p = await pay(inv.invoice, 5000, "CHQ-77", "2026-12-09", T0, "check");
    expect(p).toMatchObject({
      invoice_id: inv.invoice,
      amount_millimes: 5000,
      method: "check",
      reference: "CHQ-77",
      paid_on: "2026-12-09",
      source: "manual",
      cash_session_id: null,
      status: "valid",
      canceled_at: null,
      canceled_by: null,
      cancel_reason: null,
      invoice_due_millimes: inv.total - 5000,
      invoice_status: "partial",
      entered_at: "2026-12-10T09:00:00.000Z",
    });
    expect(p.entered_by).toEqual({
      id: accountantId,
      name: expect.stringContaining("Test accountant"),
    });
    expect(p.invoice_number).toMatch(/^FAC-\d{4}-\d{7}$/);
    const c = await cancel(p.id, "  bounced cheque ", "2026-12-11T10:00:00Z");
    expect(c).toMatchObject({
      id: p.id,
      status: "canceled",
      canceled_at: "2026-12-11T10:00:00.000Z",
      canceled_by: { id: accountantId },
      cancel_reason: "bounced cheque",
      invoice_due_millimes: inv.total,
      invoice_status: "unpaid",
    });
    const stored = (await rows("select * from gestion.payments where id = $1", [p.id]))[0]!;
    expect(stored).toMatchObject({
      amount_millimes: "5000",
      cancel_reason: "bounced cheque",
      canceled_by: accountantId,
    });
    const audits = await rows(
      "select actor_id, actor_role, action, entity, entity_id, details from gestion.audit_events where entity = 'payment' and entity_id = $1 order by at, id",
      [p.id],
    );
    expect(audits.map((a) => a.action).sort()).toEqual(["paymentCanceled", "paymentEntered"]);
    expect(audits.find((a) => a.action === "paymentCanceled")).toMatchObject({
      actor_id: accountantId,
      actor_role: "accountant",
      details: { invoice_id: inv.invoice, reason: "bounced cheque" },
    });
    expect(await invoiceOf(inv.invoice)).toMatchObject({
      status: "unpaid",
      due_millimes: String(inv.total),
    });
  });

  it("R608 a second cancel is 40001 alreadyCanceled, an unknown payment answers null, a blank reason is refused; nothing changes", async () => {
    const inv = await invoiced();
    const p = await pay(inv.invoice, 2000);
    expect(await hintOf(cancel(p.id, "   "))).toBe("22023:required");
    expect(
      (await rows("select canceled_at from gestion.payments where id = $1", [p.id]))[0]!
        .canceled_at,
    ).toBeNull();
    await cancel(p.id);
    expect(await hintOf(cancel(p.id, "again"))).toBe("40001:alreadyCanceled");
    expect(await cancel(randomUUID())).toBeNull();
    const other = await account(db, "operations");
    expect(await codeOf(cancel(p.id, "x", T0, { user: other, role: "operations" }))).toBe("42501");
    expect(
      (await rows("select cancel_reason from gestion.payments where id = $1", [p.id]))[0]!
        .cancel_reason,
    ).toBe("bounced cheque");
  });
});

describe("R608: the settle of the invoice", () => {
  it("R608 partial then full payment: unpaid -> partial -> paid; exceedsDue, futureDate, invoiceNotFound refused with nothing written", async () => {
    const inv = await invoiced();
    expect(await invoiceOf(inv.invoice)).toMatchObject({ status: "unpaid", due_millimes: "12000" });
    const p1 = await pay(inv.invoice, 5000);
    expect(p1).toMatchObject({ invoice_status: "partial", invoice_due_millimes: 7000 });
    const written = await paymentsCount();
    expect(await hintOf(pay(inv.invoice, 7001))).toBe("22023:exceedsDue");
    expect(await hintOf(pay(inv.invoice, 1000, "R", "2026-12-11", T0))).toBe("22023:futureDate");
    expect(await hintOf(pay(randomUUID(), 1000))).toBe("22023:invoiceNotFound");
    expect(await hintOf(pay(inv.invoice, 0))).toBe("22023:invalid");
    expect(await hintOf(pay(inv.invoice, 1000, "   "))).toBe("22023:required");
    expect(await paymentsCount()).toBe(written);
    expect(await invoiceOf(inv.invoice)).toMatchObject({ status: "partial", due_millimes: "7000" });
    // today in Africa/Tunis: 23:30 UTC on the 10th is already the 11th there
    const late = await pay(inv.invoice, 1000, "R-2", "2026-12-11", "2026-12-10T23:30:00Z");
    expect(late.paid_on).toBe("2026-12-11");
    const p3 = await pay(inv.invoice, 6000, "R-3");
    expect(p3).toMatchObject({ invoice_status: "paid", invoice_due_millimes: 0 });
    // a paid invoice refuses any more (exceedsDue), and a cancel makes it partial again
    expect(await hintOf(pay(inv.invoice, 1))).toBe("22023:exceedsDue");
    expect(await cancel(p3.id)).toMatchObject({
      invoice_status: "partial",
      invoice_due_millimes: 6000,
    });
  });

  it("R608 two payments at once never overpay: the invoice is locked before its due amount is read", async () => {
    const inv = await invoiced({}, 10000, 0);
    const results = await Promise.all([
      hintOf(pay(inv.invoice, 7000, "A")),
      hintOf(pay(inv.invoice, 7000, "B")),
    ]);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r === "22023:exceedsDue")).toHaveLength(1);
    expect(await invoiceOf(inv.invoice)).toMatchObject({ due_millimes: "3000", status: "partial" });
  });

  it("R602 a payment never changes and is never deleted, for the superuser too; the invoice itself keeps its amounts", async () => {
    const inv = await invoiced();
    const p = await pay(inv.invoice, 3000);
    expect(
      await codeOf(q("update gestion.payments set amount_millimes = 1 where id = $1", [p.id])),
    ).toBe("23001");
    expect(
      await codeOf(
        q("update gestion.payments set invoice_id = $2 where id = $1", [
          p.id,
          (await invoiced()).invoice,
        ]),
      ),
    ).toBe("23001");
    expect(await codeOf(q("delete from gestion.payments where id = $1", [p.id]))).toBe("23001");
    // INV5 (0071): the proofs reference the payments, so PostgreSQL itself refuses the TRUNCATE (0A000) before the guard's trigger runs.
    expect(await codeOf(q("truncate gestion.payments"))).toBe("0A000");
    // CASCADE takes the proofs along, so the plain refusal is gone: the append-only guard's trigger refuses the TRUNCATE (23001).
    expect(await codeOf(q("truncate gestion.payments cascade"))).toBe("23001");
    await cancel(p.id);
    // a canceled payment is not canceled again, nor brought back
    expect(
      await codeOf(
        q(
          "update gestion.payments set canceled_at = null, canceled_by = null, cancel_reason = null where id = $1",
          [p.id],
        ),
      ),
    ).toBe("23001");
    expect(
      await codeOf(
        q("update gestion.invoices set total_millimes = 1 where id = $1", [inv.invoice]),
      ),
    ).toBe("23001");
    expect(
      await codeOf(
        q("update gestion.payments set cancel_reason = ' ' where id = $1", [
          (await pay(inv.invoice, 100)).id,
        ]),
      ),
    ).toBe("23514");
  });
});

describe("R605 T25: the amount due reads the invoices", () => {
  const balance = async (account: string) =>
    (
      await asApp(
        db,
        { user: account, role: "individual" },
        "select core.return_balance($1::uuid) as b, core.amount_due($1::uuid) as d",
        [account],
      )
    )[0]!;

  it("R605 an invoice with return fees counts them until the payment reaches them; a payment goes to the freight first", async () => {
    // a dedicated customer, so the balances are exact
    const cust = await individual(db);
    const owner = cust.owner;
    const solo = await seedOrder(db, merchants, cust, { segment: "b2c", parcels: [{}, {}] });
    await q(
      `update core.orders set lines = '[{"kind":"base","millimes":10000},{"kind":"vat","millimes":null},{"kind":"stamp","millimes":null}]'::jsonb, null_lines = array['vat','stamp'], total_millimes = 10000 where id = $1`,
      [solo.id],
    );
    await q("begin");
    await q(
      "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, 1000), ($4, $2, $3, 2000)",
      [solo.parcels[0], solo.id, owner, solo.parcels[1]],
    );
    await q("update core.orders set status = 'returned' where id = $1", [solo.id]);
    await q("commit");
    const inv = (
      await rows(
        "select id, due_millimes, total_millimes from gestion.invoices where source_order_id = $1",
        [solo.id],
      )
    )[0]!;
    expect(inv.total_millimes).toBe("13000");
    expect(await balance(owner)).toMatchObject({ b: "3000", d: "13000" });
    // freight is 10000: a payment of 10000 covers only the freight, the return balance stays
    await asApp(
      db,
      acc(),
      "select gestion.create_payment($1::uuid, 10000::bigint, 'transfer', 'V1', $2::date, $3::timestamptz)",
      [inv.id, "2026-12-09", T0],
    );
    expect(await balance(owner)).toMatchObject({ b: "3000", d: "3000" });
    await asApp(
      db,
      acc(),
      "select gestion.create_payment($1::uuid, 1000::bigint, 'transfer', 'V2', $2::date, $3::timestamptz)",
      [inv.id, "2026-12-09", T0],
    );
    expect(await balance(owner)).toMatchObject({ b: "2000", d: "2000" });
    await asApp(
      db,
      acc(),
      "select gestion.create_payment($1::uuid, 2000::bigint, 'transfer', 'V3', $2::date, $3::timestamptz)",
      [inv.id, "2026-12-09", T0],
    );
    expect(await balance(owner)).toMatchObject({ b: "0", d: "0" });
    // the open return charges stay open rows (no writer settles them here): the invoice replaces them
    expect(
      Number(
        (
          await rows(
            "select count(*) as n from core.return_charges where account_id = $1 and settled_at is null",
            [owner],
          )
        )[0]!.n,
      ),
    ).toBe(2);
  });

  it("R605 a return charge of an order with no invoice still counts, as before", async () => {
    const cust = await individual(db);
    const owner = cust.owner;
    const o = await seedOrder(db, merchants, cust, { segment: "b2c" });
    await q(
      "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, 4000)",
      [o.parcels[0], o.id, owner],
    );
    expect(await balance(owner)).toMatchObject({ b: "4000", d: "4000" });
  });

  it("R605 an unpaid invoice with no return fee is an amount due, not a return balance", async () => {
    const cust = await individual(db);
    const owner = cust.owner;
    const o = await seedOrder(db, merchants, cust, { segment: "b2c", total: 5000 });
    await q("update core.orders set status = 'delivered' where id = $1", [o.id]);
    expect(await balance(owner)).toMatchObject({ b: "0", d: "5000" });
  });
});

describe("#349: the cash a driver collected settles the invoice", () => {
  /** A b2c cash order with a finished pickup mission, the driver's collection recorded; then the order ends (or already ended). */
  async function cashOrder(total: number) {
    const driver = await account(db, "driver");
    const o = await seedOrder(db, merchants, priv, {
      segment: "b2c",
      paymentMode: "cashPickup",
      total,
    });
    const mission = await seedMission(db, o.id, driver, { kind: "pickup" });
    return { driver, ...o, mission };
  }
  const collect = (driver: string, mission: string, at = "2026-12-10T23:30:00Z") =>
    asApp(
      db,
      { user: driver, role: "driver" },
      "select gestion.record_cash_collection($1::uuid, $2::timestamptz, null) as r",
      [mission, at],
    );
  const cashPayments = (order: string) =>
    rows(
      `select p.* from gestion.payments p join gestion.invoices i on i.id = p.invoice_id where i.source_order_id = $1 and p.source = 'cashSession' order by p.entered_at, p.id`,
      [order],
    );

  it("#349 cash collected by the driver settles the invoice (cashSession payment, entered_by null), the invoice issued after the cash", async () => {
    const c = await cashOrder(5000);
    await collect(c.driver, c.mission);
    await q("update core.orders set status = 'delivered' where id = $1", [c.id]);
    const [p] = await cashPayments(c.id);
    expect(p).toMatchObject({
      amount_millimes: "5000",
      method: "cash",
      reference: null,
      source: "cashSession",
      entered_by: null,
      canceled_at: null,
    });
    // 23:30 UTC on 10 Dec is already 11 Dec in Tunis (UTC+1)
    expect(
      (
        await rows(
          "select to_char(paid_on, 'YYYY-MM-DD') as d from gestion.payments where id = $1",
          [p!.id],
        )
      )[0]!.d,
    ).toBe("2026-12-11");
    const inv = (
      await rows("select status, due_millimes from gestion.invoices where source_order_id = $1", [
        c.id,
      ])
    )[0]!;
    expect(inv).toMatchObject({ status: "paid", due_millimes: "0" });
    const listed = await asApp(db, acc(), "select gestion.payment_json($1::uuid) as r", [
      p!.id,
    ]).catch(() => null);
    expect(listed).toBeNull(); // payment_json is not an app function
    const [shown] = (
      await asApp(
        db,
        acc(),
        "select gestion.list_payments(null, null, null, null, null, null, null, null, 50, null) as r",
      )
    )[0]!.r.filter((x: any) => x.id === p!.id);
    expect(shown).toMatchObject({
      source: "cashSession",
      entered_by: null,
      reference: null,
      cash_session_id: expect.any(String),
      collected_by: { id: c.driver, name: expect.any(String) },
    });
    // a manual payment has no collector; the method filter keeps one mode
    const inv2 = await invoiced();
    const manual = await pay(inv2.invoice, 1000);
    expect(manual.collected_by).toBeNull();
    const byMethod = (m: string | null) =>
      asApp(
        db,
        acc(),
        "select gestion.list_payments(null, null, null, $1, null, null, null, null, 50, null) as r",
        [m],
      ).then((r) => (r[0]!.r as any[]).map((x) => x.id));
    expect(await byMethod("cash")).toEqual(expect.arrayContaining([p!.id]));
    expect(await byMethod("cash")).not.toContain(manual.id);
    expect(await byMethod("transfer")).toContain(manual.id);
    expect(await byMethod("transfer")).not.toContain(p!.id);
  });

  it("#349 the cash recorded after the invoice settles it too, and the amount is capped at what is due", async () => {
    const c = await cashOrder(5000);
    await q("update core.orders set status = 'delivered' where id = $1", [c.id]);
    expect(await cashPayments(c.id)).toHaveLength(0);
    // the accountant took 3000 meanwhile: only 2000 is left to settle
    const inv = (
      await rows("select id from gestion.invoices where source_order_id = $1", [c.id])
    )[0]!.id;
    await pay(inv, 3000);
    await collect(c.driver, c.mission);
    const ps = await cashPayments(c.id);
    expect(ps.map((p) => p.amount_millimes)).toEqual(["2000"]);
    expect(await invoiceOf(inv)).toMatchObject({ status: "paid", due_millimes: "0" });
  });

  it("#349 a corrected cash amount (0054) cancels the cash payment (canceled_by null, cashCorrected) and applies the new amount", async () => {
    const c = await cashOrder(5000);
    await collect(c.driver, c.mission);
    await q("update core.orders set status = 'delivered' where id = $1", [c.id]);
    const inv = (
      await rows("select id from gestion.invoices where source_order_id = $1", [c.id])
    )[0]!.id;
    expect(await invoiceOf(inv)).toMatchObject({ status: "paid" });
    await asApp(
      db,
      { user: c.driver, role: "driver" },
      "select gestion.enter_mission_cash($1::uuid, $2::timestamptz, 3000::bigint, 'paidLess', null)",
      [c.mission, "2026-12-10T23:00:00Z"],
    );
    // By amount: entered_at mixes the API time given here and the database time of the invoice.
    const ps = (await cashPayments(c.id)).sort((x, y) => y.amount_millimes - x.amount_millimes);
    expect(ps.map((p) => [p.amount_millimes, p.cancel_reason, p.canceled_by])).toEqual([
      ["5000", "cashCorrected", null],
      ["3000", null, null],
    ]);
    expect(await invoiceOf(inv)).toMatchObject({ status: "partial", due_millimes: "2000" });
  });

  const invoiceRows = (order: string) =>
    rows(
      "select total_millimes, due_millimes, status from gestion.invoices where source_order_id = $1",
      [order],
    );
  const lose = (order: string) =>
    q("update core.orders set status = 'lost' where id = $1", [order]);
  const enter = (driver: string, mission: string, amount: number) =>
    asApp(
      db,
      { user: driver, role: "driver" },
      "select gestion.enter_mission_cash($1::uuid, $2::timestamptz, $3::bigint, 'paidLess', null)",
      [mission, "2026-12-10T23:00:00Z", amount],
    );

  it("#349 R601 R606 cash recorded after the order ended lost makes the invoice and settles it (PROVISIONAL)", async () => {
    const c = await cashOrder(5000);
    await q("begin");
    await q("set local session_replication_role = replica");
    await q(
      "update core.orders set status = 'lost', ended_at = '2026-12-11T08:00:00Z' where id = $1",
      [c.id],
    );
    await q("commit");
    expect(await invoiceRows(c.id)).toEqual([]);
    await collect(c.driver, c.mission);
    // Collected on 10 December at 23:30 UTC by the phone's clock: the invoice is never dated before the order ended.
    const [dated] = await rows(
      "select issued_at from gestion.invoices where source_order_id = $1",
      [c.id],
    );
    expect((dated!.issued_at as Date).toISOString()).toBe("2026-12-11T08:00:00.000Z");
    expect(await invoiceRows(c.id)).toEqual([
      { total_millimes: "5000", due_millimes: "0", status: "paid" },
    ]);
    expect((await cashPayments(c.id)).map((p) => p.amount_millimes)).toEqual(["5000"]);
  });

  it("#349 R601 a lost order with a freight entry of 0 has no invoice; its correction above 0 makes and settles it", async () => {
    const c = await cashOrder(5000);
    await lose(c.id);
    await asApp(
      db,
      { user: c.driver, role: "driver" },
      `select gestion.record_cash_collection($1::uuid, '2026-12-10T09:00:00Z', '[{"kind":"freight","collected_millimes":0,"reason":"other: refused"}]'::jsonb)`,
      [c.mission],
    );
    expect(await invoiceRows(c.id)).toEqual([]);
    await enter(c.driver, c.mission, 3000);
    expect(await invoiceRows(c.id)).toEqual([
      { total_millimes: "5000", due_millimes: "2000", status: "partial" },
    ]);
  });

  it("#349 R608 a lost order's cash corrected downwards leaves the difference due on the invoice (known gap: nothing delivered to collect it on)", async () => {
    const c = await cashOrder(5000);
    await collect(c.driver, c.mission);
    await lose(c.id);
    await enter(c.driver, c.mission, 3000);
    expect(await invoiceRows(c.id)).toEqual([
      { total_millimes: "5000", due_millimes: "2000", status: "partial" },
    ]);
  });
});

describe("R608 GH-358: the checks and the clock of a payment", () => {
  /** A raw row written as the superuser: what the CHECKs themselves refuse. Always rolled back. */
  async function insert(invoice: string, over: Record<string, unknown>): Promise<string> {
    const row: Record<string, unknown> = {
      invoice_id: invoice,
      amount_millimes: 1000,
      method: "transfer",
      reference: "VIR-358",
      paid_on: "2026-12-09",
      source: "manual",
      entered_by: accountantId,
      entered_at: T0,
      ...over,
    };
    const cols = Object.keys(row);
    const marks = cols.map((_, i) => "$" + (i + 1)).join(", ");
    await q("begin");
    try {
      await q(
        `insert into gestion.payments (${cols.join(", ")}) values (${marks})`,
        Object.values(row),
      );
      return "ok";
    } catch (e) {
      const { code, constraint } = e as { code: string; constraint: string };
      return `${code}:${constraint}`;
    } finally {
      await q("rollback");
    }
  }
  const SHAPE = "23514:payments_source_shape";
  const cash = { source: "cashSession", method: "cash", reference: null, entered_by: null };
  const offset = { source: "codPayout", method: "codOffset", reference: null, entered_by: null };

  it("R608 GH-358 payments_source_shape refuses each NULL it needs; the same row with the value passes it", async () => {
    const inv = (await invoiced()).invoice;
    expect(await insert(inv, {})).toBe("ok");
    expect(await insert(inv, { reference: null })).toBe(SHAPE);
    expect(await insert(inv, { entered_by: null })).toBe(SHAPE);
    // The unknown ids pass the CHECK and stop at the foreign key, so it is the NULL that the CHECK refuses.
    expect(await insert(inv, { ...cash, cash_entry_id: null })).toBe(SHAPE);
    expect(await insert(inv, { ...cash, cash_entry_id: randomUUID() })).toBe(
      "23503:payments_cash_entry_id_fkey",
    );
    expect(await insert(inv, { ...offset, cod_payout_id: null })).toBe(SHAPE);
    expect(await insert(inv, { ...offset, cod_payout_id: randomUUID() })).toBe(
      "23503:payments_cod_payout_id_fkey",
    );
  });

  it("R608 GH-358 payments_cancel: a canceled row says who, except the platform's cancel of a cash payment", async () => {
    const inv = (await invoiced()).invoice;
    const CANCEL = "23514:payments_cancel";
    const done = { canceled_at: T0, canceled_by: accountantId, cancel_reason: "test" };
    expect(await insert(inv, done)).toBe("ok");
    expect(await insert(inv, { ...done, canceled_by: null })).toBe(CANCEL);
    expect(await insert(inv, { ...done, canceled_at: null })).toBe(CANCEL);
    expect(await insert(inv, { ...done, cancel_reason: null })).toBe(CANCEL);
    expect(await insert(inv, { ...done, cancel_reason: "  " })).toBe(CANCEL);
    expect(await insert(inv, { canceled_by: accountantId })).toBe(CANCEL);
    expect(await insert(inv, { cancel_reason: "test" })).toBe(CANCEL);
    const offsetDone = { ...offset, cod_payout_id: randomUUID(), ...done, canceled_by: null };
    expect(await insert(inv, offsetDone)).toBe(CANCEL);
    // cashSession: canceled_by NULL passes the CHECK (the row stops at the foreign key).
    const cashDone = { ...cash, cash_entry_id: randomUUID(), ...done, canceled_by: null };
    expect(await insert(inv, cashDone)).toBe("23503:payments_cash_entry_id_fkey");
  });

  it("R608 GH-358 a cancel is never dated before the entry: the CHECK refuses it and cancel_payment writes the entry time", async () => {
    const inv = await invoiced();
    const early = "2026-12-10T08:59:00Z";
    const done = { canceled_at: early, canceled_by: accountantId, cancel_reason: "test" };
    expect(await insert(inv.invoice, done)).toBe("23514:payments_canceled_after_entry");
    const p = await pay(inv.invoice, 1000);
    expect((await cancel(p.id, "bounced cheque", early))!.canceled_at).toBe(
      "2026-12-10T09:00:00.000Z",
    );
  });

  it("R608 GH-358 cancel_payment refuses a NULL time", async () => {
    const p = await pay((await invoiced()).invoice, 1000);
    expect(await codeOf(cancel(p.id, "x", null as unknown as string))).toBe("22004");
  });

  /** A collected and delivered cash order, then the driver corrects the amount at `correctedAt` (0054). */
  async function corrected(collectedAt: string, correctedAt: string) {
    const driver = await account(db, "driver");
    const o = await seedOrder(db, merchants, priv, {
      segment: "b2c",
      paymentMode: "cashPickup",
      total: 5000,
    });
    const mission = await seedMission(db, o.id, driver, { kind: "pickup" });
    const asDriver = { user: driver, role: "driver" };
    // Delivered first: the invoice exists, so the payment is entered at the collection time.
    await q("update core.orders set status = 'delivered' where id = $1", [o.id]);
    await asApp(
      db,
      asDriver,
      "select gestion.record_cash_collection($1::uuid, $2::timestamptz, null)",
      [mission, collectedAt],
    );
    await asApp(
      db,
      asDriver,
      "select gestion.enter_mission_cash($1::uuid, $2::timestamptz, 3000::bigint, 'paidLess', null)",
      [mission, correctedAt],
    );
    const found = await rows(
      `select p.entered_at, p.canceled_at from gestion.payments p join gestion.invoices i on i.id = p.invoice_id
        where i.source_order_id = $1 order by p.amount_millimes desc`,
      [o.id],
    );
    return found.map((r) => [r.entered_at, r.canceled_at]);
  }

  it("R608 RV-08 GH-358 a driver's correction is dated on the API clock", async () => {
    const collected = new Date("2026-12-10T09:00:00Z");
    const at = new Date("2026-12-11T08:00:00Z");
    expect(await corrected(collected.toISOString(), at.toISOString())).toEqual([
      [collected, at],
      [at, null],
    ]);
  });

  it("R608 GH-358 a correction timed before the collection cancels at the entry time, not earlier", async () => {
    const collected = new Date("2026-12-10T09:00:00Z");
    const [old] = await corrected(collected.toISOString(), "2026-12-10T08:00:00Z");
    expect(old).toEqual([collected, collected]);
  });
});

describe("INV2 INV3: issued credit notes in the settle", () => {
  it("INV2 INV3 an issued credit note lowers the amount due and the status; a payment above the rest is exceedsDue", async () => {
    const inv = await invoiced(); // total 12000
    const cs = await account(db, "customer_service");
    const ops = await account(db, "operations");
    const call = (who: Caller, text: string, values: unknown[]) => asApp(db, who, text, values);
    const id = (
      await call(
        { user: cs, role: "customer_service" },
        "select gestion.propose_credit_note($1::uuid, $2::bigint, $3, $4::timestamptz) as r",
        [inv.invoice, 3000, "damaged", T0],
      )
    )[0]!.r as string;
    // proposed and approved credit notes change nothing
    await call(
      { user: ops, role: "operations" },
      "select gestion.approve_credit_note($1::uuid, $2::timestamptz) as r",
      [id, T0],
    );
    expect(await invoiceOf(inv.invoice)).toMatchObject({ status: "unpaid", due_millimes: "12000" });
    await call(acc(), "select gestion.issue_credit_note($1::uuid, $2::timestamptz) as r", [id, T0]);
    expect(await invoiceOf(inv.invoice)).toMatchObject({ status: "partial", due_millimes: "9000" });
    expect(await hintOf(pay(inv.invoice, 9001))).toBe("22023:exceedsDue");
    await pay(inv.invoice, 9000);
    expect(await invoiceOf(inv.invoice)).toMatchObject({ status: "paid", due_millimes: "0" });
  });
});
