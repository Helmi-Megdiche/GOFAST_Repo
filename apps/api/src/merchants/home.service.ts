import type { components } from "@fastgo/contract";
import type { Actor } from "../http/session.ts";
import { readsMoney, type CompanyMoneyPort } from "./company-money.ts";

// MER7 (PRO-04, PRO-05, P01): the figures of the merchant space home. Every definition is in `gestion.merchant_dashboard` (0079), which reads
// the company from the session.

export type MerchantDashboardOut = components["schemas"]["MerchantDashboard"];

export interface MerchantHomePort {
  figures(actor: Actor, at: Date): Promise<Omit<MerchantDashboardOut, "generated_at">>;
}

export class MerchantHomeService {
  private readonly now: () => Date;
  constructor(
    private readonly d: { port: MerchantHomePort; money: CompanyMoneyPort; now?: () => Date },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  async get(actor: Actor): Promise<MerchantDashboardOut> {
    const at = this.now();
    const money = await readsMoney(this.d.money, actor);
    const figures = await this.d.port.figures(actor, at);
    // GH-600: the COD figures are the admins'. A `user` keeps the parcel figures.
    return { generated_at: at.toISOString(), ...figures, cod: money ? figures.cod : null };
  }
}
