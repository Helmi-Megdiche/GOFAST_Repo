import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import { accountingCsv, COLUMNS, csvCell } from "./accounting-csv.ts";
import { AccountingService, type ExportQuery } from "./accounting.service.ts";

const actor = { userId: "u", role: "accountant" } as unknown as Actor;
const service = (records: Record<string, string | number | null>[] = []) => {
  const asked: ExportQuery[] = [];
  return {
    asked,
    s: new AccountingService({
      port: { records: async (_a, q) => (asked.push(q), records) },
    }),
  };
};
const fieldOf = async (work: Promise<unknown>) =>
  work.then(
    () => null,
    (e: { fields: { name: string; reason: string }[] }) => e.fields[0],
  );

describe("FIN-09 the accountant export, without a database", () => {
  it("FIN-09 the file: BOM, header row, CRLF, empty cell for null, integer millimes", () => {
    const csv = accountingCsv("refunds", [
      {
        refunded_on: "2026-12-01",
        credit_note_number: "AV-2026-0000001",
        invoice_number: "FAC-2026-0000001",
        buyer_name: "Test, Fictif",
        method: "transfer",
        reference: null,
        amount_millimes: 48500,
      },
    ]);
    expect(csv).toBe(
      "\uFEFF" +
        COLUMNS.refunds.join(",") +
        '\r\n2026-12-01,AV-2026-0000001,FAC-2026-0000001,"Test, Fictif",transfer,,48500\r\n',
    );
  });

  it("FIN-09 money is never a float: a non-integer amount stops the file", () => {
    expect(() => accountingCsv("refunds", [{ amount_millimes: 1.5 }])).toThrow();
  });

  it("FIN-09 the formula guard and the quoting", () => {
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("+216")).toBe("'+216");
    expect(csvCell("-5")).toBe("'-5");
    expect(csvCell("@x")).toBe("'@x");
    expect(csvCell("vu;=1+1")).toBe("vu;'=1+1");
    expect(csvCell('x;"=1+1;')).toBe(`"x;""'=1+1;"`);
    expect(csvCell("x;\u00a0=1")).toBe("x;\u00a0'=1");
    expect(csvCell("vu\n+1")).toBe(`"vu\n'+1"`);
    expect(csvCell('a "b"')).toBe('"a ""b"""');
    expect(csvCell("a\nb")).toBe('"a\nb"');
    expect(csvCell("plain")).toBe("plain");
  });

  it("FIN-09 the period: to before from is `invalid`, more than 366 days `tooLong`, a day that does not exist `invalid`", async () => {
    const { s, asked } = service();
    const run = (from: string, to: string) => s.export(actor, { kind: "invoices", from, to });
    expect(await fieldOf(run("2026-02-01", "2026-01-31"))).toEqual({
      name: "to",
      reason: "invalid",
    });
    expect(await fieldOf(run("2025-01-01", "2026-01-02"))).toEqual({
      name: "to",
      reason: "tooLong",
    });
    expect(await fieldOf(run("2026-02-30", "2026-03-01"))).toEqual({
      name: "from",
      reason: "invalid",
    });
    expect(await fieldOf(run("2026-01-01", "2026-02-29"))).toEqual({
      name: "to",
      reason: "invalid",
    });
    expect(asked).toEqual([]);
    const ok = await run("2024-01-01", "2024-12-31");
    expect(ok.fileName).toBe("gofast-invoices-2024-01-01-2024-12-31.csv");
    expect(ok.csv).toBe("\uFEFF" + COLUMNS.invoices.join(",") + "\r\n");
    expect(await fieldOf(run("2026-01-01", "2026-01-01"))).toBeNull();
  });
});
