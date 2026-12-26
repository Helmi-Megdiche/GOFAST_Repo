import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import type { IndicatorFigures, IndicatorsPort } from "../reports/indicators.service.ts";
import { DashboardService, type DashboardBody, type DashboardPort } from "./dashboard.service.ts";

// BO-01 (26d): what the service adds to the database's answer: the clock, the default period and the money block (DR02).

const body = (period: string): DashboardBody =>
  ({ period, generated_at: "2026-12-15T11:00:00.000Z" }) as unknown as DashboardBody;

const figures = {
  revenue: { total_millimes: -1_500 },
  cod: { to_pay_out_millimes: 108_501, with_drivers_millimes: 7_000, to_prepare_millimes: 1 },
} as unknown as IndicatorFigures;

function setup(clock = "2026-12-15T11:00:00.000Z") {
  const calls: { role: string; period: string; at: string }[] = [];
  const reads: { role: string; month: string; at: string }[] = [];
  const port: DashboardPort = {
    read: async (actor, period, at) => {
      calls.push({ role: actor.role, period, at: at.toISOString() });
      return { ...body(period), generated_at: at.toISOString() };
    },
  };
  const indicators: Pick<IndicatorsPort, "read"> = {
    read: async (actor, q) => {
      reads.push({ role: actor.role, ...q });
      return figures;
    },
  };
  // A clock that moves at every call: both reads must get the same instant.
  let ticks = 0;
  const now = () => new Date(Date.parse(clock) + ticks++);
  return { service: new DashboardService({ port, indicators, now }), calls, reads };
}
const as = (role: Actor["role"]): Actor => ({ userId: "u", accountId: "u", role });

describe("dashboard service", () => {
  it("BO-01: reads the period `today` when none is given, at the API clock", async () => {
    const { service, calls } = setup();
    await service.get(as("agent"), undefined);
    expect(calls).toEqual([{ role: "agent", period: "today", at: "2026-12-15T11:00:00.000Z" }]);
  });

  it("BO-01: passes the requested period on", async () => {
    const { service, calls } = setup();
    await service.get(as("agent"), "30d");
    expect(calls[0]?.period).toBe("30d");
  });

  it.each(["management", "operations", "admin"] as const)(
    "DR02 R708: %s gets the figures of the indicators of the month, read once at the same instant",
    async (role) => {
      const { service, reads } = setup();
      const out = await service.get(as(role), "7d");
      expect(out.money).toEqual({
        month: "2026-12",
        revenue_millimes: -1_500,
        cod_with_drivers_millimes: 7_000,
        cod_to_pay_out_millimes: 108_501,
      });
      expect(reads).toEqual([{ role, month: "2026-12-01", at: out.generated_at }]);
    },
  );

  it("GES-04: the month is the Tunis month, across midnight and the new year", async () => {
    const { service, reads } = setup("2026-12-31T23:30:00.000Z");
    const out = await service.get(as("management"), "today");
    expect(out.money?.month).toBe("2027-01");
    expect(reads[0]?.month).toBe("2027-01-01");
  });

  it.each(["agent", "logistics", "customer_service"] as const)(
    "DR02: %s gets no `money` key at all (absent, not zero), and the indicators are never read",
    async (role) => {
      const { service, reads } = setup();
      const out = await service.get(as(role), "today");
      expect("money" in out).toBe(false);
      expect(reads).toEqual([]);
    },
  );
});
