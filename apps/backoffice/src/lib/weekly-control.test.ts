import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  checkRefusalOf,
  checkWeeklyControl,
  fetchWeeklyControl,
  lastEndedWeek,
  mondayOf,
  runningWeek,
  totalsOf,
  weekChoices,
  weekFault,
  weeksToCheck,
  type WeeklyControl,
} from "./weekly-control";

const respond = (status: number, body: unknown) => {
  const asked: { method: string; url: string }[] = [];
  const client = createApiClient({
    baseUrl: "http://api.test",
    fetch: async (request: Request) => {
      asked.push({ method: request.method, url: request.url });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, asked };
};
const refusal = (name: string, reason: string) => ({
  error: { code: "X", message: "x", fields: [{ name, reason }], trace_id: "t" },
});
const offline = () =>
  createApiClient({
    baseUrl: "http://api.test",
    fetch: async () => {
      throw new TypeError("offline");
    },
  });

describe("R706 the weeks of the weekly control", () => {
  it("R706 finds the Monday of each day of a week", () => {
    for (const day of ["2026-12-14", "2026-12-15", "2026-12-19", "2026-12-20"])
      expect(mondayOf(day)).toBe("2026-12-14");
    expect(mondayOf("2026-12-21")).toBe("2026-12-21");
    expect(mondayOf("2027-01-03")).toBe("2026-12-28");
  });
  it("R706 the last ended week changes on Monday 00:00 in Tunis, not in UTC", () => {
    // Sunday 23:59 then Monday 00:00 in Tunis (UTC+1).
    const sunday = new Date("2026-12-20T22:59:00Z");
    const monday = new Date("2026-12-20T23:00:00Z");
    expect([runningWeek(sunday), lastEndedWeek(sunday)]).toEqual(["2026-12-14", "2026-12-07"]);
    expect([runningWeek(monday), lastEndedWeek(monday)]).toEqual(["2026-12-21", "2026-12-14"]);
  });
  it("R706 crosses the year", () => {
    expect(lastEndedWeek(new Date("2027-01-03T22:59:00Z"))).toBe("2026-12-21");
    expect(lastEndedWeek(new Date("2027-01-03T23:00:00Z"))).toBe("2026-12-28");
  });
  it("R706 refuses a bad week of the address", () => {
    const running = "2026-12-21";
    expect(weekFault("2026-12-14", running)).toBeNull();
    expect(weekFault(running, running)).toBeNull();
    expect(weekFault("2026-12-15", running)).toBe("notMonday");
    expect(weekFault("2026-12-28", running)).toBe("future");
    for (const bad of ["", "abc", "2026-12", "2026-02-30", "1999-12-27"])
      expect(weekFault(bad, running)).toBe("invalid");
  });
  it("R706 lists the running week then the 26 ended ones, with their state", () => {
    const check = { by: { id: "u1", name: "Nadia B." }, at: "2026-12-15T09:00:00Z" };
    const recent = [
      { week_start: "2026-12-14", items: 3, check: null },
      { week_start: "2026-12-07", items: 2, check },
      { week_start: "2026-11-30", items: 0, check: null },
    ];
    const choices = weekChoices("2026-12-21", recent, null, true);
    expect(choices).toHaveLength(27);
    expect(choices.slice(0, 4)).toEqual([
      { week: "2026-12-21", state: "running" },
      { week: "2026-12-14", state: "toCheck" },
      { week: "2026-12-07", state: "checked" },
      { week: "2026-11-30", state: "plain" },
    ]);
    expect(choices.at(-1)!.week).toBe("2026-06-22");
  });
  it("R706 marks no week to check when the control is not required", () => {
    const check = { by: { id: "u1", name: "Nadia B." }, at: "2026-12-15T09:00:00Z" };
    const recent = [
      { week_start: "2026-12-14", items: 3, check: null },
      { week_start: "2026-12-07", items: 2, check },
    ];
    expect(weekChoices("2026-12-21", recent, null, false).slice(1, 3)).toEqual([
      { week: "2026-12-14", state: "plain" },
      { week: "2026-12-07", state: "checked" },
    ]);
  });
  it("R706 adds the week of the address only when it is older and good", () => {
    expect(weekChoices("2026-12-21", [], "2025-03-03", true).at(-1)!.week).toBe("2025-03-03");
    for (const address of ["2026-12-14", "2026-12-15", "2027-01-04", "abc"])
      expect(weekChoices("2026-12-21", [], address, true)).toHaveLength(27);
  });
  it("R706 T46 counts the weeks to check and names the oldest", () => {
    const check = { by: { id: "u1", name: "Nadia B." }, at: "2026-12-15T09:00:00Z" };
    expect(
      weeksToCheck([
        { week_start: "2026-12-14", items: 3, check: null },
        { week_start: "2026-12-07", items: 2, check },
        { week_start: "2026-11-30", items: 0, check: null },
        { week_start: "2026-11-23", items: 1, check: null },
      ]),
    ).toEqual({ count: 2, oldest: "2026-11-23" });
    expect(weeksToCheck([])).toEqual({ count: 0, oldest: null });
  });
  it("R706 adds shortages and surpluses apart, so that they never cancel out", () => {
    const control = {
      cash_gaps: [{ gap_millimes: -50 }, { gap_millimes: 50 }, { gap_millimes: 0 }],
      canceled_payments: [{ amount_millimes: 1000 }, { amount_millimes: 2500 }],
      credit_notes: [],
    } as unknown as WeeklyControl;
    expect(totalsOf(control)).toEqual({ short: 50, over: 50, canceled: 3500, creditNotes: 0 });
  });
});

describe("R706 the calls of the weekly control", () => {
  it("R706 reads the week of the path", async () => {
    const { client, asked } = respond(200, { week_start: "2026-12-14" });
    expect(await fetchWeeklyControl(client, "2026-12-14")).toEqual({
      status: "ok",
      control: { week_start: "2026-12-14" },
    });
    expect(asked).toEqual([
      { method: "GET", url: "http://api.test/v1/weekly-controls/2026-12-14" },
    ]);
  });
  it("R706 names a refused week, and the other failures", async () => {
    for (const [reason, fault] of [
      ["future", "future"],
      ["notMonday", "notMonday"],
      ["invalidFormat", "invalid"],
    ] as const)
      expect(
        await fetchWeeklyControl(respond(400, refusal("week", reason)).client, "2026-12-14"),
      ).toEqual({ status: "badWeek", fault });
    for (const [code, status] of [
      [401, "unauthorized"],
      [403, "forbidden"],
      [500, "unavailable"],
    ] as const)
      expect(await fetchWeeklyControl(respond(code, {}).client, "2026-12-14")).toEqual({ status });
    expect(await fetchWeeklyControl(offline(), "2026-12-14")).toEqual({ status: "unavailable" });
  });
  it("R706 marks a week with a POST that has no body", async () => {
    const mark = { by: { id: "u1", name: "Nadia B." }, at: "2026-12-22T10:00:00Z" };
    const { client, asked } = respond(200, mark);
    expect(await checkWeeklyControl(client, "2026-12-14")).toEqual({ status: "ok", item: mark });
    expect(asked).toEqual([
      { method: "POST", url: "http://api.test/v1/weekly-controls/2026-12-14/check" },
    ]);
  });
  it("R706 names why the mark was refused", async () => {
    expect(checkRefusalOf(403, {})).toBe("forbidden");
    expect(checkRefusalOf(422, refusal("week", "running"))).toBe("running");
    expect(checkRefusalOf(422, refusal("week", "openGaps"))).toBe("openGaps");
    expect(checkRefusalOf(400, refusal("week", "future"))).toBe("invalid");
    expect(checkRefusalOf(500, {})).toBeNull();
    expect(await checkWeeklyControl(offline(), "2026-12-14")).toEqual({ status: "unavailable" });
  });
});
