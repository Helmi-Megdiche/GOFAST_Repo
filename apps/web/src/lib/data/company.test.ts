import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import { mockCompany, mockContract, saveMockCompany } from "./company";
import type { Session } from "./session";

const session = (contract: Session["contract"]) =>
  ({ accountId: "acc-1", userId: "acc-1", kind: "merchant", contract }) as Session;

describe("mock company", () => {
  beforeEach(() => useMemoryStorage());

  it("PRO-01 R104: the contract state follows the session; terms only when validated", () => {
    expect(mockContract(session("validated"))).toMatchObject({ state: "approved" });
    expect(mockContract(session("pending"))).toEqual({ state: "pending" });
    expect(mockContract(session(null))).toEqual({ state: "none" });
  });

  it("PRO-01: a company without a tax number says so with null", () => {
    expect(mockCompany(session(null)).taxNumber).toBeNull();
    expect(mockCompany(session("validated")).taxNumber).toEqual(expect.any(String));
    expect(mockCompany(session("validated")).billingAddress).toBeNull();
  });

  it("PRO-01 FIN-01: a saved value replaces the old one, null removes, the other stays", () => {
    const s = session("validated");
    saveMockCompany(s.accountId, { billingAddress: "5 rue Exemple" });
    expect(mockCompany(s).billingAddress).toBe("5 rue Exemple");
    expect(mockCompany(s).taxNumber).not.toBeNull();
    saveMockCompany(s.accountId, { taxNumber: null });
    expect(mockCompany(s)).toMatchObject({ taxNumber: null, billingAddress: "5 rue Exemple" });
  });
});
