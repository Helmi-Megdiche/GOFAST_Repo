import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { requireMoneyReader, type CompanyMoneyPort } from "./company-money.ts";

// MER1 (PRO-01, CMD-05, R104): the contracts of the merchants. Operations or admin prepares one, operations approves it (admin cannot), the previous
// approved contract of the company ends in the same transaction. The rules that need the rows (the company, the state, the end of the previous
// one) are the definers' of migration 0068, under their locks (RV-22: this class refuses what the input alone decides; the definers stay the net).

export type ContractOut = components["schemas"]["Contract"];
export type ContractCreateIn = components["schemas"]["ContractCreate"];
export type ContractListOut = components["schemas"]["ContractList"];
export type ContractStatusOut = components["schemas"]["ContractStatus"];

export type ContractListQuery = {
  status?: ContractStatusOut[];
  companyId?: string;
  cursor?: string;
  limit: number;
};

export interface ContractsPort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(actor: Actor, q: ContractListQuery): Promise<ContractListOut | "badCursor">;
  create(actor: Actor, at: Date, body: ContractCreateIn): Promise<ContractOut>;
  approve(actor: Actor, at: Date, id: string): Promise<ContractOut>;
}

export class ContractsService {
  private readonly now: () => Date;
  constructor(
    private readonly d: { port: ContractsPort; admins: CompanyMoneyPort; now?: () => Date },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor, q: ContractListQuery): Promise<ContractListOut> {
    // H5: the terms are for the company's admins. The RLS still shows them to every member, as `/v1/me` reads the contract state under it.
    await requireMoneyReader(this.d.admins, actor);
    // `company_id` is a staff filter: a merchant who sends it (even its own company) is refused.
    if (q.companyId !== undefined && actor.role === "merchant")
      throw new ApiError("VALIDATION_FAILED", [{ name: "company_id", reason: "staffOnly" }]);
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  /** S3: the limit is a bigint, a JSON number beyond 2^53 is refused (400) before the database is called. */
  create(actor: Actor, body: ContractCreateIn): Promise<ContractOut> {
    if (!Number.isSafeInteger(body.credit_limit_millimes) || body.credit_limit_millimes < 0)
      throw new ApiError("VALIDATION_FAILED", [
        { name: "credit_limit_millimes", reason: "invalid" },
      ]);
    if (
      !Number.isInteger(body.payment_terms_days) ||
      body.payment_terms_days < 0 ||
      body.payment_terms_days > 365
    )
      throw new ApiError("VALIDATION_FAILED", [{ name: "payment_terms_days", reason: "invalid" }]);
    return this.d.port.create(actor, this.now(), body);
  }

  approve(actor: Actor, id: string): Promise<ContractOut> {
    return this.d.port.approve(actor, this.now(), id);
  }
}
