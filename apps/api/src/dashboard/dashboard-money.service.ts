import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { tunisMonth, type IndicatorsPort } from "../reports/indicators.service.ts";

export type DashboardMoneyOut = components["schemas"]["DashboardMoney"];

/** DR02: the contract's `x-roles` of getDashboardMoney. Checked here too, as the database checks nothing on a kept answer. */
const MONEY_ROLES: ReadonlySet<string> = new Set([
  "management",
  "operations",
  "accountant",
  "admin",
]);

/** A read older than this is no longer waited for: the database stops a statement after 10 s, but a dead connection never answers. */
const SHARED_READ_MS = 15_000;

/**
 * BO-01 (A01), GES-04: the figures of the indicators (A30) of the Tunis month, read at most once a minute by this process. They are
 * company totals, the same for the four roles, so one kept answer serves them all.
 */
export class DashboardMoneyService {
  private readonly indicators: Pick<IndicatorsPort, "read">;
  private readonly now: () => Date;
  private kept: DashboardMoneyOut | undefined;
  /** The reads are numbered: a slow one that ends after a newer one does not replace its figures. */
  private asked = 0;
  private keptRead = 0;
  private running: { month: string; at: number; figures: Promise<DashboardMoneyOut> } | undefined;

  constructor(deps: { indicators: Pick<IndicatorsPort, "read">; now?: () => Date }) {
    this.indicators = deps.indicators;
    this.now = deps.now ?? (() => new Date());
  }

  async get(actor: Actor): Promise<DashboardMoneyOut> {
    if (!MONEY_ROLES.has(actor.role)) throw new ApiError("ACCESS_DENIED");
    const at = this.now();
    const month = tunisMonth(at);
    if (this.kept?.month === month) {
      const age = at.getTime() - Date.parse(this.kept.read_at);
      if (age >= 0 && age < PROVISIONAL.dashboardMoneyKeptMs) return this.kept;
    }
    const shared = this.running;
    if (shared?.month === month && at.getTime() - shared.at < SHARED_READ_MS) {
      try {
        return await shared.figures;
      } catch (error) {
        // The database refused the account that reads (closed meanwhile), not this one.
        if (!(error instanceof ApiError && error.code === "ACCESS_DENIED")) throw error;
      }
    }
    const running = { month, at: at.getTime(), figures: this.read(actor, month, at.toISOString()) };
    this.running = running;
    try {
      return await running.figures;
    } finally {
      if (this.running === running) this.running = undefined;
    }
  }

  private async read(actor: Actor, month: string, at: string): Promise<DashboardMoneyOut> {
    const number = ++this.asked;
    const figures = await this.indicators.read(actor, { month: `${month}-01`, at });
    const money = {
      month,
      revenue_millimes: figures.revenue.total_millimes,
      cod_with_drivers_millimes: figures.cod.with_drivers_millimes,
      cod_to_pay_out_millimes: figures.cod.to_pay_out_millimes,
      read_at: at,
    };
    if (number > this.keptRead) {
      this.kept = money;
      this.keptRead = number;
    }
    return money;
  }
}
