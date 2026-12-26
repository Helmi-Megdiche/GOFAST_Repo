import type { components } from "@fastgo/contract";
import type { Actor } from "../http/session.ts";
import { tunisMonth, type IndicatorsPort } from "../reports/indicators.service.ts";

export type DashboardOut = components["schemas"]["Dashboard"];
export type DashboardPeriod = DashboardOut["period"];
/** What the database gives: everything but `money`, which the API adds for its roles (DR02). */
export type DashboardBody = Omit<DashboardOut, "money">;

export interface DashboardPort {
  /** `core.dashboard`: counts, drivers, to handle and orders at risk, for `period` at `at` (Tunis day bounds are computed in SQL). */
  read(actor: Actor, period: DashboardPeriod, at: Date): Promise<DashboardBody>;
}

/** DR02: the financial figures are for management, operations and admin on this route (the contract's `x-roles` of `money`). */
const MONEY_ROLES: ReadonlySet<string> = new Set(["management", "operations", "admin"]);

/**
 * BO-01 (26d), read only. The guard has already checked the role (DR01) and the `period` value; this adds the API clock (RV-08), the
 * default period and the money block: the figures of the indicators (GES-04, A30) of the Tunis month, read at the same instant as the
 * rest. They do not follow `period`. Other roles never read them (DR02).
 */
export class DashboardService {
  private readonly port: DashboardPort;
  private readonly indicators: Pick<IndicatorsPort, "read">;
  private readonly now: () => Date;

  constructor(deps: {
    port: DashboardPort;
    indicators: Pick<IndicatorsPort, "read">;
    now?: () => Date;
  }) {
    this.port = deps.port;
    this.indicators = deps.indicators;
    this.now = deps.now ?? (() => new Date());
  }

  async get(actor: Actor, period: DashboardPeriod | undefined): Promise<DashboardOut> {
    const at = this.now();
    const dashboard = this.port.read(actor, period ?? "today", at);
    if (!MONEY_ROLES.has(actor.role)) return dashboard;
    const month = tunisMonth(at);
    const [body, figures] = await Promise.all([
      dashboard,
      this.indicators.read(actor, { month: `${month}-01`, at: at.toISOString() }),
    ]);
    return {
      ...body,
      money: {
        month,
        revenue_millimes: figures.revenue.total_millimes,
        cod_with_drivers_millimes: figures.cod.with_drivers_millimes,
        cod_to_pay_out_millimes: figures.cod.to_pay_out_millimes,
      },
    };
  }
}
