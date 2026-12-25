import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { requireMoneyReader, type CompanyMoneyPort } from "../merchants/company-money.ts";

// INV1 (FIN-01, R601 R602 R603, ESP-05): reading the invoices. An invoice is made by the database when an order ends (migration 0063) and never
// changes; this service only reads. The scope (own account, the company, or all for staff) is the RLS of 0063 and is written in the query too.

export type InvoiceSummaryOut = components["schemas"]["InvoiceSummary"];
export type InvoiceDetailOut = components["schemas"]["InvoiceDetail"];
export type InvoiceListOut = components["schemas"]["InvoiceList"];
export type InvoiceStatusOut = components["schemas"]["InvoiceStatus"];
export type ElFatooraStatusOut = components["schemas"]["ElFatooraStatus"];
export type InvoiceTotalsOut = components["schemas"]["InvoiceTotals"];
export type InvoiceTotalsFigures = Omit<InvoiceTotalsOut, "month" | "generated_at">;

export type InvoiceListQuery = {
  status?: InvoiceStatusOut[];
  /** Dates in Africa/Tunis, `YYYY-MM-DD`. */
  from?: string;
  to?: string;
  number?: string;
  customerId?: string;
  /** BO-10: a company id, or a private customer's account id. */
  customerRecordId?: string;
  /** RA17 (FIN-07): true keeps the late ones, false the others. */
  overdue?: boolean;
  elFatooraStatus?: ElFatooraStatusOut[];
  cursor?: string;
  limit: number;
};

export interface InvoicesPort {
  /** `"badCursor"` when the cursor is not one this port gave. `at` is the instant `overdue` is judged at. */
  list(actor: Actor, q: InvoiceListQuery, at: string): Promise<InvoiceListOut | "badCursor">;
  /** null when unknown or not the caller's (the RLS shows an invoice only to who may read it). */
  get(actor: Actor, id: string, at: string): Promise<InvoiceDetailOut | null>;
  /** `month` is its first day (`YYYY-MM-DD`); `at` the instant of what is late. */
  totals(actor: Actor, q: { month: string; at: string }): Promise<InvoiceTotalsFigures>;
}

const tunisMonth = (at: Date): string =>
  at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" }).slice(0, 7);

/** A customer (individual or merchant); every other role the route lets in is finance or back-office staff (x-roles of listInvoices). */
const isCustomer = (actor: Actor): boolean =>
  actor.role === "individual" || actor.role === "merchant";

/** DR02: who reads the company's figures. Narrower than DR25: customer service reads invoices, not totals. */
const FIGURE_READERS: ReadonlySet<Actor["role"]> = new Set<Actor["role"]>([
  "management",
  "operations",
  "accountant",
  "admin",
]);

export class InvoicesService {
  private readonly now: () => Date;
  constructor(
    private readonly d: { port: InvoicesPort; money: CompanyMoneyPort; now?: () => Date },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor, q: InvoiceListQuery): Promise<InvoiceListOut> {
    await requireMoneyReader(this.d.money, actor);
    // `customer_id` and `customer_record_id` are staff filters: a customer who sends one (even their own id) is refused.
    const staffOnly = (
      [
        ["customer_id", q.customerId],
        ["customer_record_id", q.customerRecordId],
      ] as const
    ).filter(([, v]) => v !== undefined);
    if (staffOnly.length > 0 && isCustomer(actor))
      throw new ApiError(
        "VALIDATION_FAILED",
        staffOnly.map(([name]) => ({ name, reason: "staffOnly" })),
      );
    // RV-22: a date the database cannot read (year 0000) is a 400 here, not a 500 from the cast.
    const bad = (["from", "to"] as const).filter(
      (k) => q[k] !== undefined && !isStorableTimestamp(`${q[k]}T00:00:00Z`),
    );
    if (bad.length > 0)
      throw new ApiError(
        "VALIDATION_FAILED",
        bad.map((name) => ({ name, reason: "invalid" })),
      );
    const page = await this.d.port.list(actor, q, this.now().toISOString());
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  /** Another account's invoice answers like an unknown one (EX09). */
  async get(actor: Actor, id: string): Promise<InvoiceDetailOut> {
    await requireMoneyReader(this.d.money, actor);
    const invoice = await this.d.port.get(actor, id, this.now().toISOString());
    if (!invoice) throw new ApiError("NOT_FOUND");
    return invoice;
  }

  /** RA17 (DR02): company figures. Refused here too, not only by the guard: the RLS would answer customer service, and a customer with their own. */
  async totals(actor: Actor): Promise<InvoiceTotalsOut> {
    if (!FIGURE_READERS.has(actor.role)) throw new ApiError("ACCESS_DENIED");
    const now = this.now();
    const month = tunisMonth(now);
    const at = now.toISOString();
    const figures = await this.d.port.totals(actor, { month: `${month}-01`, at });
    return { generated_at: at, month, ...figures };
  }
}
