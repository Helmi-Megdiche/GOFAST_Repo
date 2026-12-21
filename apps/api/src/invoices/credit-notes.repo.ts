import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type { CreditNoteOut, CreditNotesPort } from "./credit-notes.service.ts";

type Raw = Record<string, unknown>;

/**
 * What the definers of 0065 raise, as the API's own error (the contract's table): P0002 unknown or not the caller's, CN001 SAME_ACTOR (reason in
 * the hint), CN002 a state that does not allow the step (409), 22023 the reason or the cap (422) or an input the service let through.
 */
export const creditNoteErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  const e = error as { constraint?: string; cause?: { constraint?: string } };
  const constraint = e.cause?.constraint ?? e.constraint;
  if (code === "CN001")
    return new ApiError("SAME_ACTOR", hint ? [{ name: "status", reason: hint }] : undefined);
  if (code === "CN002")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: hint ?? "stale" }]);
  // CC1 in the table: the net under the definers' own check.
  if (
    code === "23514" &&
    (constraint === "credit_notes_other_approver" || constraint === "credit_notes_other_issuer")
  )
    return new ApiError("SAME_ACTOR");
  if (code === "22023" && hint === "reasonRequired")
    return new ApiError("RULE_REFUSED", [{ name: "reason", reason: "reasonRequired" }]);
  if (code === "22023" && hint === "exceedsInvoice")
    return new ApiError("RULE_REFUSED", [{ name: "total_millimes", reason: "exceedsInvoice" }]);
  if (code === "22023" && hint === "invalid")
    return new ApiError("VALIDATION_FAILED", [{ name: "total_millimes", reason: "invalid" }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

const read = async (tx: Tx, id: string): Promise<CreditNoteOut> => {
  const r = (
    await tx.execute(
      sql`select c.id, c.number, c.status, c.invoice_id, i.number as invoice_number, c.total_millimes, c.reason,
                 c.proposed_by, c.proposed_at, c.approved_by, c.approved_at, c.issued_by, c.issued_at
            from gestion.credit_notes c join gestion.invoices i on i.id = c.invoice_id where c.id = ${id}::uuid`,
    )
  ).rows[0] as Raw;
  return {
    id: r.id as string,
    number: (r.number as string | null) ?? null,
    status: r.status as CreditNoteOut["status"],
    invoice_id: r.invoice_id as string,
    invoice_number: r.invoice_number as string,
    total_millimes: Number(r.total_millimes),
    reason: r.reason as string,
    proposed_by: r.proposed_by as string,
    proposed_at: iso(r.proposed_at)!,
    approved_by: (r.approved_by as string | null) ?? null,
    approved_at: iso(r.approved_at),
    issued_by: (r.issued_by as string | null) ?? null,
    issued_at: iso(r.issued_at),
  };
};

/** INV2: every step runs under the actor, in one transaction with its definer (0065) and the read of the result; a refusal rolls it all back. */
export class CreditNotesRepo implements CreditNotesPort {
  constructor(private readonly db: Db) {}

  propose(actor: Actor, at: Date, invoiceId: string, total: number, reason: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select gestion.propose_credit_note(${invoiceId}::uuid, ${total}::bigint, ${reason}, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  approve(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select gestion.approve_credit_note(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  issue(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select gestion.issue_credit_note(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  private async step(
    actor: Actor,
    call: (tx: Tx) => Promise<{ rows: unknown[] }>,
  ): Promise<CreditNoteOut> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const id = ((await call(tx)).rows[0] as { id: string }).id;
        return read(tx, id);
      });
    } catch (error) {
      throw creditNoteErrorOf(error) ?? error;
    }
  }
}
