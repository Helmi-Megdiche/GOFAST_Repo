import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { ReportsService, type ReportsPort } from "./reports.service.ts";

const actor = { id: "a", role: "management" } as unknown as Actor;
const NOW = new Date("2026-12-15T11:00:00.000Z");
const counts = {
  total: 3,
  by_status: [
    { status: "delivered" as const, orders: 2 },
    { status: "received" as const, orders: 1 },
  ],
  by_service: [{ service: "standard" as const, orders: 3 }],
  by_zone: [],
  by_customer: [],
  other_customers: { customers: 0, orders: 0 },
};

const none = { orders: 0, on_time: 0, late: 0, awaited: 0 };
const some = { orders: 2, on_time: 1, late: 1, awaited: 0 };
const driverCounts = {
  total: {
    missions: 0,
    succeeded: 0,
    deliveries: 0,
    deliveries_timed: 0,
    deliveries_on_time: 0,
    deliveries_claimed: 0,
  },
  by_driver: [],
};
const delayCounts = {
  total: some,
  by_service: [{ service: "standard" as const, ...some }],
  by_zone: [],
};

const missions = {
  missions: 1,
  succeeded: 0,
  failed: 1,
  recipient_absent: 1,
  phone_unreachable: 0,
  recipient_refused: 0,
  address_incorrect: 0,
  other: 0,
  lost: 0,
};
const resultCounts = {
  missions: { total: missions, by_zone: [], by_driver: [] },
  orders: { total: { orders: 1, delivered: 1, failed: 0, awaited: 0 }, by_zone: [] },
};

const make = () => {
  const calls: unknown[] = [];
  const port: ReportsPort = {
    orders: async (_actor, q) => {
      calls.push(q);
      return counts;
    },
    drivers: async (_actor, q) => {
      calls.push(q);
      return driverCounts;
    },
    delays: async (_actor, q) => {
      calls.push(q);
      return delayCounts;
    },
    results: async (_actor, q) => {
      calls.push(q);
      return resultCounts;
    },
  };
  return { calls, service: new ReportsService({ port, now: () => NOW }) };
};

const refusal = async (
  from: string,
  to: string,
  report: "ordersReport" | "driversReport" | "delaysReport" | "resultsReport" = "ordersReport",
) => {
  const { service, calls } = make();
  const error = await service[report](actor, { from, to }).then(
    () => null,
    (e: { code: string; fields: unknown }) => e,
  );
  expect(calls).toEqual([]);
  return { code: error?.code, fields: error?.fields };
};

describe("BO-17: the orders report service", () => {
  it("BO-17 RV-14: every state and every offer is listed in the contract order, zero included", async () => {
    const { service, calls } = make();
    const out = await service.ordersReport(actor, { from: "2026-12-01", to: "2026-12-15" });
    expect(out.by_status.map((r) => [r.status, r.orders])).toEqual([
      ["received", 1],
      ["confirmed", 0],
      ["assigned", 0],
      ["pickup_failed", 0],
      ["picked_up", 0],
      ["in_transit", 0],
      ["delivered", 2],
      ["partially_delivered", 0],
      ["returned", 0],
      ["lost", 0],
      ["canceled", 0],
    ]);
    expect(out.by_service).toEqual([
      { service: "express", orders: 0 },
      { service: "standard", orders: 3 },
      { service: "scheduled", orders: 0 },
    ]);
    expect(out).toMatchObject({
      from: "2026-12-01",
      to: "2026-12-15",
      generated_at: NOW.toISOString(),
      total: 3,
    });
    expect(calls).toEqual([
      { from: "2026-12-01", to: "2026-12-15", customers: PROVISIONAL.reportCustomers },
    ]);
  });

  it("BO-17: a period of 366 days is read, 367 is tooLong on `to`", async () => {
    const { service } = make();
    await service.ordersReport(actor, { from: "2028-01-01", to: "2028-12-31" });
    expect(await refusal("2026-01-01", "2027-01-02")).toEqual({
      code: "VALIDATION_FAILED",
      fields: [{ name: "to", reason: "tooLong" }],
    });
  });

  it("BO-17: `to` before `from` and a day that does not exist are refused, nothing read", async () => {
    const invalid = (name: string) => ({
      code: "VALIDATION_FAILED",
      fields: [{ name, reason: "invalid" }],
    });
    expect(await refusal("2026-12-02", "2026-12-01")).toEqual(invalid("to"));
    expect(await refusal("2026-02-30", "2026-12-01")).toEqual(invalid("from"));
    expect(await refusal("2026-02-01", "2026-02-30")).toEqual(invalid("to"));
  });

  it("BO-17: the drivers, delays and results reports refuse the same periods, nothing read", async () => {
    for (const report of ["driversReport", "delaysReport", "resultsReport"] as const) {
      for (const [from, to, name, reason] of [
        ["2026-02-30", "2026-12-01", "from", "invalid"],
        ["2026-12-02", "2026-12-01", "to", "invalid"],
        ["2026-01-01", "2027-01-02", "to", "tooLong"],
      ] as const)
        expect(await refusal(from, to, report), report).toEqual({
          code: "VALIDATION_FAILED",
          fields: [{ name, reason }],
        });
    }
  });

  it("BO-17 RV-08: the instant given to the database is `generated_at`, the clock read once", async () => {
    let reads = 0;
    const asked: string[] = [];
    const port = {
      drivers: async (_a: Actor, q: { at: string }) => (asked.push(q.at), driverCounts),
      delays: async (_a: Actor, q: { at: string }) => (asked.push(q.at), delayCounts),
      results: async (_a: Actor, q: { at: string }) => (asked.push(q.at), resultCounts),
    } as unknown as ReportsPort;
    const service = new ReportsService({
      port,
      now: () => new Date(NOW.getTime() + 1000 * reads++),
    });
    const period = { from: "2026-12-01", to: "2026-12-15" };
    const drivers = await service.driversReport(actor, period);
    const delays = await service.delaysReport(actor, period);
    const results = await service.resultsReport(actor, period);
    expect(asked).toEqual([drivers.generated_at, delays.generated_at, results.generated_at]);
    expect(reads).toBe(3);
    expect(drivers).toEqual({ ...period, generated_at: NOW.toISOString(), ...driverCounts });
    expect(results).toMatchObject({ ...period, ...resultCounts });
  });

  it("BO-17 T31: every offer is listed in the delays report, zero included", async () => {
    const { service } = make();
    const out = await service.delaysReport(actor, { from: "2026-12-01", to: "2026-12-15" });
    expect(out.by_service).toEqual([
      { service: "express", ...none },
      { service: "standard", ...some },
      { service: "scheduled", ...none },
    ]);
  });
});
