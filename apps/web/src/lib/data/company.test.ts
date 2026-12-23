import { describe, expect, it } from "vitest";
import { mockCompany, mockContract } from "./company";
import type { Session } from "./session";

const session = (contract: Session["contract"]) =>
  ({ accountId: "acc-1", userId: "acc-1", kind: "merchant", contract }) as Session;

describe("mock company", () => {
  it("PRO-01 R104: the contract state follows the session; terms only when validated", () => {
    expect(mockContract(session("validated"))).toMatchObject({ state: "approved" });
    expect(mockContract(session("pending"))).toEqual({ state: "pending" });
    expect(mockContract(session(null))).toEqual({ state: "none" });
  });

  it("PRO-01: a company without a tax number says so with null", () => {
    expect(mockCompany(session(null)).taxNumber).toBeNull();
    expect(mockCompany(session("validated")).taxNumber).toEqual(expect.any(String));
  });
});
