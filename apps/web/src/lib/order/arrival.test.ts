import { describe, expect, it } from "vitest";
import { arrivalOf } from "./arrival";

// 25 December 2026, 10:00 in Tunis (UTC+1 all year).
const NOW = Date.parse("2026-12-25T09:00:00Z");

describe("GH-617 arrivalOf: midnight in Tunis is the end of the day before", () => {
  it.each([
    ["2026-12-25T23:00:00Z", { kind: "endOfToday" }],
    ["2026-12-26T23:00:00.000Z", { kind: "endOfDay", day: "2026-12-26T22:59:59.999Z" }],
    ["2026-12-20T23:00:00Z", { kind: "endOfDay", day: "2026-12-20T22:59:59.999Z" }],
    // The midnight that began today ended yesterday.
    ["2026-12-24T23:00:00Z", { kind: "endOfDay", day: "2026-12-24T22:59:59.999Z" }],
    ["2026-12-25T22:59:00Z", { kind: "at", style: "time" }],
    ["2026-12-25T23:00:30Z", { kind: "at", style: "dateTime" }],
    ["2026-12-25T13:20:00Z", { kind: "at", style: "time" }],
    ["2026-12-27T13:20:00Z", { kind: "at", style: "dateTime" }],
  ])("%s", (iso, expected) => {
    expect(arrivalOf(iso, NOW)).toEqual(expected);
  });
});
