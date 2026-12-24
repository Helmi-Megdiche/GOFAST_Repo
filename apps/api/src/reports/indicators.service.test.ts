import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import {
  IndicatorsService,
  type BreakdownFigures,
  type IndicatorFigures,
  type IndicatorsPort,
} from "./indicators.service.ts";

const actor = { id: "a", role: "management" } as unknown as Actor;
const figures: IndicatorFigures = {
  volumes: { orders_created: 3, orders_delivered: 2 },
  revenue: {
    total_millimes: -500,
    order_invoices_millimes: 1000,
    monthly_billing_millimes: 2000,
    credit_notes_millimes: 3500,
  },
  previous: { month: "2026-11", orders_created: 1, orders_delivered: 1, revenue_millimes: 7000 },
  receivables: { total_millimes: 9, invoices: 1, overdue_millimes: 0, overdue_invoices: 0 },
  cod: {
    to_pay_out_millimes: 30,
    to_prepare_millimes: 10,
    to_transfer_millimes: 20,
    with_drivers_millimes: 40,
  },
};

const zeros = {
  orders_created: 0,
  orders_delivered: 0,
  revenue_millimes: 0,
  outcomes: { on_time: 0, late: 0, failed: 0, awaited: 0 },
};
const split: BreakdownFigures = {
  total: zeros,
  unassigned_credit_notes_millimes: 0,
  by_zone: [],
  by_service: [],
};

const make = (...times: string[]) => {
  const reads: unknown[] = [];
  let clockReads = 0;
  const port: IndicatorsPort = {
    read: async (_actor, q) => {
      reads.push(q);
      return figures;
    },
    breakdown: async (_actor, q) => {
      reads.push(q);
      return split;
    },
  };
  // A second read of the clock would give the next time of the list.
  const now = () => new Date(times[Math.min(clockReads++, times.length - 1)]!);
  return { reads, clockReads: () => clockReads, service: new IndicatorsService({ port, now }) };
};

const future = { code: "VALIDATION_FAILED", fields: [{ name: "month", reason: "future" }] };

describe("GES-04: the indicators service", () => {
  it("GES-04 RV-08: one reading of the clock dates both the read and the answer, the figures pass through", async () => {
    const { service, reads, clockReads } = make(
      "2026-12-15T11:00:00.000Z",
      "2027-03-01T00:00:00.000Z",
    );
    const out = await service.indicators(actor, "2026-12");
    expect(clockReads()).toBe(1);
    expect(reads).toEqual([{ month: "2026-12-01", at: "2026-12-15T11:00:00.000Z" }]);
    expect(out).toEqual({ month: "2026-12", generated_at: "2026-12-15T11:00:00.000Z", ...figures });
  });

  it("GES-04: the month turns at midnight in Tunis (23:00Z), not at midnight UTC", async () => {
    // 23:30Z on 31 December is already 00:30 on 1 January in Tunis.
    const january = make("2026-12-31T23:30:00.000Z");
    await january.service.indicators(actor, "2027-01");
    expect(january.reads).toHaveLength(1);

    for (const [now, month] of [
      ["2026-12-31T22:59:59.999Z", "2027-01"],
      ["2026-12-31T23:30:00.000Z", "2027-02"],
    ] as const) {
      const { service, reads } = make(now);
      await expect(service.indicators(actor, month)).rejects.toMatchObject(future);
      expect(reads).toEqual([]);
    }
  });

  it("GES-04: the current month and a past one are read", async () => {
    const { service, reads } = make("2026-12-15T11:00:00.000Z");
    await service.indicators(actor, "2026-12");
    await service.indicators(actor, "2025-01");
    expect(reads).toHaveLength(2);
  });

  it("QB1 RV-08: the breakdown follows the same month rule and reads the clock once", async () => {
    const { service, reads, clockReads } = make(
      "2026-12-31T23:30:00.000Z",
      "2027-03-01T00:00:00.000Z",
    );
    const out = await service.breakdown(actor, "2027-01");
    expect(clockReads()).toBe(1);
    expect(reads).toEqual([{ month: "2027-01-01", at: "2026-12-31T23:30:00.000Z" }]);
    expect(out).toEqual({ month: "2027-01", generated_at: "2026-12-31T23:30:00.000Z", ...split });

    const early = make("2026-12-31T22:59:59.999Z");
    await expect(early.service.breakdown(actor, "2027-01")).rejects.toMatchObject(future);
    expect(early.reads).toEqual([]);
  });
});
