import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// INV1 (FIN-01, R601 R602 R603, ESP-05): reading the invoices. An invoice is made by the database when an order ends (migration 0063) and never
// changes; this service only reads. The scope (own account, the company, or all for staff) is the RLS of 0063 and is written in the query too.

export type InvoiceSummaryOut = components["schemas"]["InvoiceSummary"];
export type InvoiceDetailOut = components["schemas"]["InvoiceDetail"];
export type InvoiceListOut = components["schemas"]["InvoiceList"];
export type InvoiceStatusOut = components["schemas"]["InvoiceStatus"];

export type InvoiceListQuery = {
  status?: InvoiceStatusOut[];
  /** Dates in Africa/Tunis, `YYYY-MM-DD`. */
  from?: string;
  to?: string;
  number?: string;
  customerId?: string;
  cursor?: string;
  limit: number;
};

export interface InvoicesPort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(actor: Actor, q: InvoiceListQuery): Promise<InvoiceListOut | "badCursor">;
  /** null when unknown or not the caller's (the RLS shows an invoice only to who may read it). */
  get(actor: Actor, id: string): Promise<InvoiceDetailOut | null>;
}

/** A customer (individual or merchant); every other role the route lets in is finance or back-office staff (x-roles of listInvoices). */
const isCustomer = (actor: Actor): boolean =>
  actor.role === "individual" || actor.role === "merchant";

export class InvoicesService {
  constructor(private readonly d: { port: InvoicesPort }) {}

  async list(actor: Actor, q: InvoiceListQuery): Promise<InvoiceListOut> {
    // `customer_id` is a staff filter: a customer who sends it (even their own id) is refused.
    if (q.customerId !== undefined && isCustomer(actor))
      throw new ApiError("VALIDATION_FAILED", [{ name: "customer_id", reason: "staffOnly" }]);
    // RV-22: a date the database cannot read (year 0000) is a 400 here, not a 500 from the cast.
    const bad = (["from", "to"] as const).filter(
      (k) => q[k] !== undefined && !isStorableTimestamp(`${q[k]}T00:00:00Z`),
    );
    if (bad.length > 0)
      throw new ApiError(
        "VALIDATION_FAILED",
        bad.map((name) => ({ name, reason: "invalid" })),
      );
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  /** Another account's invoice answers like an unknown one (EX09). */
  async get(actor: Actor, id: string): Promise<InvoiceDetailOut> {
    const invoice = await this.d.port.get(actor, id);
    if (!invoice) throw new ApiError("NOT_FOUND");
    return invoice;
  }
}
