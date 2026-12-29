import { describe, expect, it } from "vitest";
import type { DispatchDriver } from "./dispatch";
import {
  LONG_WAIT_MINUTES,
  suggestions,
  waitedMinutes,
  waitShare,
  waitTone,
} from "./dispatch-columns";

describe("BO-06 A06 the waiting time", () => {
  const since = "2026-12-14T07:00:00Z";
  const at = (minutes: number, seconds = 0) => Date.parse(since) + (minutes * 60 + seconds) * 1000;
  it("counts whole minutes, never below zero", () => {
    expect(waitedMinutes(since, at(10, 59))).toBe(10);
    expect(waitedMinutes(since, at(-5))).toBe(0);
  });
  it("is late past the limit only, and near from 70 % of it", () => {
    expect(waitTone(6)).toBe("calm");
    expect(waitTone(7)).toBe("near");
    expect(waitTone(LONG_WAIT_MINUTES)).toBe("near");
    expect(waitTone(LONG_WAIT_MINUTES + 1)).toBe("late");
  });
  it("fills the bar up to the limit", () => {
    expect(waitShare(0)).toBe(0);
    expect(waitShare(5)).toBe(0.5);
    expect(waitShare(120)).toBe(1);
  });
});

const driver = (name: string, over: Partial<DispatchDriver> = {}): DispatchDriver => ({
  driver_id: name,
  name,
  phone: "+21620111222",
  on_duty: true,
  last_seen_at: null,
  device_platform: null,
  active_missions: 0,
  vehicle_kind: null,
  position_at: null,
  cash: null,
  distance_m: null,
  distance_precision: null,
  eligible: true,
  reasons: ["onDuty", "free"],
  ...over,
});
const refused = (name: string, reasons: DispatchDriver["reasons"]) =>
  driver(name, { eligible: false, reasons });
const over = {
  segment: "b2b" as const,
  held_millimes: 1,
  committed_millimes: 0,
  to_collect_millimes: 1,
  ceiling_millimes: 1,
};

describe("BO-06 R302 R305 the order of the suggestions", () => {
  const drivers = [
    driver("first"),
    refused("off", ["offDuty"]),
    refused("phoneOnly", ["onDuty", "callOnly"]),
    driver("second", { reasons: ["onDuty", "busy"] }),
    refused("lost", ["onDuty", "positionLost"]),
    refused("lostAndOff", ["offDuty", "positionLost"]),
  ];
  const read = (role: "logistics" | "operations", list = drivers) =>
    suggestions(list, role).map((s) => `${s.kind}:${s.driver.name}`);

  it("offers first, calls next, refused last, the API's order inside each", () => {
    expect(read("logistics")).toEqual([
      "offer:first",
      "offer:second",
      "call:phoneOnly",
      "call:lost",
      "out:off",
      "out:lostAndOff",
    ]);
  });
  it("R304 D8 keeps a driver over the ceiling refused, and among the calls only for who may approve", () => {
    const list = [
      driver("overApp", { eligible: false, reasons: ["onDuty", "cashCeiling"], cash: over }),
      driver("overPhone", {
        eligible: false,
        reasons: ["onDuty", "callOnly", "cashCeiling"],
        cash: over,
      }),
    ];
    expect(read("logistics", list)).toEqual(["call:overPhone", "out:overApp"]);
    expect(read("operations", list)).toEqual(["out:overApp", "out:overPhone"]);
  });
});
