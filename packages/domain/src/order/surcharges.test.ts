import { describe, expect, it } from "vitest";
import {
  appliedSurcharges,
  SURCHARGE_CODES,
  surchargeTotal,
  type SurchargeTable,
  type SurchargeValues,
} from "./surcharges";

const OFF: SurchargeValues = { active: false, amountMillimes: null, ceilingMillimes: null };
const on = (over: Partial<SurchargeValues> = {}): SurchargeValues => ({
  active: true,
  amountMillimes: 1_000,
  ceilingMillimes: 2_000,
  startHour: 22,
  endHour: 6,
  ...over,
});
const table = (over: Partial<SurchargeTable>): SurchargeTable => ({
  night: OFF,
  rain: OFF,
  demand: OFF,
  ...over,
});
/** An instant of 22 December 2026 given as a Tunis wall clock time (UTC+1, no summer time). */
const tunis = (time: string) => Date.parse(`2026-12-22T${time}+01:00`);
const NOON = tunis("12:00:00");
const names = (t: SurchargeTable, at: number) => appliedSurcharges(t, at).map((s) => s.code);

describe("T38 the surcharges (CMD-04, R207)", () => {
  it("T38: the codes are night, rain, demand, in this order", () => {
    expect([...SURCHARGE_CODES]).toEqual(["night", "rain", "demand"]);
  });

  it.each([
    ["above", 3_000, 2_000],
    ["equal to", 2_000, 2_000],
    ["below", 1_999, 1_999],
  ])("T38: an amount %s the ceiling never passes it, for every code", (_, amount, expected) => {
    const values = on({ amountMillimes: amount, startHour: 0, endHour: 23 });
    const list = appliedSurcharges(table({ night: values, rain: values, demand: values }), NOON);
    expect(list).toEqual(
      SURCHARGE_CODES.map((code) => ({ code, amountMillimes: expected, ceilingMillimes: 2_000 })),
    );
    expect(surchargeTotal(list)).toBe(3 * expected);
  });

  it("T38: nothing applies while off, and the total of none is 0", () => {
    const off = on({ active: false, startHour: 0, endHour: 23 });
    const list = appliedSurcharges(table({ night: off, rain: off, demand: off }), NOON);
    expect(list).toEqual([]);
    expect(surchargeTotal(list)).toBe(0);
  });

  it.each(SURCHARGE_CODES)("T38: %s never applies with a value missing", (code) => {
    for (const missing of ["amountMillimes", "ceilingMillimes"] as const)
      expect(names(table({ [code]: on({ [missing]: null }) }), tunis("23:00:00"))).toEqual([]);
  });

  it("T38: the night needs both hours", () => {
    for (const missing of ["startHour", "endHour"] as const)
      expect(names(table({ night: on({ [missing]: null }) }), tunis("23:00:00"))).toEqual([]);
  });

  it.each([
    ["21:59:59.999", false],
    ["22:00:00", true],
    ["23:59:59.999", true],
    ["00:00:00", true],
    ["05:59:59.999", true],
    ["06:00:00", false],
    ["12:00:00", false],
  ])("T38: a night 22 to 6 at %s Tunis time: %s", (time, applies) => {
    expect(names(table({ night: on() }), tunis(time))).toEqual(applies ? ["night"] : []);
  });

  it("T38: a night inside one day: start included, end excluded", () => {
    const night = table({ night: on({ startHour: 1, endHour: 4 }) });
    expect(names(night, tunis("00:59:59"))).toEqual([]);
    expect(names(night, tunis("01:00:00"))).toEqual(["night"]);
    expect(names(night, tunis("03:59:59"))).toEqual(["night"]);
    expect(names(night, tunis("04:00:00"))).toEqual([]);
  });

  it("T38: equal hours are no night at all", () => {
    const night = table({ night: on({ startHour: 5, endHour: 5 }) });
    for (let hour = 0; hour < 24; hour += 1)
      expect(names(night, tunis(`${String(hour).padStart(2, "0")}:00:00`))).toEqual([]);
  });
});
