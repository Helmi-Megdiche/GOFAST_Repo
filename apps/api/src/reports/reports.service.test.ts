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

const make = () => {
  const calls: unknown[] = [];
  const port: ReportsPort = {
    read: async (_actor, q) => {
      calls.push(q);
      return counts;
    },
  };
  return { calls, service: new ReportsService({ port, now: () => NOW }) };
};

const refusal = async (from: string, to: string) => {
  const { service, calls } = make();
  const error = await service.ordersReport(actor, { from, to }).then(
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
});
