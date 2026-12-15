import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import { DashboardService, type DashboardBody, type DashboardPort } from "./dashboard.service.ts";

// BO-01 (26d): what the service adds to the database's answer: the clock, the default period and the money block (DR02).

const body = (period: string): DashboardBody =>
  ({ period, generated_at: "2026-12-15T11:00:00.000Z" }) as unknown as DashboardBody;

function setup() {
  const calls: { role: string; period: string; at: string }[] = [];
  const port: DashboardPort = {
    read: async (actor, period, at) => {
      calls.push({ role: actor.role, period, at: at.toISOString() });
      return body(period);
    },
  };
  const service = new DashboardService({ port, now: () => new Date("2026-12-15T11:00:00.000Z") });
  return { service, calls };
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
    "DR02: %s gets the money block, every value null until invoices and cash exist",
    async (role) => {
      const { service } = setup();
      const out = await service.get(as(role), "today");
      expect(out.money).toEqual({
        invoiced_millimes: null,
        cash_with_drivers_millimes: null,
        cod_to_pay_out_millimes: null,
      });
    },
  );

  it.each(["agent", "logistics", "customer_service"] as const)(
    "DR02: %s gets no `money` key at all (absent, not zero)",
    async (role) => {
      const { service } = setup();
      const out = await service.get(as(role), "today");
      expect("money" in out).toBe(false);
    },
  );
});
