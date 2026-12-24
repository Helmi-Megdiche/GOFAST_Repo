import { describe, expect, it } from "vitest";
import {
  canApproveContract,
  canPrepareContract,
  canReadCompany,
  canReadContracts,
  contractFiltersToSearch,
  contractQuery,
  merchantRefusalOf,
  parseContractFilters,
  parseContractForm,
} from "./merchants";

const error = (code: string, reason?: string) => ({
  error: { code, message: "server text", fields: reason ? [{ name: "x", reason }] : [] },
});

describe("DR12 DR14 DR15 DR16 rights", () => {
  it("follows the matrix", () => {
    expect(canReadCompany("agent")).toBe(true);
    expect(canReadContracts("agent")).toBe(false);
    expect(canReadContracts("management")).toBe(true);
    expect(canPrepareContract("admin")).toBe(true);
    expect(canPrepareContract("management")).toBe(false);
    expect(canApproveContract("operations")).toBe(true);
    expect(canApproveContract("admin")).toBe(false);
  });
});

describe("R104 contract filters", () => {
  it("reads the chip from the address and builds the query", () => {
    const f = parseContractFilters(new URLSearchParams("vue=approved"));
    expect(f).toEqual({ view: "approved" });
    expect(contractQuery(f)).toEqual({ status: ["approved"] });
    expect(contractFiltersToSearch(f)).toBe("vue=approved");
    const none = parseContractFilters(new URLSearchParams("vue=nope"));
    expect(contractQuery(none)).toEqual({});
    expect(contractFiltersToSearch(none)).toBe("");
    expect(contractQuery(none, "c1")).toEqual({ company_id: "c1" });
  });
});

describe("R104 R211 the new contract form", () => {
  it("reads the limit with the shared money parser and terms from 0 to 365", () => {
    expect(parseContractForm("1 000,500", "30", "fr")).toEqual({
      ok: true,
      creditLimit: 1_000_500,
      terms: 30,
    });
    expect(parseContractForm("0", "0", "en")).toEqual({ ok: true, creditLimit: 0, terms: 0 });
    expect(parseContractForm("10", "٣٦٥", "ar")).toMatchObject({ ok: true, terms: 365 });
  });
  it("refuses empty, unreadable and out of range", () => {
    for (const limit of ["", "abc", "-1", "1,2345"])
      expect(parseContractForm(limit, "30", "fr")).toMatchObject({ ok: false, limit: true });
    for (const terms of ["", "366", "-1", "1,5", "30j"])
      expect(parseContractForm("1", terms, "fr")).toMatchObject({ ok: false, terms: true });
  });
});

describe("FIN-08 refusals of contracts and payouts", () => {
  it("maps status, code and reason, never the text", () => {
    expect(merchantRefusalOf(403, error("ACCESS_DENIED"))).toBe("forbidden");
    expect(merchantRefusalOf(404, error("NOT_FOUND"))).toBe("notFound");
    expect(merchantRefusalOf(409, error("KEY_REUSED"))).toBe("keyReused");
    for (const reason of [
      "busy",
      "notDraft",
      "companyClosed",
      "alreadyPrepared",
      "nothingToPay",
      "tooEarly",
      "notPrepared",
    ])
      expect(merchantRefusalOf(409, error("STATE_CONFLICT", reason))).toBe(reason);
    expect(merchantRefusalOf(409, error("STATE_CONFLICT"))).toBe("stale");
    expect(merchantRefusalOf(422, error("RULE_REFUSED", "futureDate"))).toBe("futureDate");
    expect(merchantRefusalOf(422, error("RULE_REFUSED", "monthClosed"))).toBe("monthClosed");
    expect(merchantRefusalOf(409, error("STATE_CONFLICT", "monthClosed"))).toBe(
      "tuesdayMonthClosed",
    );
    expect(merchantRefusalOf(400, error("VALIDATION_FAILED", "required"))).toBe("required");
    expect(merchantRefusalOf(400, error("VALIDATION_FAILED", "other"))).toBe("invalid");
    expect(merchantRefusalOf(500, undefined)).toBeNull();
  });
});
