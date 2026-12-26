import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// INV2 (FIN-04, R602 R603 R803, DR22-DR24, CC1): the credit notes. Customer service proposes, operations approves, the accountant issues. The
// rules that need the rows (the cap, the other person, the state) are the definers' of migration 0065, under their locks (RV-22: this class only
// cleans the input and refuses what the input alone decides; the definers stay the net). The invoice never changes (R602).

export type CreditNoteOut = components["schemas"]["CreditNote"];
export type CreditNoteCreateIn = components["schemas"]["CreditNoteCreate"];
export type CreditNoteListOut = components["schemas"]["CreditNoteList"];
export type CreditNoteStatusOut = components["schemas"]["CreditNoteStatus"];

export type CreditNoteListQuery = {
  invoiceId?: string;
  status?: CreditNoteStatusOut[];
  cursor?: string;
  limit: number;
};

export interface CreditNotesPort {
  propose(
    actor: Actor,
    at: Date,
    invoiceId: string,
    total: number,
    reason: string,
    /** BOR3 (R802): the claim it compensates; the cap of the claims applies. */
    ticketRef: string | null,
    /** R202: the scope of the keyed call (`scopeOf`), kept with the draft; null without a key. */
    scope: string | null,
  ): Promise<CreditNoteOut>;
  approve(actor: Actor, at: Date, id: string): Promise<CreditNoteOut>;
  issue(actor: Actor, at: Date, id: string): Promise<CreditNoteOut>;
  /** ZA5 (R604): a credit note TTN refused goes back to the queue. */
  resend(actor: Actor, at: Date, id: string): Promise<CreditNoteOut>;
  /** INV5: `"badCursor"` when the cursor is not one this port gave. */
  list(actor: Actor, q: CreditNoteListQuery): Promise<CreditNoteListOut | "badCursor">;
}

export class CreditNotesService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: CreditNotesPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  /**
   * RV-22: text cannot hold a NUL character (a 500) and the contract's `string` allows it: 400 before anything is written. S3: the amount is a
   * bigint, a JSON number beyond 2^53 is refused. The reason is trimmed (JS whitespace); blank after trimming is 422 `reasonRequired` here,
   * before the port (no database call). The contract does not order "unknown invoice" and "blank reason", so the cheap check goes first; the
   * definer repeats it (and answers 404 first) as the net.
   */
  propose(
    actor: Actor,
    body: CreditNoteCreateIn,
    scope: string | null = null,
  ): Promise<CreditNoteOut> {
    if (body.reason.includes("\u0000"))
      throw new ApiError("VALIDATION_FAILED", [{ name: "reason", reason: "invalid" }]);
    if (!Number.isSafeInteger(body.total_millimes) || body.total_millimes < 1)
      throw new ApiError("VALIDATION_FAILED", [{ name: "total_millimes", reason: "invalid" }]);
    const reason = body.reason.trim();
    if (reason === "")
      throw new ApiError("RULE_REFUSED", [{ name: "reason", reason: "reasonRequired" }]);
    return this.d.port.propose(
      actor,
      this.now(),
      body.invoice_id,
      body.total_millimes,
      reason,
      body.ticket_ref ?? null,
      scope,
    );
  }

  approve(actor: Actor, id: string): Promise<CreditNoteOut> {
    return this.d.port.approve(actor, this.now(), id);
  }

  issue(actor: Actor, id: string): Promise<CreditNoteOut> {
    return this.d.port.issue(actor, this.now(), id);
  }

  resend(actor: Actor, id: string): Promise<CreditNoteOut> {
    return this.d.port.resend(actor, this.now(), id);
  }

  /** INV5 (FIN-04, R803, DR25): newest proposal first. The roles are the contract's (the guard); the RLS of the table is the net. */
  async list(actor: Actor, q: CreditNoteListQuery): Promise<CreditNoteListOut> {
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }
}
