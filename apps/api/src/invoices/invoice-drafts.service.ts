import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { InvoiceDetailOut } from "./invoices.service.ts";

// MER2 (FIN-02, R601-R603, D10): the monthly invoice drafts. The database fills them as orders on account end (migration 0072); the finance staff
// read them and the accountant issues one once its month is over. The rules that need the rows are the definer's, under its lock.

export type InvoiceDraftSummaryOut = components["schemas"]["InvoiceDraftSummary"];
export type InvoiceDraftDetailOut = components["schemas"]["InvoiceDraftDetail"];
export type InvoiceDraftListOut = components["schemas"]["InvoiceDraftList"];
export type InvoiceDraftStatusOut = components["schemas"]["InvoiceDraftStatus"];

export type InvoiceDraftListQuery = {
  status?: InvoiceDraftStatusOut;
  period?: string;
  companyId?: string;
  cursor?: string;
  limit: number;
};

export interface InvoiceDraftsPort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(actor: Actor, q: InvoiceDraftListQuery): Promise<InvoiceDraftListOut | "badCursor">;
  get(actor: Actor, id: string): Promise<InvoiceDraftDetailOut | null>;
  issue(actor: Actor, at: Date, id: string): Promise<InvoiceDetailOut>;
}

export class InvoiceDraftsService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: InvoiceDraftsPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor, q: InvoiceDraftListQuery): Promise<InvoiceDraftListOut> {
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  async get(actor: Actor, id: string): Promise<InvoiceDraftDetailOut> {
    const draft = await this.d.port.get(actor, id);
    if (!draft) throw new ApiError("NOT_FOUND");
    return draft;
  }

  /** RV-08: the API clock decides whether the month is over, the number's year and the due date. */
  issue(actor: Actor, id: string): Promise<InvoiceDetailOut> {
    return this.d.port.issue(actor, this.now(), id);
  }
}
