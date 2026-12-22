import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// MER9 (FIN-08, R707, D10, DR30): the COD still to pay out for one Tuesday. The figures are the definer's of migration 0077; this class
// refuses what the input alone decides (RV-22) and gives the instant of the read, which decides the current month (RV-08).

export type CodBalanceOut = components["schemas"]["CodBalance"];

export type CodBalanceQuery = {
  payoutOn: string;
  companyId?: string;
  cursor?: string;
  limit: number;
};

export interface CodBalancePort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  get(actor: Actor, at: Date, q: CodBalanceQuery): Promise<CodBalanceOut | "badCursor">;
}

const refused = (name: string, reason: string): ApiError =>
  new ApiError("VALIDATION_FAILED", [{ name, reason }]);

export class CodBalanceService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: CodBalancePort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  /** A Tuesday to come is allowed (unlike createCodPayout): it gives what is known so far. */
  async get(actor: Actor, q: CodBalanceQuery): Promise<CodBalanceOut> {
    if (!isStorableTimestamp(`${q.payoutOn}T00:00:00Z`)) throw refused("payout_on", "invalid");
    if (new Date(`${q.payoutOn}T00:00:00Z`).getUTCDay() !== 2)
      throw refused("payout_on", "notTuesday");
    const balance = await this.d.port.get(actor, this.now(), q);
    if (balance === "badCursor") throw refused("cursor", "invalid");
    return balance;
  }
}
