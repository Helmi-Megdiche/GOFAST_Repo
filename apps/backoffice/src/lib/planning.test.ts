import { describe, expect, it } from "vitest";
import {
  formFromShifts,
  hoursProblems,
  notableDays,
  shiftsOf,
  weekOf,
  weekdayOf,
  zoneRefusals,
  type PlanningDay,
  type WeeklyShift,
} from "./planning";

const shift = (weekday: number, zone_ids: string[] = []): WeeklyShift => ({
  weekday,
  start_time: "08:00",
  end_time: "17:00",
  zone_ids,
});
const day = (over: Partial<PlanningDay>): PlanningDay => ({
  day: "2026-12-24",
  state: "working",
  shift: null,
  unavailable: false,
  rounds: [],
  ...over,
});

describe("LIV-11 the weekly hours", () => {
  it("LIV-11: seven days from Monday, a day without a shift is off", () => {
    const week = weekOf([shift(3)]);
    expect(week.map((d) => d.weekday)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(week.filter((d) => d.shift).map((d) => d.weekday)).toEqual([3]);
  });

  it("LIV-11: the form sends back the whole week it was given, zones in a stable order", () => {
    const shifts = [shift(1, ["a", "b"]), shift(7)];
    expect(shiftsOf(formFromShifts(shifts))).toEqual(shifts);
    const form = formFromShifts(shifts);
    form[0]!.zones = ["b", "a"];
    expect(shiftsOf(form)).toEqual(shifts);
    expect(shiftsOf(formFromShifts([]))).toEqual([]);
  });

  it("LIV-11: a worked day needs both times and an end after the start", () => {
    const form = formFromShifts([shift(1), shift(2), shift(3)]);
    form[0]!.end = "";
    form[1]!.end = "08:00";
    form[3]!.end = "01:00"; // not worked: not checked
    expect(hoursProblems(form)).toEqual({ 1: "missing", 2: "order" });
  });

  it("LIV-11: notADriverZone on shifts.<n> goes to the weekday sent at that place", () => {
    const sent = [shift(2), shift(5)];
    const refused = (name: string, reason = "notADriverZone") => ({ name, reason });
    expect(zoneRefusals([refused("shifts.1.zone_ids")], sent)).toEqual({ 5: "zones" });
    expect(
      zoneRefusals(
        [refused("shifts.9.zone_ids"), refused("shifts.0.zone_ids", "other"), refused("shifts")],
        sent,
      ),
    ).toEqual({});
  });
});

describe("LIV-11 the coming days", () => {
  it("LIV-11: only the unavailable days and the days with a round", () => {
    const round = { id: "r", name: "R", start_at: "2026-12-26T07:00:00Z", stop_count: 2 };
    const days = [
      day({ day: "2026-12-24" }),
      day({ day: "2026-12-25", state: "off" }),
      day({ day: "2026-12-26", rounds: [round] }),
      day({ day: "2026-12-27", state: "unavailable", unavailable: true }),
    ];
    expect(notableDays(days).map((d) => d.day)).toEqual(["2026-12-26", "2026-12-27"]);
  });

  it("LIV-11: the weekday of a date, Sunday is 7", () => {
    expect([weekdayOf("2026-12-21"), weekdayOf("2026-12-27")]).toEqual([1, 7]);
  });
});
