import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  change,
  currentMonth,
  fetchIndicators,
  formatNumber,
  isRunning,
  monthChoices,
  monthFault,
  reportPeriodOf,
} from "./indicators";

const respond = (status: number, body: unknown) => {
  const asked: string[] = [];
  const client = createApiClient({
    baseUrl: "http://api.test",
    fetch: async (request: Request) => {
      asked.push(request.url);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, asked };
};
const refusal = (name: string, reason: string) => ({
  error: { code: "VALIDATION_FAILED", message: "x", fields: [{ name, reason }], trace_id: "t" },
});

describe("GES-04 DR02 the months of screen A30", () => {
  it("GES-04 the current month is that of Tunis, not of UTC", () => {
    expect(currentMonth(new Date("2026-11-30T22:59:00Z"))).toBe("2026-11");
    expect(currentMonth(new Date("2026-11-30T23:00:00Z"))).toBe("2026-12");
  });
  it("GES-04 lists the current month and the 23 before it, newest first", () => {
    const months = monthChoices("2026-12", null);
    expect(months).toHaveLength(24);
    expect(months.slice(0, 2)).toEqual(["2026-12", "2026-11"]);
    expect(months.slice(11, 13)).toEqual(["2026-01", "2025-12"]);
    expect(months.at(-1)).toBe("2025-01");
  });
  it("GES-04 adds the month of the address only when it is older", () => {
    expect(monthChoices("2026-12", "2024-03").at(-1)).toBe("2024-03");
    expect(monthChoices("2026-12", "2024-03")).toHaveLength(25);
    expect(monthChoices("2026-12", "2026-03")).toHaveLength(24);
    expect(monthChoices("2026-12", "2027-03")).toHaveLength(24);
    expect(monthChoices("2026-12", "nope")).toHaveLength(24);
  });
  it("GES-04 refuses a bad or a future month of the address", () => {
    expect(monthFault("2026-12", "2026-12")).toBeNull();
    expect(monthFault("2020-01", "2026-12")).toBeNull();
    expect(monthFault("2027-01", "2026-12")).toBe("future");
    for (const bad of [
      "",
      "0000-01",
      "1999-12",
      "2026-13",
      "2026-00",
      "2026-1",
      "2026-12-01",
      "abc",
    ])
      expect(monthFault(bad, "2026-12")).toBe("invalid");
  });
  it("GES-04 the running month is the month of the answer's time", () => {
    expect(isRunning("2026-12", "2026-12-22T09:30:00Z")).toBe(true);
    expect(isRunning("2026-11", "2026-11-30T23:30:00Z")).toBe(false);
  });
  it("GES-04 the orders report of a month ends on its last day, or today while it runs", () => {
    expect(reportPeriodOf("2026-02", "2026-12-22")).toEqual({
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(reportPeriodOf("2028-02", "2028-03-01").to).toBe("2028-02-29");
    expect(reportPeriodOf("2026-12", "2026-12-22")).toEqual({
      from: "2026-12-01",
      to: "2026-12-22",
    });
  });
});

describe("GES-04 the change against the month before", () => {
  it("GES-04 is a whole percentage", () => {
    expect(change(114, 100)).toBe(14);
    expect(change(2, 3)).toBe(-33);
    expect(change(100, 100)).toBe(0);
    expect(change(-50, 100)).toBe(-150);
    expect(Object.is(change(999, 1000), 0)).toBe(true);
  });
  it("GES-04 does not exist when the month before is 0 or below", () => {
    expect(change(10, 0)).toBeNull();
    expect(change(0, 0)).toBeNull();
    expect(change(10, -5)).toBeNull();
  });
});

describe("GES-04 counts", () => {
  it("GES-04 in Arabic a count is grouped as an amount is, so it does not read as a decimal", () => {
    expect(formatNumber(1284, "ar")).toBe("1,284");
    expect(formatNumber(1284, "en")).toBe("1,284");
    expect(formatNumber(1284, "fr")).toMatch(/^1\s284$/);
  });
});

describe("GES-04 DR02 GET /v1/indicators", () => {
  it("GES-04 asks for the month and returns the answer", async () => {
    const { client, asked } = respond(200, { month: "2026-11" });
    expect(await fetchIndicators(client, "2026-11")).toEqual({
      status: "ok",
      indicators: { month: "2026-11" },
    });
    expect(asked[0]).toBe("http://api.test/v1/indicators?month=2026-11");
  });
  it("GES-04 names a refused month", async () => {
    for (const [reason, fault] of [
      ["future", "future"],
      ["invalid", "invalid"],
    ] as const) {
      const { client } = respond(400, refusal("month", reason));
      expect(await fetchIndicators(client, "2027-01")).toEqual({ status: "badMonth", fault });
    }
  });
  it("DR02 maps the failures", async () => {
    for (const [status, expected] of [
      [401, "unauthorized"],
      [403, "forbidden"],
      [500, "unavailable"],
    ] as const) {
      const { client } = respond(status, {});
      expect(await fetchIndicators(client, "2026-11")).toEqual({ status: expected });
    }
    const { client } = respond(400, refusal("other", "invalid"));
    expect(await fetchIndicators(client, "2026-11")).toEqual({ status: "unavailable" });
  });
});
