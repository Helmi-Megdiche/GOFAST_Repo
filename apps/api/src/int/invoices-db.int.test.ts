/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  account,
  asApp,
  codeOf,
  individual,
  seedFreightCash,
  seedMission,
  seedOrder,
  type OrderSeed,
} from "./cash-seed.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// INV1 (FIN-01, R601 R602 R603), the database side: the invoice is made by the trigger of migration 0063, in the transaction that ends the
// order, and never changes. Scenario IDs: T22 (the invoice of a delivered order), T19 (partial delivery: freight + return fee), R603 (no gap).

let db: TestDb;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let priv: Awaited<ReturnType<typeof individual>>;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];

beforeAll(async () => {
  db = await startTestDb();
  merchants = await seedMerchants(db);
  priv = await individual(db);
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/** A received order of the private customer (b2c) or of the company (b2b), its price made of `lines` (VAT and stamp without an amount). */
async function order(
  o: OrderSeed = {},
  base = 10000,
  weight = 2000,
): Promise<{ id: string; parcels: string[]; tracking: string }> {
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
  return seeded;
}
const end = (id: string, status: string) =>
  q("update core.orders set status = $2 where id = $1", [id, status]);
/** Company A's members, oldest first (each one a second older than the next); none for an empty list. */
async function membersOfA(...accounts: string[]): Promise<void> {
  await q("delete from core.company_members where company_id = $1", [merchants.companyA]);
  for (const [i, account] of accounts.entries())
    await q(
      `insert into core.company_members (company_id, account_id, role, created_at)
       values ($1, $2, 'admin', now() - make_interval(secs => $3))`,
      [merchants.companyA, account, accounts.length - i],
    );
}
const invoicesOf = (id: string) =>
  rows("select * from gestion.invoices where source_order_id = $1", [id]);
const linesOf = (invoice: string) =>
  rows(
    "select * from gestion.invoice_lines where invoice_id = $1 order by parcel_index nulls first, kind",
    [invoice],
  );
const tunisYear = async () =>
  String(
    (await rows("select extract(year from now() at time zone 'Africa/Tunis')::int as y"))[0]!.y,
  );

/** Ends an order WITHOUT the trigger (replica role), then issues at `at`: a time the database clock cannot give. */
async function issueAt(id: string, status: string, at: string): Promise<string | null> {
  await q("begin");
  try {
    await q("set local session_replication_role = replica");
    await end(id, status);
    await q("commit");
  } catch (e) {
    await q("rollback");
    throw e;
  }
  return (await rows("select gestion.issue_invoice($1, $2::timestamptz) as id", [id, at]))[0]!.id;
}

describe("T22 R601 R603: the invoice of a delivered order", () => {
  it("T22: a delivered order gets its invoice in the same commit, right amount, number FAC-<year>-0000001 then 0000002", async () => {
    const year = await tunisYear();
    const a = await order();
    expect(await invoicesOf(a.id)).toEqual([]);
    await end(a.id, "delivered");
    const [first] = await invoicesOf(a.id);
    expect(first).toMatchObject({
      number: `FAC-${year}-0000001`,
      customer_id: priv.owner,
      company_id: null,
      net_millimes: "12000",
      vat_millimes: null,
      stamp_millimes: null,
      total_millimes: "12000",
      due_millimes: "12000",
      status: "unpaid",
      buyer_name: expect.stringContaining("Test individual"),
      buyer_address: null,
      buyer_tax_number: null,
    });
    expect(await linesOf(first!.id)).toEqual([
      expect.objectContaining({
        kind: "freight",
        order_id: a.id,
        tracking_number: a.tracking,
        parcel_index: null,
        service: "standard",
        net_millimes: "12000",
        vat_rate: null,
      }),
    ]);
    const b = await order({}, 5000, 0);
    await end(b.id, "delivered");
    expect((await invoicesOf(b.id))[0]!.number).toBe(`FAC-${year}-0000002`);
  });

  it("T22: a merchant's order is billed to the company: legal name, tax number and billing address as written at issue", async () => {
    await q(
      "update core.companies set tax_number = 'TN-FAKE-001', billing_address_id = $2 where id = $1",
      [merchants.companyA, merchants.addressA],
    );
    // The creator (userA) is a member but not the oldest one (review of #348, round 2): the creator is billed.
    await membersOfA(merchants.userB, merchants.userA);
    const o = await seedOrder(db, merchants, priv, { segment: "b2b", total: 7000 });
    await end(o.id, "delivered");
    const [inv] = await invoicesOf(o.id);
    expect(inv).toMatchObject({
      company_id: merchants.companyA,
      customer_id: merchants.userA,
      net_millimes: "7000",
      total_millimes: "7000",
      buyer_name: "Boutique Test A",
      buyer_address: "Rue Test A",
      buyer_tax_number: "TN-FAKE-001",
    });
    // R602, T37: the buyer is a snapshot; a renamed company and a closed account change nothing.
    await q("update core.companies set legal_name = 'Autre Nom', tax_number = null where id = $1", [
      merchants.companyA,
    ]);
    expect((await invoicesOf(o.id))[0]).toMatchObject({
      buyer_name: "Boutique Test A",
      buyer_tax_number: "TN-FAKE-001",
    });
    await q("update core.companies set legal_name = 'Boutique Test A' where id = $1", [
      merchants.companyA,
    ]);
  });

  it("WA2 R602 FIN-01: once the company gives its identity the next invoice carries it; the one already issued never changes", async () => {
    await membersOfA(merchants.userA);
    await q(
      "update core.companies set tax_number = null, billing_address_id = null where id = $1",
      [merchants.companyA],
    );
    const identity = (tax: string, address: string) =>
      asApp(
        db,
        { user: merchants.userA, company: merchants.companyA, role: "merchant" },
        "select core.set_company_identity($1, true, $2, true, $3, now())",
        [merchants.companyA, tax, address],
      );
    const issued = async () => {
      const o = await seedOrder(db, merchants, priv, { segment: "b2b", total: 7000 });
      await end(o.id, "delivered");
      return o.id;
    };
    const buyer = async (id: string) => {
      const [i] = await invoicesOf(id);
      return [i!.buyer_name, i!.buyer_tax_number, i!.buyer_address];
    };
    const before = await issued();
    await identity("1234567A/M/000", "12 rue des Tests, Tunis");
    const next = await issued();
    await identity("7654321B", "3 avenue Fictive, Sfax");
    const last = await issued();
    expect(await buyer(before)).toEqual(["Boutique Test A", null, null]);
    expect(await buyer(next)).toEqual([
      "Boutique Test A",
      "1234567A/M/000",
      "12 rue des Tests, Tunis",
    ]);
    expect(await buyer(last)).toEqual(["Boutique Test A", "7654321B", "3 avenue Fictive, Sfax"]);
  });

  it("R601 (PROVISIONAL): a company order whose creator is erased is billed to the company's oldest member; with no member it ends with no invoice and no error", async () => {
    const orphan = async () => {
      const o = await seedOrder(db, merchants, priv, { segment: "b2b", total: 4000 });
      await q("alter table core.orders disable trigger orders_freeze");
      await q("update core.orders set created_by = null where id = $1", [o.id]);
      await q("alter table core.orders enable trigger orders_freeze");
      return o;
    };
    await membersOfA();
    const none = await orphan();
    await end(none.id, "delivered");
    expect(await invoicesOf(none.id)).toEqual([]);
    expect((await rows("select status from core.orders where id = $1", [none.id]))[0]!.status).toBe(
      "delivered",
    );
    await membersOfA(merchants.userA);
    const billed = await orphan();
    await end(billed.id, "delivered");
    expect((await invoicesOf(billed.id))[0]).toMatchObject({
      customer_id: merchants.userA,
      company_id: merchants.companyA,
    });
  });

  it("R601 BO-04 (review of #348): a company order created by someone who is not a member (a phone order by staff) is billed to the company's member, never to its creator", async () => {
    await membersOfA(merchants.userA);
    const o = await seedOrder(db, merchants, priv, { segment: "b2b", total: 4000 });
    // userB is no member of company A: it stands for the agent who took the order by phone (created_by = the agent, 0041).
    await q("alter table core.orders disable trigger orders_freeze");
    await q("update core.orders set created_by = $2 where id = $1", [o.id, merchants.userB]);
    await q("alter table core.orders enable trigger orders_freeze");
    await end(o.id, "delivered");
    const [inv] = await invoicesOf(o.id);
    expect(inv).toMatchObject({ customer_id: merchants.userA, company_id: merchants.companyA });
    expect(inv!.customer_id).not.toBe(merchants.userB);
  });

  it("T22: the VAT and the stamp are copied from the order when it has them, and counted in the total", async () => {
    const o = await order();
    await q(
      `update core.orders set lines = $2::jsonb, null_lines = '{}', total_millimes = 12000 + 2280 + 1000 where id = $1`,
      [
        o.id,
        JSON.stringify([
          { kind: "base", millimes: 10000 },
          { kind: "weight", millimes: 2000 },
          { kind: "vat", millimes: 2280 },
          { kind: "stamp", millimes: 1000 },
        ]),
      ],
    );
    await end(o.id, "delivered");
    expect((await invoicesOf(o.id))[0]).toMatchObject({
      net_millimes: "12000",
      vat_millimes: "2280",
      stamp_millimes: "1000",
      total_millimes: "15280",
      due_millimes: "15280",
    });
  });

  it("T22 R603: a rolled-back finish leaves no gap", async () => {
    const year = await tunisYear();
    const last = async () =>
      Number(
        (
          await rows("select last_number from gestion.invoice_counters where year = $1", [
            Number(year),
          ])
        )[0]!.last_number,
      );
    const before = await last();
    const lost = await order();
    await q("begin");
    await end(lost.id, "delivered");
    // The trigger is deferred to COMMIT: force it now, so the number is taken inside the transaction that is then rolled back.
    await q("set constraints all immediate");
    expect(await invoicesOf(lost.id)).toHaveLength(1);
    expect(await last()).toBe(before + 1);
    await q("rollback");
    expect(await invoicesOf(lost.id)).toEqual([]);
    expect(await last()).toBe(before);
    const next = await order();
    await end(next.id, "delivered");
    expect((await invoicesOf(next.id))[0]!.number).toBe(
      `FAC-${year}-${String(before + 1).padStart(7, "0")}`,
    );
  });

  it("T22 R603: concurrent finishes get distinct, consecutive numbers", async () => {
    const orders: Awaited<ReturnType<typeof order>>[] = [];
    for (let i = 0; i < 6; i++) orders.push(await order());
    const clients = await Promise.all(
      orders.map(async () => {
        const c = new pg.Client({ connectionString: db.url("postgres") });
        await c.connect();
        await c.query("begin");
        return c;
      }),
    );
    // all six have updated their order and wait; the six commits then race for the counter row
    await Promise.all(
      clients.map((c, i) =>
        c.query("update core.orders set status = 'delivered' where id = $1", [orders[i]!.id]),
      ),
    );
    await Promise.all(clients.map((c) => c.query("commit")));
    await Promise.all(clients.map((c) => c.end()));
    const numbers = (
      await rows(
        "select number from gestion.invoices where source_order_id = any($1::uuid[]) order by number",
        [orders.map((o) => o.id)],
      )
    ).map((r) => Number((r.number as string).slice(-7)));
    expect(numbers).toHaveLength(6);
    expect(new Set(numbers).size).toBe(6);
    expect(numbers[5]! - numbers[0]!).toBe(5);
  });

  it("R603: the year is the year of issued_at in Africa/Tunis (31 Dec 23:30 UTC is already the next year)", async () => {
    const a = await order();
    const b = await order();
    const c = await order();
    const d = await order();
    const inYear = await issueAt(a.id, "delivered", "2030-12-31T22:30:00Z"); // 23:30 in Tunis (UTC+1)
    const nextYear = await issueAt(b.id, "delivered", "2030-12-31T23:30:00Z"); // 00:30 on 1 Jan in Tunis
    const second = await issueAt(c.id, "delivered", "2031-06-01T10:00:00Z");
    const other = await issueAt(d.id, "delivered", "2030-06-01T10:00:00Z");
    const number = async (id: string | null) =>
      (await rows("select number from gestion.invoices where id = $1", [id]))[0]!.number;
    expect(await number(inYear)).toBe("FAC-2030-0000001");
    expect(await number(nextYear)).toBe("FAC-2031-0000001");
    expect(await number(second)).toBe("FAC-2031-0000002");
    expect(await number(other)).toBe("FAC-2030-0000002");
  });

  it("T22: a second call, or the same status again, makes no second invoice and takes no number", async () => {
    const o = await order();
    await end(o.id, "delivered");
    const [inv] = await invoicesOf(o.id);
    const counter = (await rows("select sum(last_number) as n from gestion.invoice_counters"))[0]!
      .n;
    await end(o.id, "delivered");
    expect((await rows("select gestion.issue_invoice($1, now()) as id", [o.id]))[0]!.id).toBe(
      inv!.id,
    );
    expect(await invoicesOf(o.id)).toHaveLength(1);
    expect((await rows("select sum(last_number) as n from gestion.invoice_counters"))[0]!.n).toBe(
      counter,
    );
  });
});

describe("T19 R601: a partly delivered or returned order", () => {
  it("T19: 3 parcels, 2 handed over and 1 returned: partially_delivered gives the freight of the whole order plus the return fee line", async () => {
    const o = await order({ parcels: [{}, {}, {}] });
    await q("begin");
    // R605: the charge of the returned parcel is written in the same transaction as the end of the order, in either order.
    await end(o.id, "partially_delivered");
    await q(
      `insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, 3000)`,
      [o.parcels[2], o.id, priv.owner],
    );
    await q("commit");
    const [inv] = await invoicesOf(o.id);
    expect(inv).toMatchObject({
      net_millimes: "15000",
      total_millimes: "15000",
      due_millimes: "15000",
    });
    expect(await linesOf(inv!.id)).toEqual([
      expect.objectContaining({ kind: "freight", parcel_index: null, net_millimes: "12000" }),
      expect.objectContaining({
        kind: "returnFee",
        parcel_index: 3,
        parcel_id: o.parcels[2],
        net_millimes: "3000",
        tracking_number: o.tracking,
      }),
    ]);
  });

  it("T19: a returned order is billed too, one return fee line per returned parcel", async () => {
    const o = await order({ parcels: [{}, {}] });
    await q("begin");
    for (const [i, p] of o.parcels.entries())
      await q(
        `insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, $4)`,
        [p, o.id, priv.owner, 1000 * (i + 1)],
      );
    await end(o.id, "returned");
    await q("commit");
    const [inv] = await invoicesOf(o.id);
    expect(inv).toMatchObject({ net_millimes: "15000", total_millimes: "15000" });
    expect((await linesOf(inv!.id)).map((l) => [l.kind, l.parcel_index, l.net_millimes])).toEqual([
      ["freight", null, "12000"],
      ["returnFee", 1, "1000"],
      ["returnFee", 2, "2000"],
    ]);
  });

  it("T19: the lines add up to the invoice net, and a delivered order with no return charge has no return line", async () => {
    const o = await order({ parcels: [{}, {}] });
    await end(o.id, "delivered");
    const [inv] = await invoicesOf(o.id);
    const lines = await linesOf(inv!.id);
    expect(lines).toHaveLength(1);
    expect(lines.reduce((s, l) => s + Number(l.net_millimes), 0)).toBe(Number(inv!.net_millimes));
  });
});

describe("R601: cancelation, lost, account", () => {
  const cancel = (id: string, fee: string, amount: number | null) =>
    asApp(
      db,
      { user: priv.owner, role: "individual" },
      "select core.cancel_order($1::uuid, 'received', $2, $3::bigint, now())",
      [id, fee, amount],
    );

  it("T22: a canceled order with a fee is billed the fee: one cancelFee line", async () => {
    const o = await order();
    await cancel(o.id, "applies", 5000);
    const [inv] = await invoicesOf(o.id);
    expect(inv).toMatchObject({
      net_millimes: "5000",
      total_millimes: "5000",
      vat_millimes: null,
      stamp_millimes: null,
    });
    expect(await linesOf(inv!.id)).toEqual([
      expect.objectContaining({
        kind: "cancelFee",
        parcel_index: null,
        net_millimes: "5000",
        tracking_number: o.tracking,
      }),
    ]);
  });

  it("R601: a cancelation with no fee, or a fee the back-office decides later, has no invoice", async () => {
    const none = await order();
    await cancel(none.id, "none", null);
    const later = await order();
    await cancel(later.id, "backOfficeDecides", null);
    expect(await invoicesOf(none.id)).toEqual([]);
    expect(await invoicesOf(later.id)).toEqual([]);
  });

  it("R601: an order paid on account has no per-order invoice (FIN-02 bills it monthly)", async () => {
    const o = await order({ paymentMode: "account" });
    await end(o.id, "delivered");
    expect(await invoicesOf(o.id)).toEqual([]);
  });

  const counter = async () =>
    Number(
      (
        await rows(
          "select coalesce(sum(last_number), 0) as n from gestion.invoice_counters where kind = 'invoice'",
        )
      )[0]!.n,
    );

  it("R601 R603 a lost order with nothing collected has no invoice (PROVISIONAL): no entry, or 0 collected, and no number is taken", async () => {
    const before = await counter();
    const none = await order();
    await end(none.id, "lost");
    const zero = await order();
    await seedFreightCash(db, zero.id, 0, { expected: 12000 });
    await end(zero.id, "lost");
    expect([await invoicesOf(none.id), await invoicesOf(zero.id)]).toEqual([[], []]);
    expect(await counter()).toBe(before);
  });

  it("R601 R606 R708 a lost order whose freight was collected is billed the freight only: no retry, travel or return fee (PROVISIONAL)", async () => {
    const o = await order({ parcels: [{}, {}] });
    await q("update core.orders set retry_fee_millimes = 2000 where id = $1", [o.id]);
    // the second parcel had a second attempt: a delivered order would pay one retry fee
    await q("update core.parcels set attempts = 2, status = 'at_depot' where id = $1", [
      o.parcels[1],
    ]);
    await q(
      "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, 5000)",
      [o.parcels[0], o.id, priv.owner],
    );
    const driver = await account(db, "driver");
    const failed = await seedMission(db, o.id, driver, { endReason: "pickupFailed" });
    await q(
      `insert into core.pickup_fees (mission_id, order_id, decision, amount_millimes, decided_by, decided_at)
       values ($1, $2, 'charged', 3000, $3, now())`,
      [failed, o.id, driver],
    );
    await seedFreightCash(db, o.id, 12000);
    await end(o.id, "lost");
    const [inv] = await invoicesOf(o.id);
    expect(inv).toMatchObject({
      net_millimes: "12000",
      total_millimes: "12000",
      due_millimes: "0",
      status: "paid",
    });
    expect((await linesOf(inv!.id)).map((l) => [l.kind, l.net_millimes])).toEqual([
      ["freight", "12000"],
    ]);
  });

  it("R601 R708 a merchant's cash order with its COD collected but no freight has no invoice when lost", async () => {
    await membersOfA(merchants.userA);
    const o = await order({
      segment: "b2b",
      paymentMode: "cashDelivery",
      parcels: [{ cod: 30000 }],
    });
    const { driver, mission } = await seedFreightCash(db, o.id, 0, { expected: 12000 });
    await q(
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, parcel_id, segment, kind, expected_millimes,
                                         collected_millimes, collected_at)
       select session_id, $2, mission_id, order_id, $3, segment, 'cod', 30000, 30000, collected_at
         from gestion.cash_entries where mission_id = $1`,
      [mission, driver, o.parcels[0]],
    );
    const before = await counter();
    await end(o.id, "lost");
    expect(await invoicesOf(o.id)).toEqual([]);
    expect(await counter()).toBe(before);
  });

  it("R601 R603 a lost order: a rolled-back end takes no number, and a repeated status change makes no second invoice", async () => {
    const o = await order();
    await seedFreightCash(db, o.id, 12000);
    const before = await counter();
    await q("begin");
    await end(o.id, "lost");
    await q("set constraints all immediate");
    expect(await invoicesOf(o.id)).toHaveLength(1);
    await q("rollback");
    expect([await invoicesOf(o.id), await counter()]).toEqual([[], before]);
    await end(o.id, "lost");
    await end(o.id, "lost");
    await end(o.id, "returned");
    await end(o.id, "lost");
    await q("select gestion.issue_invoice($1, now())", [o.id]);
    expect(await invoicesOf(o.id)).toHaveLength(1);
    expect(await counter()).toBe(before + 1);
  });

  it("R601: an order that is not ended has no invoice, and an ended one never gets a second when its state changes within the end states", async () => {
    const o = await order();
    await end(o.id, "confirmed");
    expect(await invoicesOf(o.id)).toEqual([]);
    await end(o.id, "delivered");
    await end(o.id, "partially_delivered");
    await end(o.id, "returned");
    expect(await invoicesOf(o.id)).toHaveLength(1);
  });
});

describe("R602: an issued invoice never changes", () => {
  let invoice: string;
  let line: string;
  beforeAll(async () => {
    const o = await order();
    await end(o.id, "delivered");
    invoice = (await invoicesOf(o.id))[0]!.id;
    line = (await linesOf(invoice))[0]!.id;
  });

  it("R602: the app login cannot UPDATE or DELETE an invoice or a line, nor write one", async () => {
    const who = { user: priv.owner, role: "individual" };
    expect(
      await codeOf(
        asApp(db, who, "update gestion.invoices set net_millimes = 1 where id = $1", [invoice]),
      ),
    ).toBe("42501");
    expect(
      await codeOf(
        asApp(db, who, "update gestion.invoices set status = 'paid' where id = $1", [invoice]),
      ),
    ).toBe("42501");
    expect(
      await codeOf(asApp(db, who, "delete from gestion.invoices where id = $1", [invoice])),
    ).toBe("42501");
    expect(
      await codeOf(asApp(db, who, "delete from gestion.invoice_lines where id = $1", [line])),
    ).toBe("42501");
    expect(
      await codeOf(
        asApp(db, who, "update gestion.invoice_lines set net_millimes = 1 where id = $1", [line]),
      ),
    ).toBe("42501");
    expect(await codeOf(asApp(db, who, "select * from gestion.invoice_counters"))).toBe("42501");
    expect(
      await codeOf(asApp(db, who, "select gestion.issue_invoice($1::uuid, now())", [randomUUID()])),
    ).toBe("42501");
  });

  it("R602: the guard trigger refuses a change of number, amount, buyer, date or customer, and any DELETE, even for the owner of the table", async () => {
    for (const set of [
      "number = 'FAC-2026-9999999'",
      "net_millimes = 1, total_millimes = 1, due_millimes = 1",
      "buyer_name = 'Autre'",
      "buyer_address = 'Ailleurs'",
      "buyer_tax_number = 'X'",
      "issued_at = issued_at + interval '1 day'",
      `customer_id = '${merchants.userA}'`,
      `company_id = '${merchants.companyA}'`,
    ])
      expect(
        await codeOf(q(`update gestion.invoices set ${set} where id = $1`, [invoice])),
        set,
      ).toBe("23001");
    expect(await codeOf(q("delete from gestion.invoices where id = $1", [invoice]))).toBe("23001");
    expect(
      await codeOf(q("update gestion.invoice_lines set net_millimes = 1 where id = $1", [line])),
    ).toBe("23001");
    expect(await codeOf(q("delete from gestion.invoice_lines where id = $1", [line]))).toBe(
      "23001",
    );
    expect(await codeOf(q("truncate gestion.invoices cascade"))).toBe("23001");
    // What INV3 will change, and only that: the settlement.
    await q("update gestion.invoices set status = 'partial', due_millimes = 2000 where id = $1", [
      invoice,
    ]);
    expect(
      await codeOf(
        q("update gestion.invoices set due_millimes = 20000000 where id = $1", [invoice]),
      ),
    ).toBe("23514");
  });

  it("R603: the database refuses a malformed number, a duplicate number, a total that is not net + VAT + stamp, and a second invoice for an order", async () => {
    const o = await order();
    const insert = (over: Record<string, unknown>) => {
      const v = {
        number: "FAC-2040-0000001",
        source: o.id,
        net: 100,
        vat: null,
        stamp: null,
        total: 100,
        due: 100,
        ...over,
      };
      return q(
        // MER2 (0072): an invoice with no order is a monthly one and names its month and due date; one with an order has neither.
        `insert into gestion.invoices (number, customer_id, source_order_id, issued_at, net_millimes, vat_millimes, stamp_millimes, total_millimes, due_millimes, buyer_name, period, due_on)
         values ($1, $2, $3, now(), $4, $5, $6, $7, $8, 'X', case when $3::uuid is null then '2040-01' end, case when $3::uuid is null then date '2040-02-01' end)`,
        [v.number, priv.owner, v.source, v.net, v.vat, v.stamp, v.total, v.due],
      );
    };
    expect(await codeOf(insert({ number: "FAC-26-1" }))).toBe("23514");
    expect(await codeOf(insert({ total: 101, due: 101 }))).toBe("23514");
    expect(await codeOf(insert({ vat: 10, total: 100, due: 100 }))).toBe("23514");
    expect(await codeOf(insert({ vat: 10, stamp: 5, total: 115, due: 115 }))).toBe("ok");
    expect(await codeOf(insert({ number: "FAC-2040-0000002" }))).toBe("23505"); // the order has its invoice
    expect(await codeOf(insert({ source: null }))).toBe("23505"); // the number is taken
  });
});
