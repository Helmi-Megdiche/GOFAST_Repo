import type { components } from "@fastgo/contract";
import type { Actor } from "../http/session.ts";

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
 * default period and the money block. Invoices, cash sessions and COD payouts do not exist yet: its three values are null.
 */
export class DashboardService {
  private readonly port: DashboardPort;
  private readonly now: () => Date;

  constructor(deps: { port: DashboardPort; now?: () => Date }) {
    this.port = deps.port;
    this.now = deps.now ?? (() => new Date());
  }

  async get(actor: Actor, period: DashboardPeriod | undefined): Promise<DashboardOut> {
    const body = await this.port.read(actor, period ?? "today", this.now());
    if (!MONEY_ROLES.has(actor.role)) return body;
    return {
      ...body,
      money: {
        invoiced_millimes: null,
        cash_with_drivers_millimes: null,
        cod_to_pay_out_millimes: null,
      },
    };
  }
}
