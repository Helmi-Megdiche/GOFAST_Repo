import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import { getOrderDetail, rateOrder } from "./account-orders";
import { FIXTURE_ENDED_TOKEN, FIXTURE_RECIPIENT_TOKEN } from "./fixtures/tracking";
import { closeAccount } from "./close-account";
import { FIXTURE_ACCOUNTS } from "./fixtures/accounts";
import { readTable, writeRow } from "./mock-db";
import { RATINGS, type RatingRow } from "./rating";
import { lookupRecipientLink, updateRecipientLink } from "./recipient-links";
import { setSession, type Session } from "./session";

/** ESP-07 on the mock. FG-5A1D-0008 (customer) was delivered on 2 November 2026. */
const CODE = "FG-5A1D-0008";
const CUSTOMER: Session = {
  accountId: "acc-customer",
  userId: "acc-customer",
  role: null,
  kind: "customer",
  contract: null,
  phoneVerified: true,
  maskedPhone: "+216 98 ••• 001",
};
const INPUT = { stars: 4, tags: ["careful", "fast"] as const, comment: "  Très bien  " };
const input = () => ({ ...INPUT, tags: [...INPUT.tags] });

const ratingOf = async (code = CODE) => {
  const result = await getOrderDetail(CUSTOMER, code);
  if (result.status !== "found") throw new Error("not found");
  return result.order.rating;
};
const linkRating = async (token = FIXTURE_ENDED_TOKEN) => {
  const result = await lookupRecipientLink(token);
  if (result.status !== "found") throw new Error("dead link");
  return result.link.rating;
};

beforeEach(() => {
  useMemoryStorage();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-04T08:30:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("ESP-07 rating of a delivery (mock)", () => {
  it("ESP-07 is open for 30 days after a delivery, and absent before it", async () => {
    const open = await ratingOf();
    expect(open).toMatchObject({ state: "open", ratedBy: null, rating: null });
    expect(open!.openUntilUtc).toMatch(/^2026-12-02T/);
    expect(open!.driverFirstName).toBe("Sami");
    expect(await ratingOf("FG-5A1C-0002")).toBeNull();
    expect(await linkRating(FIXTURE_RECIPIENT_TOKEN)).toBeNull();
  });

  it("ESP-07 the customer rates once: the same values again are accepted, others are not", async () => {
    const stored = {
      state: "rated",
      openUntilUtc: null,
      driverFirstName: null,
      ratedBy: "customer",
      rating: {
        stars: 4,
        tags: ["careful", "fast"],
        comment: "Très bien",
        ratedAtUtc: "2026-11-04T08:30:00.000Z",
      },
    };
    expect(await rateOrder(CUSTOMER, CODE, input())).toEqual({ status: "rated", rating: stored });
    expect(await rateOrder(CUSTOMER, CODE, input())).toEqual({ status: "rated", rating: stored });
    expect(await rateOrder(CUSTOMER, CODE, { ...input(), stars: 1 })).toEqual({
      status: "refused",
      reason: "alreadyRated",
    });
    expect(await ratingOf()).toEqual(stored);
    expect(await linkRating()).toEqual({ state: "rated", stars: null });
    expect(await updateRecipientLink(FIXTURE_ENDED_TOKEN, { rating: 4 })).toEqual({
      status: "refused",
      reason: "alreadyRated",
    });
  });

  it("ESP-07 the recipient rates once: the customer sees it is rated, without the stars", async () => {
    expect(await linkRating()).toEqual({ state: "open", stars: null });
    const sent = await updateRecipientLink(FIXTURE_ENDED_TOKEN, { rating: 5 });
    expect(sent.status === "found" && sent.link.rating).toEqual({ state: "rated", stars: 5 });
    expect((await updateRecipientLink(FIXTURE_ENDED_TOKEN, { rating: 5 })).status).toBe("found");
    expect(await updateRecipientLink(FIXTURE_ENDED_TOKEN, { rating: 2 })).toEqual({
      status: "refused",
      reason: "alreadyRated",
    });
    expect(await ratingOf()).toEqual({
      state: "rated",
      openUntilUtc: null,
      driverFirstName: null,
      ratedBy: "recipient",
      rating: null,
    });
    expect(await rateOrder(CUSTOMER, CODE, input())).toEqual({
      status: "refused",
      reason: "alreadyRated",
    });
  });

  it("ESP-07 refuses before the delivery, after 30 days, and on another account's order", async () => {
    expect(await rateOrder(CUSTOMER, "FG-5A1C-0002", input())).toEqual({
      status: "refused",
      reason: "notDelivered",
    });
    expect(await updateRecipientLink(FIXTURE_RECIPIENT_TOKEN, { rating: 3 })).toEqual({
      status: "refused",
      reason: "notDelivered",
    });
    expect(await rateOrder(CUSTOMER, "FG-5B2A-0001", input())).toEqual({ status: "notFound" });
    vi.setSystemTime(new Date("2026-12-10T08:00:00Z"));
    expect((await ratingOf())!.state).toBe("closed");
    expect(await rateOrder(CUSTOMER, CODE, input())).toEqual({
      status: "refused",
      reason: "ratingClosed",
    });
    expect(Object.keys(readTable(RATINGS))).toEqual([]);
  });

  it("ESP-07 R105: closing the account erases the comment, the stars stay", async () => {
    const lina = FIXTURE_ACCOUNTS.find((a) => a.id === "acc-customer-empty")!;
    writeRow<RatingRow>(RATINGS, "FG-TEST-0001", {
      by: "customer",
      authorId: lina.id,
      stars: 4,
      tags: [],
      comment: "Appelez Nadia",
      ratedAtUtc: "2026-11-03T08:00:00.000Z",
    });
    const session: Session = { ...CUSTOMER, accountId: lina.id, userId: lina.id };
    setSession(session);
    expect(await closeAccount(session)).toEqual({ status: "closed" });
    expect(readTable<RatingRow>(RATINGS)["FG-TEST-0001"]).toMatchObject({ stars: 4, comment: "" });
  });
});
