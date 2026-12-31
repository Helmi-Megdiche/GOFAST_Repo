import { describe, expect, it } from "vitest";
import type { CashSession } from "./cash";
import { CASH_CSV_COLUMNS, cashCsvFileName, cashToCsv, type CashCsvLabels } from "./cash-csv";

const NOW = Date.parse("2026-12-13T10:00:00Z");
const labels: CashCsvLabels = {
  locale: "en",
  headers: Object.fromEntries(CASH_CSV_COLUMNS.map((c) => [c, c])) as CashCsvLabels["headers"],
  status: (key) => `status:${key}`,
  settledWithoutDriver: "without",
  unconfirmed: "unconfirmed",
  agreed: "agreed",
  disagreed: "disagreed",
  escalated: "escalated",
  justified: "justified",
  unjustified: "unjustified",
};

const session = (over: Partial<CashSession> = {}): CashSession => ({
  id: "s",
  driver: { id: "d", name: "Karim T." },
  status: "open",
  opened_at: "2026-12-10T23:30:00Z",
  handover_due_at: "2026-12-11T17:00:00Z",
  late: false,
  expected: {
    total_millimes: 65000,
    b2b_millimes: 48500,
    b2c_millimes: 16500,
    cod_millimes: 48500,
    freight_millimes: 16500,
  },
  ceilings: null,
  declared_millimes: null,
  declared_at: null,
  counted_millimes: null,
  counted_at: null,
  counted_by: null,
  count_reason: null,
  gap_millimes: null,
  driver_confirmed_at: null,
  driver_agreed: null,
  driver_reason: null,
  driver_answer_due_at: null,
  settled_without_driver: false,
  resolution: null,
  escalation: null,
  receipts: [],
  ...over,
});

const rows = (s: CashSession) => {
  const text = cashToCsv([s], labels, NOW);
  const [header, line] = text.slice(1, -2).split("\r\n");
  return { text, header: header!, line: line! };
};
/** The cells of a line that has no `;` inside a cell. */
const cells = (s: CashSession) => {
  const { line } = rows(s);
  return Object.fromEntries(line.split(";").map((v, i) => [CASH_CSV_COLUMNS[i]!, v]));
};

describe("ZB5 FIN-06 DR27 DR29 cashToCsv", () => {
  it("starts with a BOM and the columns in order", () => {
    const { text, header } = rows(session());
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(header).toBe(
      "driver;opened;status;freightMillimes;freight;codMillimes;cod;expectedMillimes;expected;declaredMillimes;declared;countedMillimes;counted;gapMillimes;gap;countedAt;countedBy;countReason;driverAnswer;driverReason;decision;decidedBy;decidedAt;decisionReason;receiptDriver;receiptCashier",
    );
  });
  it("leaves a null empty, never 0, and writes Tunis times", () => {
    const c = cells(session());
    expect(c.opened).toBe("2026-12-11 00:30");
    expect(c.expectedMillimes).toBe("65000");
    for (const column of CASH_CSV_COLUMNS.slice(CASH_CSV_COLUMNS.indexOf("declaredMillimes")))
      expect(c[column], column).toBe("");
  });
  it("keeps a negative gap a number, and prints it with a true minus sign", () => {
    const c = cells(session({ gap_millimes: -5000 }));
    expect(c.gapMillimes).toBe("-5000");
    expect(c.gap).toBe("\u22125.000\u00a0TND");
    expect(cells(session({ gap_millimes: 5000 })).gap).toBe("5.000\u00a0TND");
    expect(cells(session({ gap_millimes: 0 })).gapMillimes).toBe("0");
  });
  it("guards every name and free text against formulas", () => {
    const c = cells(
      session({
        driver: { id: "d", name: "=cmd" },
        counted_by: { id: "c", name: "@boss" },
        count_reason: "+1",
        driver_reason: "-2",
        resolution: {
          decision: "justified",
          reason: "@why",
          by: { id: "a", name: "=me" },
          at: "2026-12-12T10:00:00Z",
        },
      }),
    );
    expect(c.driver).toBe("'=cmd");
    expect(c.countedBy).toBe("'@boss");
    expect(c.countReason).toBe("'+1");
    expect(c.driverReason).toBe("'-2");
    expect(c.decidedBy).toBe("'=me");
    expect(c.decisionReason).toBe("'@why");
  });
  it("says what the driver answered", () => {
    expect(cells(session({ driver_agreed: true })).driverAnswer).toBe("agreed");
    expect(cells(session({ settled_without_driver: true })).driverAnswer).toBe("without");
    // WA8: no gap and nothing decided: only not confirmed.
    expect(
      cells(session({ settled_without_driver: true, gap_millimes: 0, resolution: null }))
        .driverAnswer,
    ).toBe("unconfirmed");
    expect(
      cells(session({ settled_without_driver: true, driver_agreed: false })).driverAnswer,
    ).toBe("without / disagreed");
  });
  it("joins the escalation and the resolution in the same order, keeping the accountant's reason", () => {
    const c = cells(
      session({
        escalation: {
          decision: "unjustified",
          reason: "No proof",
          by: { id: "a", name: "Nadia B." },
          at: "2026-12-11T09:00:00Z",
        },
        resolution: {
          decision: "unjustified",
          reason: "Confirmed",
          by: { id: "m", name: "Sonia A." },
          at: "2026-12-12T09:00:00Z",
        },
      }),
    );
    expect(c.decision).toBe("escalated / unjustified");
    expect(c.decidedBy).toBe("Nadia B. / Sonia A.");
    expect(c.decidedAt).toBe("2026-12-11 10:00 / 2026-12-12 10:00");
    expect(c.decisionReason).toBe("No proof / Confirmed");
  });
  it("gives each party's receipt and the status the screen shows", () => {
    const c = cells(
      session({
        status: "counted",
        driver_answer_due_at: "2026-12-12T16:00:00Z",
        receipts: [
          { number: "RC-2", party: "cashier", issued_at: "2026-12-10T16:30:00Z" },
          { number: "RC-1", party: "driver", issued_at: "2026-12-10T16:30:00Z" },
        ],
      }),
    );
    expect(c.receiptDriver).toBe("RC-1");
    expect(c.receiptCashier).toBe("RC-2");
    expect(c.status).toBe("status:unanswered");
  });
  it("names the file by the Tunis day", () => {
    expect(cashCsvFileName(new Date("2026-12-12T23:30:00Z"))).toBe(
      "apex-delivery-caisses-2026-12-13.csv",
    );
  });
});
