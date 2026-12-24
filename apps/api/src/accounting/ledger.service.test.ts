import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import {
  decodeCursor,
  encodeCursor,
  LedgerService,
  type JournalRow,
  type LedgerPort,
  type LedgerRow,
} from "./ledger.service.ts";

const actor = { userId: "u", role: "accountant" } as unknown as Actor;
const id = "11111111-2222-3333-4444-555555555555";
const source = {
  kind: "invoice",
  reference: "FAC-2026-0000001",
  document_number: "FAC-2026-0000001",
  party: "Client Fictif",
  invoice_id: id,
} as const;
const row = (n: number): JournalRow => ({
  entry_id: `invoice:${id.slice(0, -1)}${n}`,
  day: "2026-12-01",
  seq: `17000000000000${n}0`,
  journal: "sales",
  source,
  lines: [
    { account: "customers", debit_millimes: 5000, credit_millimes: 0 },
    { account: "driverCash", debit_millimes: 0, credit_millimes: 5000 },
  ],
});
const ledgerRow = (n: number, balance: number): LedgerRow => {
  const { entry_id, day, seq, journal, source } = row(n);
  return { entry_id, day, seq, journal, source, debit_millimes: 100, credit_millimes: 0, balance };
};

function service(rows: { journal?: JournalRow[]; ledger?: LedgerRow[]; opening?: number } = {}) {
  const asked: unknown[] = [];
  const port: LedgerPort = {
    journal: async (_a, q) => {
      asked.push(q);
      return {
        totals: { debit_millimes: 9, credit_millimes: 9 },
        items: rows.journal ?? [],
      };
    },
    ledger: async (_a, q) => {
      asked.push(q);
      return {
        opening: rows.opening ?? 0,
        totals: { debit_millimes: 300, credit_millimes: 1000 },
        items: rows.ledger ?? [],
      };
    },
  };
  return { s: new LedgerService({ port }), asked };
}
const period = { from: "2026-12-01", to: "2026-12-31", limit: 2 };
const fieldOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (e: { fields: { name: string; reason: string }[] }) => e.fields[0],
  );

describe("GES-05 the journals and the ledger, without a database", () => {
  it("GES-05 the journal: entry ids, account numbers or null, and no cursor on the last page", async () => {
    const { s, asked } = service({ journal: [row(1)] });
    const out = await s.journal(actor, period);
    expect(out).toEqual({
      totals: { debit_millimes: 9, credit_millimes: 9 },
      next_cursor: null,
      items: [
        {
          id: row(1).entry_id,
          day: "2026-12-01",
          journal: "sales",
          source,
          lines: [
            { account: "customers", account_code: "411", debit_millimes: 5000, credit_millimes: 0 },
            { account: "driverCash", account_code: null, debit_millimes: 0, credit_millimes: 5000 },
          ],
        },
      ],
    });
    expect(asked).toEqual([
      { from: "2026-12-01", to: "2026-12-31", journal: null, after: null, limit: 2 },
    ]);
  });

  it("GES-05 the extra row is not sent and the cursor names the last one sent", async () => {
    const { s, asked } = service({ journal: [row(3), row(2), row(1)] });
    const out = await s.journal(actor, period);
    expect(out.items.map((i) => i.id)).toEqual([row(3).entry_id, row(2).entry_id]);
    const after = { day: "2026-12-01", seq: row(2).seq, entry: row(2).entry_id };
    expect(out.next_cursor).toBe(encodeCursor(after));
    await s.journal(actor, { ...period, journal: "cash", cursor: out.next_cursor! });
    expect(asked[1]).toMatchObject({ journal: "cash", after });
  });

  it("GES-05 the ledger: signed balances become amount and side, closing is opening plus debits less credits", async () => {
    const { s } = service({
      opening: 200,
      ledger: [ledgerRow(1, 300), ledgerRow(2, 0), ledgerRow(3, -100)],
    });
    const out = await s.ledger(actor, { ...period, account: "vat" });
    expect(out).toMatchObject({
      account: "vat",
      account_code: "4366",
      opening: { amount_millimes: 200, side: "debit" },
      totals: { debit_millimes: 300, credit_millimes: 1000 },
      closing: { amount_millimes: 500, side: "credit" },
    });
    expect(out.items.map((i) => i.balance)).toEqual([
      { amount_millimes: 300, side: "debit" },
      { amount_millimes: 0, side: null },
    ]);
    expect(out.items[0]).toMatchObject({ entry_id: row(1).entry_id, debit_millimes: 100 });
    expect(out.items[0]).not.toHaveProperty("seq");
    expect(decodeCursor(out.next_cursor!)).toMatchObject({ entry: row(2).entry_id });
  });

  it("GES-05 a bad period is refused before any read", async () => {
    const { s, asked } = service();
    for (const [from, to, name, reason] of [
      ["2026-02-30", "2026-03-31", "from", "invalid"],
      ["2026-02-01", "2026-01-31", "to", "invalid"],
      ["2025-01-01", "2026-01-02", "to", "tooLong"],
    ] as const) {
      const q = { from, to, limit: 20 };
      expect(await fieldOf(s.journal(actor, q))).toEqual({ name, reason });
      expect(await fieldOf(s.ledger(actor, { ...q, account: "bank" }))).toEqual({ name, reason });
    }
    expect(asked).toEqual([]);
  });

  it("GES-05 a cursor that this API did not give is `invalid` on `cursor`", async () => {
    const good = { day: "2026-12-01", seq: "1700000000000000", entry: `codPayout:${id}` };
    expect(decodeCursor(encodeCursor(good))).toEqual(good);
    const raw = (s: string) => Buffer.from(s, "utf8").toString("base64url");
    const bad = [
      "x",
      raw("2026-12-01|1|nope"),
      raw(`2026-02-30|1|invoice:${id}`),
      raw(`2026-12-01|1.5|invoice:${id}`),
      raw(`2026-12-01|99999999999999999999|invoice:${id}`),
      raw(`2026-12-01|1|other:${id}`),
      raw(`2026-12-01|1|invoice:${"-".repeat(36)}`),
    ];
    const { s, asked } = service();
    for (const cursor of bad) {
      expect([cursor, await fieldOf(s.journal(actor, { ...period, cursor }))]).toEqual([
        cursor,
        { name: "cursor", reason: "invalid" },
      ]);
    }
    expect(await fieldOf(s.ledger(actor, { ...period, account: "bank", cursor: "x" }))).toEqual({
      name: "cursor",
      reason: "invalid",
    });
    expect(asked).toEqual([]);
  });
});
