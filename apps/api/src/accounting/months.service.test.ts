import { LEDGER_ACCOUNTS } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import { monthErrorOf } from "./months.repo.ts";
import { MonthsService, type BalanceRow, type MonthsPort } from "./months.service.ts";

const actor = { userId: "u", role: "accountant" } as unknown as Actor;
const at = new Date("2026-05-04T09:00:00Z");

function service(rows: BalanceRow[] = []) {
  const asked: unknown[][] = [];
  const port: MonthsPort = {
    balance: async () => rows,
    months: async (_a, ...q) => (asked.push(q), {} as never),
    close: async (_a, ...q) => (asked.push(q), {} as never),
    reopen: async (_a, ...q) => (asked.push(q), {} as never),
  };
  return { s: new MonthsService({ port, now: () => at }), asked };
}

describe("GES-05 the trial balance and the months, without a database", () => {
  it("GES-05 every account in the ledger's order, 0 when none, the two sides of each total", async () => {
    const { s } = service([
      { account: "revenue", opening: -700, debit_millimes: 0, credit_millimes: 100 },
      { account: "customers", opening: 700, debit_millimes: 100, credit_millimes: 800 },
    ]);
    const out = await s.balance(actor, "2026-04-01", "2026-04-30");
    expect(out.items.map((i) => i.account)).toEqual(LEDGER_ACCOUNTS);
    expect(out.items.find((i) => i.account === "customers")).toMatchObject({
      account_code: "411",
      opening: { amount_millimes: 700, side: "debit" },
      closing: { amount_millimes: 0, side: null },
    });
    expect(out.items.find((i) => i.account === "bank")).toMatchObject({
      opening: { amount_millimes: 0, side: null },
      debit_millimes: 0,
      closing: { amount_millimes: 0, side: null },
    });
    expect(out.opening).toEqual({ debit_millimes: 700, credit_millimes: 700 });
    expect(out.movements).toEqual({ debit_millimes: 100, credit_millimes: 900 });
    expect(out.closing).toEqual({ debit_millimes: 0, credit_millimes: 800 });
  });

  it("GES-05 the month is its first day, the clock is the injected one, 24 closings", async () => {
    const { s, asked } = service();
    await s.months(actor);
    await s.close(actor, "2026-04", { bank_checked: true });
    await s.reopen(actor, "2026-04", "Erreur");
    expect(asked).toEqual([
      [at, 24],
      [at, "2026-04-01", true, false],
      [at, "2026-04-01", "Erreur"],
    ]);
  });

  it.each([
    ["22023", "running", "RULE_REFUSED", "month", "running"],
    ["22023", "notNext", "RULE_REFUSED", "month", "notNext"],
    ["22023", "openCash", "RULE_REFUSED", "open_cash_accepted", "openCash"],
    ["22023", "bankNotChecked", "VALIDATION_FAILED", "bank_checked", "required"],
    ["22023", "reasonRequired", "VALIDATION_FAILED", "reason", "required"],
    ["55000", "notClosed", "STATE_CONFLICT", "month", "notClosed"],
    ["55000", "notLast", "STATE_CONFLICT", "month", "notLast"],
  ])("GES-05 %s %s is %s on %s", (code, hint, error, name, reason) => {
    expect(monthErrorOf({ code, hint })).toMatchObject({
      code: error,
      fields: [{ name, reason }],
    });
  });

  it("GES-05 42501 is 403; 55P03 and an unknown hint are left to the error filter", () => {
    expect(monthErrorOf({ code: "42501" })?.code).toBe("ACCESS_DENIED");
    expect(monthErrorOf({ code: "55P03" })).toBeUndefined();
    expect(monthErrorOf({ code: "22023", hint: "other" })).toBeUndefined();
  });
});
