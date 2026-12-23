import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import {
  WeeklyControlService,
  type WeeklyControlFigures,
  type WeeklyControlPort,
} from "./weekly-control.service.ts";

const actor = { id: "a", role: "management" } as unknown as Actor;
const figures = {
  week_start: "2026-12-14",
  week_end: "2026-12-20",
  ended: true,
  active_accountants: 1,
  required: true,
  check: null,
  cash_gaps: [],
  canceled_payments: [],
  credit_notes: [],
  recent_weeks: [],
} satisfies WeeklyControlFigures;
const mark = { by: { id: "a", name: "Fake" }, at: "2026-12-22T11:00:00.000Z" };

const make = (...times: string[]) => {
  const reads: unknown[] = [];
  const checks: unknown[] = [];
  let clockReads = 0;
  const port: WeeklyControlPort = {
    read: async (_actor, q) => {
      reads.push(q);
      return figures;
    },
    check: async (_actor, q) => {
      checks.push(q);
      return mark;
    },
  };
  // A second read of the clock would give the next time of the list.
  const now = () => new Date(times[Math.min(clockReads++, times.length - 1)]!);
  return {
    reads,
    checks,
    clockReads: () => clockReads,
    service: new WeeklyControlService({ port, now }),
  };
};

const bad = (reason: string) => ({
  code: "VALIDATION_FAILED",
  fields: [{ name: "week", reason }],
});
const running = { code: "RULE_REFUSED", fields: [{ name: "week", reason: "running" }] };
// Tuesday 22 December 2026, 11:00Z: the running week began on Monday 21.
const NOW = "2026-12-22T11:00:00.000Z";

describe("T46 R706: the weekly control service", () => {
  it("T46 R706 RV-08: one reading of the clock dates both the read and the answer, the figures pass through", async () => {
    const { service, reads, clockReads } = make(NOW, "2027-03-01T00:00:00.000Z");
    const out = await service.week(actor, "2026-12-14");
    expect(clockReads()).toBe(1);
    expect(reads).toEqual([{ week: "2026-12-14", at: NOW }]);
    expect(out).toEqual({ ...figures, generated_at: NOW });
  });

  it("T46 R706 RV-22: a day that does not exist, one that is not a Monday and a week that has not started are 400 before the database", async () => {
    for (const [week, reason] of [
      ["2026-02-30", "invalid"],
      ["not-a-day", "invalid"],
      ["2026-12-15", "notMonday"],
      ["2026-12-20", "notMonday"],
      ["2026-12-28", "future"],
    ] as const) {
      const { service, reads, checks } = make(NOW);
      await expect(service.week(actor, week), week).rejects.toMatchObject(bad(reason));
      await expect(service.check(actor, week), week).rejects.toMatchObject(bad(reason));
      expect([reads, checks]).toEqual([[], []]);
    }
  });

  it("T46 R706: the running week is read, and refused for the check", async () => {
    const { service, reads, checks } = make(NOW);
    await service.week(actor, "2026-12-21");
    expect(reads).toHaveLength(1);
    await expect(service.check(actor, "2026-12-21")).rejects.toMatchObject(running);
    expect(checks).toEqual([]);
  });

  it("T46 R706: the week turns at Monday midnight in Tunis (23:00Z on Sunday)", async () => {
    const before = make("2026-12-20T22:59:59.999Z");
    await expect(before.service.week(actor, "2026-12-21")).rejects.toMatchObject(bad("future"));
    await expect(before.service.check(actor, "2026-12-14")).rejects.toMatchObject(running);
    const after = make("2026-12-20T23:00:00.000Z");
    await after.service.week(actor, "2026-12-21");
    await after.service.check(actor, "2026-12-14");
    expect(after.checks).toEqual([{ week: "2026-12-14", at: "2026-12-20T23:00:00.000Z" }]);
  });

  it("T46 R706: the check of an ended week reads the clock once and answers the mark", async () => {
    const { service, checks, clockReads } = make(NOW, "2027-03-01T00:00:00.000Z");
    expect(await service.check(actor, "2026-12-14")).toEqual(mark);
    expect(clockReads()).toBe(1);
    expect(checks).toEqual([{ week: "2026-12-14", at: NOW }]);
  });
});
