import type { components } from "@fastgo/contract";
import { ApiError, type FieldError } from "../../http/errors.ts";
import type { Actor } from "../../http/session.ts";
import { pdfFile, type PdfFile } from "../../invoices/documents.service.ts";
import type { DocumentModel } from "../../invoices/documents/model.ts";
import { refusalsOf } from "../../price-lists/price-lists.service.ts";
import { merchantQuoteModel, type ZoneNames } from "./quote-document.ts";

// GES-10 (YB3, DR14, DR15, DR17): the merchant quotes. This class refuses what the input alone decides (RV-22); the state, the expiry, the
// author, the ticket, the company, the zones and the audit log are the definers' of migration 0179.

export type MerchantQuoteOut = components["schemas"]["MerchantQuote"];
export type MerchantQuoteCreateIn = components["schemas"]["MerchantQuoteCreate"];
export type MerchantQuoteCloseIn = components["schemas"]["MerchantQuoteClose"];
export type MerchantQuoteContractIn = components["schemas"]["MerchantQuoteContract"];
export type MerchantQuotePageOut = components["schemas"]["MerchantQuotePage"];
export type MerchantQuoteStatusOut = components["schemas"]["MerchantQuoteStatus"];

export type MerchantQuoteQuery = {
  status?: MerchantQuoteStatusOut[];
  ticketRef?: string;
  cursor?: string;
  limit: number;
};

export interface MerchantQuotesPort {
  /** `"badCursor"` when the cursor is not one this port gave. `at` decides `expired`. */
  list(actor: Actor, at: Date, q: MerchantQuoteQuery): Promise<MerchantQuotePageOut | "badCursor">;
  get(actor: Actor, at: Date, id: string): Promise<MerchantQuoteOut | null>;
  /** The quote and the names of its zones, read in one transaction (the PDF). */
  document(
    actor: Actor,
    at: Date,
    id: string,
  ): Promise<{ quote: MerchantQuoteOut; zones: ZoneNames } | null>;
  create(actor: Actor, at: Date, body: MerchantQuoteCreateIn): Promise<MerchantQuoteOut>;
  approve(actor: Actor, at: Date, id: string): Promise<MerchantQuoteOut>;
  close(actor: Actor, at: Date, id: string, body: MerchantQuoteCloseIn): Promise<MerchantQuoteOut>;
  contract(
    actor: Actor,
    at: Date,
    id: string,
    body: MerchantQuoteContractIn,
  ): Promise<MerchantQuoteOut>;
}

/** The calendar day in Tunis, `YYYY-MM-DD`. */
export const tunisDay = (at: Date): string =>
  at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" });

const textProblems = (body: MerchantQuoteCreateIn): FieldError[] => {
  const found: FieldError[] = [];
  if (body.shop.includes("\u0000")) found.push({ name: "shop", reason: "invalid" });
  else if (body.shop.trim() === "") found.push({ name: "shop", reason: "minLength" });
  if (body.email?.includes("\u0000")) found.push({ name: "email", reason: "invalid" });
  if (!Number.isSafeInteger(body.terms.credit_limit_millimes))
    found.push({ name: "terms.credit_limit_millimes", reason: "invalid" });
  return found;
};

export class MerchantQuotesService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: MerchantQuotesPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor, q: MerchantQuoteQuery): Promise<MerchantQuotePageOut> {
    const page = await this.d.port.list(actor, this.now(), q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  async get(actor: Actor, id: string): Promise<MerchantQuoteOut> {
    const found = await this.d.port.get(actor, this.now(), id);
    if (!found) throw new ApiError("NOT_FOUND");
    return found;
  }

  async pdf(actor: Actor, id: string, lang: DocumentModel["lang"]): Promise<PdfFile> {
    const found = await this.d.port.document(actor, this.now(), id);
    if (!found) throw new ApiError("NOT_FOUND");
    if (found.quote.status === "draft" || found.quote.status === "withdrawn")
      throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "notApproved" }]);
    return pdfFile(merchantQuoteModel(found.quote, found.zones, lang));
  }

  async create(actor: Actor, body: MerchantQuoteCreateIn): Promise<MerchantQuoteOut> {
    const refused = [...textProblems(body), ...refusalsOf(body)];
    if (refused.length > 0) throw new ApiError("VALIDATION_FAILED", refused);
    const at = this.now();
    // RV-22: before the database, which cannot read a date such as year 0000. The definer keeps the same check.
    if (body.valid_until < tunisDay(at))
      throw new ApiError("RULE_REFUSED", [{ name: "valid_until", reason: "pastDate" }]);
    return this.d.port.create(actor, at, { ...body, shop: body.shop.trim() });
  }

  approve(actor: Actor, id: string): Promise<MerchantQuoteOut> {
    return this.d.port.approve(actor, this.now(), id);
  }

  close(actor: Actor, id: string, body: MerchantQuoteCloseIn): Promise<MerchantQuoteOut> {
    return this.d.port.close(actor, this.now(), id, body);
  }

  contract(actor: Actor, id: string, body: MerchantQuoteContractIn): Promise<MerchantQuoteOut> {
    // Only the day the database cannot read: every other past day is the price grid's own refusal, after the 404 and 409 of the quote.
    if (body.effective_on < "0001-01-01")
      throw new ApiError("RULE_REFUSED", [{ name: "effective_on", reason: "pastDate" }]);
    return this.d.port.contract(actor, this.now(), id, body);
  }
}
