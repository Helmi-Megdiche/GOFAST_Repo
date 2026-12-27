import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  changeOf,
  chartMax,
  fetchDashboard,
  fetchDashboardMoney,
  parsePeriod,
  percentOf,
  splitMinutes,
} from "./dashboard";

// 26d BO-01 DR01 DR02: the read of GET /v1/dashboard and the arithmetic of the screen (RV-13: no percentage comes from the API).
const answering = (status: number, body: unknown = {}) => {
  const seen: string[] = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.pathname}${url.search}`);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};

describe("parsePeriod", () => {
  it("keeps the three periods and falls back to today", () => {
    expect(parsePeriod("7d")).toBe("7d");
    expect(parsePeriod("30d")).toBe("30d");
    expect(parsePeriod("today")).toBe("today");
    expect(parsePeriod(null)).toBe("today");
    expect(parsePeriod("90d")).toBe("today");
  });
});

describe("fetchDashboard", () => {
  it("sends the period and returns the dashboard", async () => {
    const { client, seen } = answering(200, { period: "7d" });
    expect(await fetchDashboard(client, "7d")).toEqual({
      status: "ok",
      dashboard: { period: "7d" },
    });
    expect(seen).toEqual(["GET /v1/dashboard?period=7d"]);
  });
  it("maps 401, 403 and the rest", async () => {
    expect(await fetchDashboard(answering(401).client, "today")).toEqual({
      status: "unauthorized",
    });
    expect(await fetchDashboard(answering(403).client, "today")).toEqual({ status: "forbidden" });
    expect(await fetchDashboard(answering(500).client, "today")).toEqual({ status: "unavailable" });
  });
  it("a cut is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: () => Promise.reject(new TypeError("cut")),
    });
    expect(await fetchDashboard(client, "today")).toEqual({ status: "unavailable" });
  });
});

describe("fetchDashboardMoney", () => {
  it("BO-01: reads the money's own route, and maps a refusal", async () => {
    const { client, seen } = answering(200, { month: "2026-12" });
    expect(await fetchDashboardMoney(client)).toEqual({
      status: "ok",
      money: { month: "2026-12" },
    });
    expect(seen).toEqual(["GET /v1/dashboard/money"]);
    expect(await fetchDashboardMoney(answering(403).client)).toEqual({ status: "forbidden" });
    expect(await fetchDashboardMoney(answering(500).client)).toEqual({ status: "unavailable" });
  });
});

describe("percentOf", () => {
  it("rounds, and is null without a whole", () => {
    expect(percentOf(91, 100)).toBe(91);
    expect(percentOf(2, 3)).toBe(67);
    expect(percentOf(0, 5)).toBe(0);
    expect(percentOf(0, 0)).toBeNull();
  });
});

describe("changeOf", () => {
  it("is signed, and null when the previous period is empty", () => {
    expect(changeOf(112, 100)).toBe("+12");
    expect(changeOf(92, 100)).toBe("-8");
    expect(changeOf(100, 100)).toBe("0");
    expect(changeOf(5, 0)).toBeNull();
  });
});

describe("splitMinutes", () => {
  it("splits the absolute value", () => {
    expect(splitMinutes(-8)).toEqual({ hours: 0, minutes: 8 });
    expect(splitMinutes(75)).toEqual({ hours: 1, minutes: 15 });
    expect(splitMinutes(-120)).toEqual({ hours: 2, minutes: 0 });
  });
});

describe("chartMax", () => {
  it("is the tallest bar, at least 1, and ignores future hours", () => {
    const hours = [
      { hour: 0, current: 3, last_week: 7 },
      { hour: 1, current: null, last_week: null },
    ];
    expect(chartMax(hours)).toBe(7);
    expect(chartMax([{ hour: 0, current: 0, last_week: 0 }])).toBe(1);
  });
});
