import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// INV4 (R606, R608, DR26): the traced refund of an issued credit note, entered by the accountant. The rules (the credit note is issued, the amount is
// at most the credit note and the overpaid, the date) are the database's (migration 0069, definer `gestion.create_refund` under the invoice writer
// role); this service checks what the body alone can say: a reference blank after trimming is a 400 `required` before any write, a date the database
// cannot read is a 400 `invalid` (RV-22). The clock is the API's (RV-08): the instant of the refund and "today" in Africa/Tunis.

export type RefundOut = components["schemas"]["Refund"];
export type RefundCreateIn = components["schemas"]["RefundCreateRequest"];
export type InvoiceRefundsOut = components["schemas"]["InvoiceRefunds"];

/** What the definer receives: the reference is trimmed, the instant is the API clock. */
export type RefundEntry = {
  creditNoteId: string;
  amountMillimes: number;
  method: RefundCreateIn["method"];
  reference: string;
  refundedOn: string;
  at: Date;
  /** R202: the scope of the keyed call (`scopeOf`), kept with the row; null without a key. */
  scope: string | null;
};

export interface RefundsPort {
  create(actor: Actor, entry: RefundEntry): Promise<RefundOut>;
  /** Null: no such invoice. */
  listForInvoice(actor: Actor, invoiceId: string): Promise<InvoiceRefundsOut | null>;
}

export class RefundsService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: RefundsPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  /** ZA1: the refunds of an invoice and what each issued credit note still allows; the figures are the database's (0182). */
  async listForInvoice(actor: Actor, invoiceId: string): Promise<InvoiceRefundsOut> {
    const found = await this.d.port.listForInvoice(actor, invoiceId);
    if (!found) throw new ApiError("NOT_FOUND");
    return found;
  }

  async create(
    actor: Actor,
    body: RefundCreateIn,
    scope: string | null = null,
  ): Promise<RefundOut> {
    const reference = body.reference.trim();
    if (reference === "")
      throw new ApiError("VALIDATION_FAILED", [{ name: "reference", reason: "required" }]);
    if (!Number.isSafeInteger(body.amount_millimes) || body.amount_millimes < 1)
      throw new ApiError("VALIDATION_FAILED", [{ name: "amount_millimes", reason: "invalid" }]);
    if (!isStorableTimestamp(`${body.refunded_on}T00:00:00Z`))
      throw new ApiError("VALIDATION_FAILED", [{ name: "refunded_on", reason: "invalid" }]);
    return this.d.port.create(actor, {
      creditNoteId: body.credit_note_id,
      amountMillimes: body.amount_millimes,
      method: body.method,
      reference,
      refundedOn: body.refunded_on,
      at: this.now(),
      scope,
    });
  }
}
