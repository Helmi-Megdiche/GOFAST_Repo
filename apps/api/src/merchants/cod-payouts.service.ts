import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import { pdfFile, type Lang, type PdfFile } from "../invoices/documents.service.ts";
import { codPayoutModel } from "./cod-payout-document.ts";
import type { Actor } from "../http/session.ts";
import { requireMoneyReader, type CompanyMoneyPort } from "./company-money.ts";

// MER4 (PRO-04, FIN-08, R707, R708, D10, EX11, DR30): the weekly COD payouts. The accountant prepares one per company and Tuesday, then records
// the transfer. What needs the rows (the parcels, the overdue invoices, the state) is the definers' of migration 0075, under their locks; this class
// refuses what the input alone decides (RV-22). The clock is the API's (RV-08): it gives "today" in Africa/Tunis and the instant of each step.

export type CodPayoutOut = components["schemas"]["CodPayoutDetail"];
export type CodPayoutListOut = components["schemas"]["CodPayoutList"];
export type CodPayoutCreateIn = components["schemas"]["CodPayoutCreate"];
export type CodPayoutTransferIn = components["schemas"]["CodPayoutTransfer"];
export type CodPayoutStatusOut = components["schemas"]["CodPayoutStatus"];

export type CodPayoutListQuery = {
  status?: CodPayoutStatusOut;
  payoutOn?: string;
  companyId?: string;
  cursor?: string;
  limit: number;
};

export interface CodPayoutsPort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(actor: Actor, q: CodPayoutListQuery): Promise<CodPayoutListOut | "badCursor">;
  /** null when the caller may not see it or it does not exist. */
  get(actor: Actor, id: string): Promise<CodPayoutOut | null>;
  create(actor: Actor, at: Date, body: CodPayoutCreateIn): Promise<CodPayoutOut>;
  transfer(actor: Actor, at: Date, id: string, body: CodPayoutTransferIn): Promise<CodPayoutOut>;
}

const invalid = (name: string): ApiError =>
  new ApiError("VALIDATION_FAILED", [{ name, reason: "invalid" }]);
const isDay = (day: string): boolean => isStorableTimestamp(`${day}T00:00:00Z`);

export class CodPayoutsService {
  private readonly now: () => Date;
  constructor(
    private readonly d: { port: CodPayoutsPort; money: CompanyMoneyPort; now?: () => Date },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor, q: CodPayoutListQuery): Promise<CodPayoutListOut> {
    await requireMoneyReader(this.d.money, actor);
    // `company_id` is a staff filter: a merchant who sends it (even its own company) is refused.
    if (q.companyId !== undefined && actor.role === "merchant")
      throw new ApiError("VALIDATION_FAILED", [{ name: "company_id", reason: "staffOnly" }]);
    if (q.payoutOn !== undefined && !isDay(q.payoutOn)) throw invalid("payout_on");
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor") throw invalid("cursor");
    return page;
  }

  async get(actor: Actor, id: string): Promise<CodPayoutOut> {
    await requireMoneyReader(this.d.money, actor);
    const payout = await this.d.port.get(actor, id);
    if (!payout) throw new ApiError("NOT_FOUND");
    return payout;
  }

  /** PRO-04 P05: the statement, in the scope of `get` (EX11). */
  async pdf(actor: Actor, id: string, lang: Lang): Promise<PdfFile> {
    return pdfFile(codPayoutModel(await this.get(actor, id), lang));
  }

  async create(actor: Actor, body: CodPayoutCreateIn): Promise<CodPayoutOut> {
    if (!isDay(body.payout_on)) throw invalid("payout_on");
    if (new Date(`${body.payout_on}T00:00:00Z`).getUTCDay() !== 2)
      throw new ApiError("VALIDATION_FAILED", [{ name: "payout_on", reason: "notTuesday" }]);
    return this.d.port.create(actor, this.now(), body);
  }

  async transfer(actor: Actor, id: string, body: CodPayoutTransferIn): Promise<CodPayoutOut> {
    const reference = body.reference.trim();
    if (reference === "")
      throw new ApiError("VALIDATION_FAILED", [{ name: "reference", reason: "required" }]);
    if (!isDay(body.transferred_on)) throw invalid("transferred_on");
    return this.d.port.transfer(actor, this.now(), id, { ...body, reference });
  }
}
