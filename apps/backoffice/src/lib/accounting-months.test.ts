import { describe, expect, it } from "vitest";
import { BACKOFFICE_ROLES } from "@fastgo/domain";
import {
  canCloseMonth,
  canReopenMonth,
  closeBlock,
  closeBody,
  closeRefusalOf,
  dayAfterMonth,
  monthTitle,
  periodClosed,
  reopenRefusalOf,
  reopenable,
  type AccountingMonths,
  type Closing,
  type NextMonth,
} from "./accounting-months";

const next = (over: Partial<NextMonth["checks"]> = {}, ended = true): NextMonth => ({
  month: "2026-10",
  ended,
  checks: {
    open_cash_sessions: 0,
    undecided_counts: 0,
    ttn_pending: 0,
    expenses_without_receipt: 0,
    ...over,
  },
});
const closing = (month: string, reopened = false): Closing => ({
  month,
  closed_by: { id: "u1", name: "Sami K." },
  closed_at: "2026-11-05T09:30:00Z",
  checks: next().checks,
  reopened: reopened
    ? { by: { id: "u2", name: "Leila M." }, at: "2026-11-09T14:05:00Z", reason: "x" }
    : null,
});
const body = (reason: string) => ({ error: { fields: [{ name: "month", reason }] } });

describe("GES-05 the month closing", () => {
  it("DR02 GES-05 the accountant closes, management reopens, nobody else", () => {
    expect(BACKOFFICE_ROLES.filter(canCloseMonth)).toEqual(["accountant"]);
    expect(BACKOFFICE_ROLES.filter(canReopenMonth)).toEqual(["management"]);
  });

  it("GES-05 the button waits for the end of the month, the open cash and the bank", () => {
    expect(closeBlock(next({}, false), true, true)).toBe("running");
    expect(closeBlock(next({ open_cash_sessions: 1 }), true, false)).toBe("cash");
    expect(closeBlock(next(), false, false)).toBe("bank");
    expect(closeBlock(next({ ttn_pending: 2, undecided_counts: 1 }), true, false)).toBeNull();
  });

  it("GES-05 open cash is accepted only when there is some", () => {
    expect(closeBody(next())).toEqual({ bank_checked: true });
    expect(closeBody(next({ open_cash_sessions: 2 }))).toEqual({
      bank_checked: true,
      open_cash_accepted: true,
    });
  });

  it("GES-05 names each refusal from the status and the reason", () => {
    for (const reason of ["running", "notNext", "openCash"])
      expect(closeRefusalOf(422, body(reason))).toBe(reason);
    expect(closeRefusalOf(409, body("busy"))).toBe("busy");
    expect(closeRefusalOf(403, undefined)).toBe("forbidden");
    expect(closeRefusalOf(400, body("invalid"))).toBe("invalid");
    expect(closeRefusalOf(500, undefined)).toBeNull();
    for (const reason of ["notClosed", "notLast", "busy"])
      expect(reopenRefusalOf(409, body(reason))).toBe(reason);
    expect(reopenRefusalOf(503, undefined)).toBeNull();
  });

  it("GES-05 the newest month still closed can be reopened, not one already reopened", () => {
    const months: AccountingMonths = {
      closed_through: "2026-09-30",
      next: next(),
      closings: [closing("2026-10", true), closing("2026-09"), closing("2026-08")],
    };
    expect(reopenable(months)?.month).toBe("2026-09");
    expect(reopenable({ ...months, closed_through: null })).toBeNull();
  });

  it("GES-05 dates of a month", () => {
    expect(monthTitle("2026-10", "fr")).toBe("Octobre 2026");
    expect(dayAfterMonth("2026-12")).toBe("2027-01-01");
    expect(periodClosed("2026-09-30", "2026-09-30")).toBe(true);
    expect(periodClosed("2026-10-01", "2026-09-30")).toBe(false);
    expect(periodClosed("2026-09-30", null)).toBe(false);
  });
});
