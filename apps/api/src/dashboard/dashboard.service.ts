import type { components } from "@fastgo/contract";
import type { Actor } from "../http/session.ts";

export type DashboardOut = components["schemas"]["Dashboard"];
export type DashboardPeriod = DashboardOut["period"];

export interface DashboardPort {
  /** `core.dashboard`: counts, drivers, to handle and orders at risk, for `period` at `at` (Tunis day bounds are computed in SQL). */
  read(actor: Actor, period: DashboardPeriod, at: Date): Promise<DashboardOut>;
}

/**
 * BO-01 (26d), read only. The guard has already checked the role (DR01) and the `period` value; this adds the API clock (RV-08) and the
 * default period. The money of the screen is DashboardMoneyService's.
 */
export class DashboardService {
  private readonly port: DashboardPort;
  private readonly now: () => Date;

  constructor(deps: { port: DashboardPort; now?: () => Date }) {
    this.port = deps.port;
    this.now = deps.now ?? (() => new Date());
  }

  get(actor: Actor, period: DashboardPeriod | undefined): Promise<DashboardOut> {
    return this.port.read(actor, period ?? "today", this.now());
  }
}
