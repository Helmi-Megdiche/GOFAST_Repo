import { describe, expect, it } from "vitest";
import {
  nextRecurringDay,
  RECURRING_LEAD_MS,
  RECURRING_MAX,
  samePrice,
  type AgreedPrice,
} from "./recurring";

const at = (iso: string) => Date.parse(iso);
// Tunis is UTC+1. 2027-03-01 is a Monday.
const schedule = { weekdays: [1, 3], pickupStart: "10:00", pickupEnd: "12:00" };

describe("CMD-11: the next day of a recurring order", () => {
  it("CMD-11: the first chosen weekday whose pickup starts after the instant, in Tunis time", () => {
    expect(nextRecurringDay(schedule, at("2027-03-01T08:00:00Z"))).toEqual({
      day: "2027-03-01",
      startAt: "2027-03-01T09:00:00.000Z",
      endAt: "2027-03-01T11:00:00.000Z",
    });
    // strictly after: at the start itself the day is gone
    expect(nextRecurringDay(schedule, at("2027-03-01T09:00:00Z")).day).toBe("2027-03-03");
    expect(nextRecurringDay(schedule, at("2027-03-03T09:00:00Z")).day).toBe("2027-03-08");
  });

  it("CMD-11: the same weekday, one week later", () => {
    const monday = { ...schedule, weekdays: [1] };
    expect(nextRecurringDay(monday, at("2027-03-01T09:00:00Z")).day).toBe("2027-03-08");
    const sunday = { ...schedule, weekdays: [7] };
    expect(nextRecurringDay(sunday, at("2027-03-01T09:00:00Z")).day).toBe("2027-03-07");
  });

  it("CMD-11: near midnight the day is the Tunis day, not the UTC one", () => {
    // Tunis 00:30 of Wednesday 3 March is 23:30 UTC on Tuesday 2 March
    const night = { weekdays: [3], pickupStart: "00:30", pickupEnd: "01:30" };
    expect(nextRecurringDay(night, at("2027-03-01T08:00:00Z"))).toEqual({
      day: "2027-03-03",
      startAt: "2027-03-02T23:30:00.000Z",
      endAt: "2027-03-03T00:30:00.000Z",
    });
    // 23:15 UTC on Tuesday is already Wednesday in Tunis, before the pickup
    expect(nextRecurringDay(night, at("2027-03-02T23:15:00Z")).day).toBe("2027-03-03");
    expect(nextRecurringDay(night, at("2027-03-02T23:30:00Z")).day).toBe("2027-03-10");
  });
});

describe("CMD-11 R205: the same price", () => {
  const agreed: AgreedPrice = {
    totalMillimes: 7000,
    retryFeeMillimes: null,
    returnFeeMillimes: 3000,
    travelFeeMillimes: 0,
  };
  it("CMD-11 R205: the total and the three fees are all equal", () => {
    expect(samePrice(agreed, { ...agreed })).toBe(true);
  });
  it.each(Object.keys(agreed) as (keyof AgreedPrice)[])(
    "CMD-11 R205: %s differs, up or down",
    (k) => {
      for (const value of [(agreed[k] ?? 0) + 1, (agreed[k] ?? 0) - 1])
        expect(samePrice(agreed, { ...agreed, [k]: value })).toBe(false);
    },
  );
  it("CMD-11 R205: a fee that appears or disappears is a change, 0 included", () => {
    expect(samePrice(agreed, { ...agreed, retryFeeMillimes: 0 })).toBe(false);
    expect(samePrice(agreed, { ...agreed, travelFeeMillimes: null })).toBe(false);
  });
});

describe("CMD-11: constants", () => {
  it("CMD-11: 24 h ahead, 20 at most", () => {
    expect(RECURRING_LEAD_MS).toBe(24 * 3_600_000);
    expect(RECURRING_MAX).toBe(20);
  });
});
