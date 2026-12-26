import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidTrackingCode } from "@fastgo/domain";
import { AMINE_ID, SAMI_ID } from "../fixtures/driver-ids";
import { createMockActivityPort } from "./activity";
import { OFFLINE_KEY, UNAVAILABLE_KEY } from "./tables";

let driver: string | null = SAMI_ID;
const port = createMockActivityPort({
  currentSession: () =>
    driver === null
      ? null
      : { driverId: driver, firstName: "x", deviceId: "d", managerPhone: null },
});
const value = async <T>(promise: Promise<{ ok: true; value: T } | { ok: false }>) => {
  const result = await promise;
  if (!result.ok) throw new Error("refused");
  return result.value;
};

describe("LIV-11 activity mock", () => {
  beforeEach(() => {
    driver = SAMI_ID;
    localStorage.clear();
    vi.useFakeTimers();
    // Wednesday.
    vi.setSystemTime(new Date("2026-12-23T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("LIV-11 counts the week from Monday and the month, with days newest first", async () => {
    const history = await value(port.history());
    expect(history.week).toEqual({
      from: "2026-12-21",
      to: "2026-12-23",
      missions: 20,
      succeeded: 19,
    });
    expect(history).toMatchObject({ month: "2026-12", firstMonth: "2026-11", missions: 28 });
    expect(history.days.map((d) => d.day)).toEqual(["2026-12-23", "2026-12-22", "2026-12-20"]);
    const past = await value(port.history("2026-11"));
    expect(past).toMatchObject({ week: null, missions: 23, succeeded: 20 });
  });

  it("LIV-11 gives a day its missions, newest first, with valid tracking numbers", async () => {
    const day = await value(port.historyDay("2026-12-22"));
    expect(day.items).toHaveLength(11);
    expect(day.items.filter((m) => !m.succeeded)).toHaveLength(1);
    expect(day.items.every((m) => isValidTrackingCode(m.trackingCode))).toBe(true);
    expect(day.items[0]!.doneAt > day.items[1]!.doneAt).toBe(true);
    expect((await value(port.historyDay("2026-12-21"))).items).toEqual([]);
  });

  it("LIV-11 refuses a month or a day outside the history", async () => {
    const outside = { ok: false, reason: "outOfRange" };
    expect(await port.history("2026-10")).toEqual(outside);
    expect(await port.history("2027-01")).toEqual(outside);
    expect(await port.historyDay("2026-10-01")).toEqual(outside);
    expect(await port.historyDay("2026-12-40")).toEqual(outside);
  });

  it("LIV-11 gives 14 days from today with every state", async () => {
    const { days } = await value(port.planning());
    expect(days).toHaveLength(14);
    expect(days[0]).toMatchObject({ day: "2026-12-23", state: "working" });
    expect(days[0]!.rounds).toHaveLength(1);
    expect(days[3]!.state).toBe("off");
    expect(days[9]!.state).toBe("leave");
  });

  it("LIV-11 keeps the unavailable days per driver, and takes them back", async () => {
    const after = await value(port.setUnavailableDays(["2026-12-24"]));
    expect(after.days[1]).toMatchObject({ state: "unavailable", unavailable: true });
    expect(JSON.parse(localStorage.getItem(UNAVAILABLE_KEY)!)).toEqual({
      [SAMI_ID]: ["2026-12-24"],
    });
    driver = AMINE_ID;
    expect((await value(port.planning())).days.every((d) => !d.unavailable)).toBe(true);
    driver = SAMI_ID;
    const back = await value(port.setUnavailableDays([]));
    expect(back.days[1]!.state).toBe("working");
  });

  it("LIV-11 refuses a day outside the planning and writes nothing", async () => {
    expect(await port.setUnavailableDays(["2026-12-22"])).toEqual({
      ok: false,
      reason: "outOfRange",
    });
    expect(localStorage.getItem(UNAVAILABLE_KEY)).toBeNull();
  });

  it("LIV-11 has nothing for Amine, and nothing at all with nobody signed in", async () => {
    driver = AMINE_ID;
    expect(await value(port.history())).toMatchObject({ missions: 0, ratings: 0, days: [] });
    expect((await value(port.planning())).days.every((d) => d.state === "unplanned")).toBe(true);
    driver = null;
    expect(await port.history()).toEqual({ ok: false, reason: "sessionEnded" });
  });

  it("LIV-11 answers offline with the dev switch on", async () => {
    localStorage.setItem(OFFLINE_KEY, "1");
    expect(await port.setUnavailableDays([])).toEqual({ ok: false, reason: "offline" });
  });
});

describe("ZC8 GES-03 own vehicle mock", () => {
  beforeEach(() => {
    driver = SAMI_ID;
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ZC8 GES-03 the first driver has a moto and an inspection ending in 28 days", async () => {
    const own = await value(port.vehicle());
    expect(own.vehicle).toEqual({ kind: "moto", plate: "123 TU 4567" });
    expect(own.papers.map((p) => [p.paper, p.state, p.toRenew, p.blocksMissions])).toEqual([
      ["licence", "ok", false, false],
      ["insurance", "ok", false, false],
      ["inspection", "ok", true, false],
    ]);
    expect(own.papers[2]).toMatchObject({ until: "2027-01-20", daysLeft: 28 });
  });

  it("ZC8 GES-03 the second driver has their own, with an expired and a missing paper", async () => {
    driver = AMINE_ID;
    const own = await value(port.vehicle());
    expect(own.vehicle?.plate).not.toBe("123 TU 4567");
    expect(own.papers[1]).toMatchObject({
      state: "expired",
      until: "2026-12-20",
      daysLeft: -3,
      toRenew: true,
      blocksMissions: true,
    });
    expect(own.papers[2]).toMatchObject({ state: "missing", until: null, blocksMissions: true });
  });

  it("ZC8 GES-03 another driver has no vehicle; offline and signed out are refusals", async () => {
    driver = "drv-walid";
    expect((await value(port.vehicle())).vehicle).toBeNull();
    localStorage.setItem(OFFLINE_KEY, "1");
    expect(await port.vehicle()).toEqual({ ok: false, reason: "offline" });
    driver = null;
    expect(await port.vehicle()).toEqual({ ok: false, reason: "sessionEnded" });
  });
});
