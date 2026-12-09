import { describe, expect, it } from "vitest";
import { parcelSummary } from "./order-summary";

const parcel = (status: "to_collect" | "canceled", fragile = false) => ({ status, fragile });

describe("parcelSummary (N1, S5)", () => {
  it("N1: a canceled order with one canceled parcel counts that parcel, never 0", () => {
    expect(parcelSummary([parcel("canceled")]).count).toBe(1);
    expect(parcelSummary([parcel("canceled"), parcel("canceled")]).count).toBe(2);
  });

  it("a live order does not count a canceled parcel", () => {
    expect(parcelSummary([parcel("to_collect"), parcel("canceled")]).count).toBe(1);
  });

  it("an order without parcel counts 0", () => {
    expect(parcelSummary([]).count).toBe(0);
  });

  it("S5: fragile when any parcel is fragile", () => {
    expect(parcelSummary([parcel("to_collect"), parcel("to_collect", true)]).fragile).toBe(true);
    expect(parcelSummary([parcel("to_collect")]).fragile).toBe(false);
    expect(parcelSummary([parcel("canceled", true)]).fragile).toBe(true);
  });
});
