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

/**
 * BO-01 (A01), GES-04: the figures of the indicators (A30) of the Tunis month, read at most once a minute by this process. They are
 * company totals, the same for the four roles, so one kept answer serves them all.
 */
export class DashboardMoneyService {
  private readonly indicators: Pick<IndicatorsPort, "read">;
  private readonly now: () => Date;
  private kept: DashboardMoneyOut | undefined;
  private running: { month: string; figures: Promise<DashboardMoneyOut> } | undefined;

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
    if (this.running?.month === month) return this.running.figures;
    const running = { month, figures: this.read(actor, month, at.toISOString()) };
    this.running = running;
    try {
      return await running.figures;
    } finally {
      if (this.running === running) this.running = undefined;
    }
  }

  private async read(actor: Actor, month: string, at: string): Promise<DashboardMoneyOut> {
    const figures = await this.indicators.read(actor, { month: `${month}-01`, at });
    this.kept = {
      month,
      revenue_millimes: figures.revenue.total_millimes,
      cod_with_drivers_millimes: figures.cod.with_drivers_millimes,
      cod_to_pay_out_millimes: figures.cod.to_pay_out_millimes,
      read_at: at,
    };
    return this.kept;
  }
}
