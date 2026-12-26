import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// GH-600 (ruling H5, EX09, EX11, EX12): a company's invoices, statements, COD and contracts are for its admins; a `user` only creates, tracks and
// cancels orders.
// The one guard of those reads. RLS (0173) is the second line, not the only one; the contracts have none, as `/v1/me` reads their state for
// every member.

export interface CompanyMoneyPort {
  /** True when the actor is an active `admin` member of their company now (`core.app_money_company_id`, 0173). */
  isMoneyAdmin(actor: Actor): Promise<boolean>;
}

/** False for a merchant who is not an admin of the company; true for everyone else, whose scope is decided elsewhere. */
export const readsMoney = async (port: CompanyMoneyPort, actor: Actor): Promise<boolean> =>
  actor.role !== "merchant" || port.isMoneyAdmin(actor);

/** Called before anything else is read or checked, so the answer is the same whatever was asked for. */
export async function requireMoneyReader(port: CompanyMoneyPort, actor: Actor): Promise<void> {
  if (!(await readsMoney(port, actor))) throw new ApiError("ACCESS_DENIED");
}

/**
 * Ruling H5 (EX12): the company page and the team list are for the company's admins too. The pickup points are not: every member needs
 * them to order. Same check as the money, read from the database at each request.
 */
export async function requireCompanyAdmin(port: CompanyMoneyPort, actor: Actor): Promise<void> {
  if (!(await port.isMoneyAdmin(actor))) throw new ApiError("ACCESS_DENIED");
}

export class CompanyMoneyRepo implements CompanyMoneyPort {
  constructor(private readonly db: Db) {}

  isMoneyAdmin(actor: Actor): Promise<boolean> {
    return this.db.withActor(actor, async (tx) => {
      const r = await tx.execute(sql`select core.app_money_company_id() is not null as admin`);
      return (r.rows[0] as { admin: boolean }).admin;
    });
  }
}
