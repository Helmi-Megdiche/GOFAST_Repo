import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import { seedOrderFixtures } from "./fixtures/orders";
import { FIXTURE_ENDED_TOKEN, FIXTURE_PAID_TOKEN } from "./fixtures/tracking";
import { getOrderDetail } from "./account-orders";
import { lookupRecipientLink } from "./recipient-links";
import type { Session } from "./session";

const CUSTOMER = { accountId: "acc-customer", userId: "acc-customer" } as unknown as Session;
const MERCHANT = {
  accountId: "acc-merchant-validated",
  userId: "acc-merchant-validated",
} as unknown as Session;

async function receiptsOf(session: Session, code: string) {
  const result = await getOrderDetail(session, code);
  if (result.status !== "found") throw new Error(`${code} not found`);
  return result.order.cashReceipts;
}

describe("LIV-08 mock receipts, from the fixtures", () => {
  beforeEach(() => {
    useMemoryStorage();
    seedOrderFixtures();
  });

  it("a delivered order paid at the pickup has the sender's receipt", async () => {
    expect(await receiptsOf(CUSTOMER, "FG-5A1D-0008")).toEqual([
      {
        paidBy: "sender",
        amountMillimes: 12_000,
        freightMillimes: 12_000,
        codMillimes: 0,
        paidAtUtc: expect.stringMatching(/^2026-11-02T/),
      },
    ]);
  });

  it("a delivered order with COD has the recipient's receipt", async () => {
    expect(await receiptsOf(MERCHANT, "FG-5C3A-0001")).toEqual([
      {
        paidBy: "recipient",
        amountMillimes: 75_000,
        freightMillimes: 0,
        codMillimes: 75_000,
        paidAtUtc: expect.stringMatching(/^2026-11-02T/),
      },
    ]);
  });

  it("an order not picked up yet has none", async () => {
    expect(await receiptsOf(CUSTOMER, "FG-5A1C-0002")).toEqual([]);
  });

  it("the link gives the recipient's own payments only", async () => {
    const paid = await lookupRecipientLink(FIXTURE_PAID_TOKEN);
    const ended = await lookupRecipientLink(FIXTURE_ENDED_TOKEN);
    expect(paid.status === "found" && paid.link.cashReceipts.map((r) => r.paidBy)).toEqual([
      "recipient",
    ]);
    expect(ended.status === "found" && ended.link.cashReceipts).toEqual([]);
  });
});
