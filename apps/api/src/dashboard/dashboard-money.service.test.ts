import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { IndicatorFigures, IndicatorsPort } from "../reports/indicators.service.ts";
import { DashboardMoneyService } from "./dashboard-money.service.ts";

// BO-01, GES-04: the money of the dashboard, read at most once a minute (DR02).

const figures = (revenue: number) =>
  ({
    revenue: { total_millimes: revenue },
    cod: { to_pay_out_millimes: 108_501, with_drivers_millimes: 7_000, to_prepare_millimes: 1 },
  }) as unknown as IndicatorFigures;

/** Each read waits for `answer` or `fail`; with `auto` it answers at once, with revenue -1500, -1499, ... */
function setup({ auto = true, clock = "2026-12-15T11:00:00.000Z" } = {}) {
  const reads: { role: string; month: string; at: string }[] = [];
  const waiting: { resolve: (f: IndicatorFigures) => void; reject: (e: Error) => void }[] = [];
  const indicators: Pick<IndicatorsPort, "read"> = {
    read: (actor, q) => {
      reads.push({ role: actor.role, ...q });
      if (auto) return Promise.resolve(figures(-1_501 + reads.length));
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
  };
  let time = Date.parse(clock);
  const service = new DashboardMoneyService({ indicators, now: () => new Date(time) });
  const move = (ms: number) => (time += ms);
  return { service, reads, waiting, move };
}
const as = (role: Actor["role"]): Actor => ({ userId: "u", accountId: "u", role });
const boss = as("management");

describe("dashboard money service", () => {
  it.each(["management", "operations", "accountant", "admin"] as const)(
    "DR02 R708: %s gets the figures of the indicators of the Tunis month, with the instant of the read",
    async (role) => {
      const { service, reads } = setup();
      expect(await service.get(as(role))).toEqual({
        month: "2026-12",
        revenue_millimes: -1_500,
        cod_with_drivers_millimes: 7_000,
        cod_to_pay_out_millimes: 108_501,
        read_at: "2026-12-15T11:00:00.000Z",
      });
      expect(reads).toEqual([{ role, month: "2026-12-01", at: "2026-12-15T11:00:00.000Z" }]);
    },
  );

  it("BO-01: serves the kept figures for less than 60 s, then reads again", async () => {
    const { service, reads, move } = setup();
    const first = await service.get(boss);
    move(59_999);
    expect(await service.get(as("accountant"))).toEqual(first);
    expect(reads).toHaveLength(1);
    move(1);
    expect((await service.get(boss)).read_at).toBe("2026-12-15T11:01:00.000Z");
    expect(reads).toHaveLength(2);
  });

  it("BO-01: figures read after the clock's time are not served", async () => {
    const { service, reads, move } = setup();
    await service.get(boss);
    move(-1);
    await service.get(boss);
    await service.get(boss);
    expect(reads).toHaveLength(2);
  });

  it("GES-04: a new Tunis month is read again, within the minute", async () => {
    const { service, reads, move } = setup({ clock: "2026-12-31T22:59:30.000Z" });
    expect((await service.get(boss)).month).toBe("2026-12");
    move(40_000);
    expect((await service.get(boss)).month).toBe("2027-01");
    expect(reads[1]?.month).toBe("2027-01-01");
  });

  it("BO-01: calls that arrive while a read runs share it", async () => {
    const { service, reads, waiting } = setup({ auto: false });
    const both = Promise.all([service.get(boss), service.get(as("admin"))]);
    expect(reads).toHaveLength(1);
    waiting[0]!.resolve(figures(5));
    const [a, b] = await both;
    expect(a).toEqual(b);
    expect(a.revenue_millimes).toBe(5);
  });

  it("GES-04: a call of the new month does not share the read of the old one", async () => {
    const { service, reads, waiting, move } = setup({
      auto: false,
      clock: "2026-12-31T22:59:30.000Z",
    });
    const old = service.get(boss);
    move(40_000);
    const next = service.get(boss);
    expect(reads.map((r) => r.month)).toEqual(["2026-12-01", "2027-01-01"]);
    waiting[0]!.resolve(figures(1));
    waiting[1]!.resolve(figures(2));
    expect([(await old).month, (await next).month]).toEqual(["2026-12", "2027-01"]);
  });

  it("BO-01: a failed read gives everyone waiting the error, and is not kept", async () => {
    const { service, reads, waiting } = setup({ auto: false });
    const both = Promise.allSettled([service.get(boss), service.get(boss)]);
    const down = new Error("down");
    waiting[0]!.reject(down);
    expect(await both).toEqual([
      { status: "rejected", reason: down },
      { status: "rejected", reason: down },
    ]);
    const next = service.get(boss);
    expect(reads).toHaveLength(2);
    waiting[1]!.resolve(figures(5));
    expect((await next).revenue_millimes).toBe(5);
  });

  it("BO-01: a read that never ends holds nobody for more than 15 s", async () => {
    const { service, reads, waiting, move } = setup({ auto: false });
    void service.get(boss);
    move(14_999);
    void service.get(boss);
    expect(reads).toHaveLength(1);
    move(1);
    const next = service.get(boss);
    expect(reads).toHaveLength(2);
    waiting[1]!.resolve(figures(5));
    expect((await next).revenue_millimes).toBe(5);
  });

  it("BO-01: an old read that ends late does not replace newer figures", async () => {
    const { service, reads, waiting, move } = setup({ auto: false });
    const slow = service.get(boss);
    move(15_000);
    const next = service.get(boss);
    waiting[1]!.resolve(figures(5));
    await next;
    waiting[0]!.resolve(figures(1));
    expect((await slow).revenue_millimes).toBe(1);
    expect((await service.get(boss)).revenue_millimes).toBe(5);
    expect(reads).toHaveLength(2);
  });

  it("DR02: a refusal is the reader's own, those who waited with them read for themselves", async () => {
    const { service, reads, waiting } = setup({ auto: false });
    const closed = service.get(boss);
    const valid = service.get(as("admin"));
    waiting[0]!.reject(new ApiError("ACCESS_DENIED"));
    await expect(closed).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await vi.waitFor(() => expect(reads.map((r) => r.role)).toEqual(["management", "admin"]));
    waiting[1]!.resolve(figures(5));
    expect((await valid).revenue_millimes).toBe(5);
  });

  it.each(["agent", "logistics", "customer_service", "cashier"] as const)(
    "DR02: %s is refused, also when figures are kept",
    async (role) => {
      const { service, reads } = setup();
      await service.get(boss);
      await expect(service.get(as(role))).rejects.toMatchObject({ code: "ACCESS_DENIED" });
      expect(reads).toHaveLength(1);
    },
  );
});
