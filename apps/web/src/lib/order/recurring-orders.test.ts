import { describe, expect, it } from "vitest";
import type { OrderCopyView } from "../data/ports";
import {
  answerable,
  firstPickup,
  pickupWindows,
  quoteAskOfCopy,
  reasonKey,
  refusalKey,
  samePriceAs,
} from "./recurring-orders";

const copy: OrderCopyView = {
  sender: {
    name: "Yasmine K.",
    phone: "+21620000000",
    address: { text: "Avenue Habib Bourguiba", landmark: "Porte bleue", pin: null, zoneId: "z1" },
  },
  recipient: {
    name: "Amel B.",
    phone: "+21650000000",
    address: { text: "Rue Ibn Khaldoun", landmark: "", pin: { x: 10.3, y: 36.8 }, zoneId: null },
    instructions: "",
    smsLanguage: "fr",
  },
  parcel: {
    type: "small",
    weightsG: [2500, 1000],
    content: "Livres",
    declaredValueMillimes: 48_500,
    fragile: true,
    packaging: false,
    codMillimes: [35_000, 0],
  },
  service: "standard",
};

const fees = { retryFeeMillimes: 1, returnFeeMillimes: 2, travelFeeMillimes: 3 };

describe("CMD-11 recurring orders of a customer", () => {
  it("CMD-11: the windows are the four distinct ones of the order form", () => {
    expect(pickupWindows()).toEqual([
      { start: "09:00", end: "11:00" },
      { start: "11:00", end: "13:00" },
      { start: "14:00", end: "16:00" },
      { start: "16:00", end: "18:00" },
    ]);
  });

  it("CMD-11 R205: the first pickup is the next chosen weekday, in Tunis time", () => {
    // Wednesday 4 Nov 2026, 09:30 in Tunis.
    const at = Date.parse("2026-11-04T08:30:00Z");
    expect(firstPickup([3], { start: "09:00", end: "11:00" }, at)?.startAt).toBe(
      "2026-11-11T08:00:00.000Z",
    );
    expect(firstPickup([1, 3], { start: "14:00", end: "16:00" }, at)?.startAt).toBe(
      "2026-11-04T13:00:00.000Z",
    );
    expect(firstPickup([], { start: "14:00", end: "16:00" }, at)).toBeNull();
    expect(firstPickup([1], null, at)).toBeNull();
  });

  it("CMD-11 R205: the quote is asked for the source's parcels and addresses at that start", async () => {
    const ask = await quoteAskOfCopy(copy, "2026-11-04T13:00:00.000Z", null);
    expect(ask).toMatchObject({
      input: {
        service: "standard",
        parcelType: "small",
        parcels: [{ weightG: 2500 }, { weightG: 1000 }],
        fragile: true,
        packaging: false,
      },
      departure: { text: "Avenue Habib Bourguiba", landmark: "Porte bleue", zoneId: "z1" },
      arrival: { text: "Rue Ibn Khaldoun", pin: { x: 10.3, y: 36.8 } },
      declaredValueMillimes: 48_500,
      pickupStartAt: "2026-11-04T13:00:00.000Z",
    });
  });

  it("CMD-11 R205: the same price is the same total and the same three fees", () => {
    const price = { totalMillimes: 12_750, ...fees };
    expect(samePriceAs(price, { ...price })).toBe(true);
    expect(samePriceAs(price, { ...price, totalMillimes: 12_749 })).toBe(false);
    expect(samePriceAs(price, { ...price, returnFeeMillimes: 9 })).toBe(false);
  });

  it("CMD-11: every reason has words, an unknown one the fallback", () => {
    expect(reasonKey("priceChanged")).toBe("priceChanged");
    expect(reasonKey("late")).toBe("late");
    // SEC3 R104: the limits of a new account, as a reason of a day and as a refusal.
    for (const code of ["tooManyUnconfirmed", "tooManyToRecipient"] as const) {
      expect(reasonKey(code)).toBe(code);
      expect(refusalKey(code)).toBe(code);
    }
    expect(reasonKey("somethingNew")).toBe("unknown");
    expect(reasonKey("constructor")).toBe("unknown");
  });

  it("CMD-11: a yes is not offered when the content itself cannot be sent", () => {
    expect(answerable("priceChanged")).toBe(true);
    expect(answerable("holderGone")).toBe(true);
    expect(answerable("phoneRequired")).toBe(true);
    for (const reason of ["unavailable", "outOfZone", "tooHeavy"])
      expect(answerable(reason)).toBe(false);
  });
});
