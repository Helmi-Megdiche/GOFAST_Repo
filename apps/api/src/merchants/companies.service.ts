import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { check } from "../me/me.service.ts";
import { type CompanyIdentityIn, identityErrors } from "./company-identity.ts";
import { type CompanyMoneyPort, requireCompanyAdmin } from "./company-money.ts";

// MER9 (BO-10, DR12, PRO-01): the merchant companies as the back-office reads them. What a caller may see is the RLS of `core.companies`
// (0001); this class shapes the search and refuses what the input alone decides (RV-22).

export type CompanyOut = components["schemas"]["Company"];
export type CompanyListOut = components["schemas"]["CompanyList"];
export type CompanyStatusOut = components["schemas"]["CompanyStatus"];

export type CompanyListIn = {
  q?: string;
  status?: CompanyStatusOut;
  cursor?: string;
  limit: number;
};

export type CompanyListQuery = Omit<CompanyListIn, "q"> & {
  /** LIKE patterns, already escaped (`\` is the escape character): a part of the legal name, or the start of the tax number. */
  search?: { name: string; taxNumber: string };
};

export interface CompaniesPort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(actor: Actor, q: CompanyListQuery): Promise<CompanyListOut | "badCursor">;
  /** null when the caller may not see it or it does not exist. */
  get(actor: Actor, id: string): Promise<CompanyOut | null>;
  /** WA2: the database checks who asks, and writes the audit line. */
  setIdentity(actor: Actor, id: string, body: CompanyIdentityIn, at: Date): Promise<CompanyOut>;
}

const invalid = (name: string): ApiError =>
  new ApiError("VALIDATION_FAILED", [{ name, reason: "invalid" }]);

export class CompaniesService {
  constructor(
    private readonly d: { port: CompaniesPort; admins: CompanyMoneyPort; now?: () => Date },
  ) {}

  async list(actor: Actor, { q, ...rest }: CompanyListIn): Promise<CompanyListOut> {
    const text = q?.trim() ?? "";
    // PostgreSQL refuses NUL in a text value.
    if (text.includes("\0")) throw invalid("q");
    const escaped = text.replace(/[\\%_]/g, (c) => `\\${c}`);
    const page = await this.d.port.list(actor, {
      ...rest,
      search: text ? { name: `%${escaped}%`, taxNumber: `${escaped}%` } : undefined,
    });
    if (page === "badCursor") throw invalid("cursor");
    return page;
  }

  async get(actor: Actor, id: string): Promise<CompanyOut> {
    const company = await this.d.port.get(actor, id);
    if (!company) throw new ApiError("NOT_FOUND");
    return company;
  }

  /** PRO-01: a merchant's `accountId` is its company (`toActor`); its admins only (H5). */
  async mine(actor: Actor): Promise<CompanyOut> {
    await requireCompanyAdmin(this.d.admins, actor);
    return this.get(actor, actor.accountId);
  }

  /** WA2 (PRO-01, FIN-01): the next invoice carries the new values, an issued one keeps its own (R602). */
  async changeMine(actor: Actor, body: CompanyIdentityIn): Promise<CompanyOut> {
    await requireCompanyAdmin(this.d.admins, actor);
    check(identityErrors(body));
    return this.d.port.setIdentity(actor, actor.accountId, body, this.d.now?.() ?? new Date());
  }
}
