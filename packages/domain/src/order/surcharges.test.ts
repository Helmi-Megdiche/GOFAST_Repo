import { describe, expect, it } from "vitest";
import {
  appliedSurcharges,
  editedSurcharges,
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

describe("T38 the night follows the pickup slot (ADM4, R207)", () => {
  const all = table({ night: on(), rain: on(), demand: on() });

  it("T38: without a pickup slot there is no night, rain and demand stay", () => {
    expect(appliedSurcharges(all, null).map((s) => s.code)).toEqual(["rain", "demand"]);
  });

  it("T38: the start of the slot decides, given as an instant or as an ISO text", () => {
    expect(appliedSurcharges(all, "2026-12-22T21:00:00.000Z").map((s) => s.code)).toContain(
      "night",
    );
    expect(appliedSurcharges(all, "2026-12-22T20:59:59.999Z").map((s) => s.code)).not.toContain(
      "night",
    );
    expect(names(all, tunis("23:00:00"))).toContain("night");
  });

  const NIGHT = { code: "night" as const, amountMillimes: 700, ceilingMillimes: 700 };
  const RAIN = { code: "rain" as const, amountMillimes: 900, ceilingMillimes: 900 };
  const codes = (list: { code: string }[]) => list.map((s) => s.code);

  it("T38: a start that did not move keeps the list of the order", () => {
    expect(editedSurcharges([RAIN], all, null)).toEqual([RAIN]);
    expect(editedSurcharges([NIGHT], table({}), null)).toEqual([NIGHT]);
  });

  it("T38: moved into the night, night is added with the values of today, first in the list", () => {
    expect(editedSurcharges([RAIN], all, tunis("23:00:00"))).toEqual([
      { code: "night", amountMillimes: 1_000, ceilingMillimes: 2_000 },
      RAIN,
    ]);
  });

  it("T38: moved into the night while it is off, nothing is added", () => {
    expect(
      editedSurcharges([], table({ night: on({ active: false }) }), tunis("23:00:00")),
    ).toEqual([]);
  });

  it("T38: moved out of the night, night is removed and the others stay", () => {
    expect(editedSurcharges([NIGHT, RAIN], all, NOON)).toEqual([RAIN]);
  });

  it("T38: moved to another night slot, the order keeps its night amount, even switched off", () => {
    const off = table({ night: on({ active: false, amountMillimes: 2_000 }) });
    expect(editedSurcharges([NIGHT, RAIN], all, tunis("02:00:00"))).toEqual([NIGHT, RAIN]);
    expect(editedSurcharges([NIGHT], off, tunis("02:00:00"))).toEqual([NIGHT]);
  });

  it("T38: no rain or demand is ever gained or lost by a move", () => {
    expect(codes(editedSurcharges([], all, NOON))).toEqual([]);
    expect(codes(editedSurcharges([RAIN], table({}), NOON))).toEqual(["rain"]);
  });
});
