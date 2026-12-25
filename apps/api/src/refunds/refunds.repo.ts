import { sql } from "drizzle-orm";
import { pgCode, pgHint } from "../db/retry.ts";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { entryKeyExpiry } from "../http/idempotency.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type { InvoiceRefundsOut, RefundEntry, RefundOut, RefundsPort } from "./refunds.service.ts";

/**
 * What `gestion.create_refund` (0069) raises, as the API's own error (the service answers first, this is the net): the rule refusals are 22023 with
 * a hint; 42501 (not the accountant) and the rest are `definerErrorOf`'s.
 */
export const refundErrorOf = (error: unknown): ApiError | undefined => {
  if (pgCode(error) === "22023") {
    const hint = pgHint(error);
    if (hint === "creditNoteNotFound")
      return new ApiError("RULE_REFUSED", [
        { name: "credit_note_id", reason: "creditNoteNotFound" },
      ]);
    if (hint === "exceedsRefundable")
      return new ApiError("RULE_REFUSED", [
        { name: "amount_millimes", reason: "exceedsRefundable" },
      ]);
    if (hint === "keyReused") return new ApiError("KEY_REUSED");
    if (hint === "futureDate")
      return new ApiError("RULE_REFUSED", [{ name: "refunded_on", reason: "futureDate" }]);
    if (hint === "monthClosed")
      return new ApiError("RULE_REFUSED", [{ name: "refunded_on", reason: "monthClosed" }]);
    if (hint === "required")
      return new ApiError("VALIDATION_FAILED", [{ name: "reference", reason: "required" }]);
    // GH-358: an unknown or missing hint is a fault of ours, not of the amount: unmapped, so a logged 500.
    if (hint === "invalid")
      return new ApiError("VALIDATION_FAILED", [{ name: "amount_millimes", reason: "invalid" }]);
    return undefined;
  }
  return definerErrorOf(error);
};

/**
 * INV4: the write is a definer of 0069 under the actor (RV-21); the app login writes nothing in the table. ZA1: the read of one invoice is the
 * definer of 0182.
 */
export class RefundsRepo implements RefundsPort {
  constructor(private readonly db: Db) {}

  async create(actor: Actor, e: RefundEntry): Promise<RefundOut> {
    const expiresAt = e.scope === null ? null : entryKeyExpiry(e.at);
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(
          sql`select gestion.create_refund(${e.creditNoteId}::uuid, ${e.amountMillimes}::bigint, ${e.method}, ${e.reference},
                                           ${e.refundedOn}::date, ${e.at.toISOString()}::timestamptz,
                                           ${e.scope}, ${expiresAt}::timestamptz) as r`,
        );
        return (r.rows[0] as { r: RefundOut }).r;
      });
    } catch (error) {
      throw refundErrorOf(error) ?? error;
    }
  }

  async listForInvoice(actor: Actor, invoiceId: string): Promise<InvoiceRefundsOut | null> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(sql`select gestion.invoice_refunds(${invoiceId}::uuid) as r`);
        return (r.rows[0] as { r: InvoiceRefundsOut | null }).r;
      });
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }
}
