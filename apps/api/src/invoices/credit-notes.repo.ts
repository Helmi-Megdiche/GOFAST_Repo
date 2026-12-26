import { CLAIM_FLAT_CAP_MILLIMES, isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import { entryKeyExpiry } from "../http/idempotency.ts";
import type { Actor } from "../http/session.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  CreditNoteListOut,
  CreditNoteListQuery,
  CreditNoteOut,
  CreditNotesPort,
} from "./credit-notes.service.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";
import { elFatooraOf, elFatooraSendingOf } from "./invoices.repo.ts";

type Raw = Record<string, unknown>;

const REFUSED_FIELD: Record<string, string> = {
  reasonRequired: "reason",
  exceedsInvoice: "total_millimes",
  // BOR3 (0091)
  exceedsClaimCap: "total_millimes",
  invoiceNotOfOrder: "invoice_id",
  ticketInvalid: "ticket_ref",
};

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
  if (code === "22023" && hint === "keyReused") return new ApiError("KEY_REUSED");
  if (code === "CN002")
    return new ApiError("STATE_CONFLICT", [
      { name: hint === "archived" ? "ticket_ref" : "status", reason: hint ?? "stale" },
    ]);
  // CC1 in the table: the net under the definers' own check.
  if (
    code === "23514" &&
    (constraint === "credit_notes_other_approver" || constraint === "credit_notes_other_issuer")
  )
    return new ApiError("SAME_ACTOR");
  const field = code === "22023" && hint ? REFUSED_FIELD[hint] : undefined;
  if (field) return new ApiError("RULE_REFUSED", [{ name: field, reason: hint! }]);
  if (code === "22023" && hint === "invalid")
    return new ApiError("VALIDATION_FAILED", [{ name: "total_millimes", reason: "invalid" }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

const COLUMNS = sql`c.id, c.number, c.status, c.invoice_id, i.number as invoice_number, c.total_millimes, c.reason,
                 c.proposed_by, c.proposed_at, c.approved_by, c.approved_at, c.issued_by, c.issued_at,
                 (select t.ref from core.tickets t where t.id = c.ticket_id) as ticket_ref,
                 f.status as ttn_status, f.ttn_reference, f.qr_payload, f.accepted_at,
                 f.attempts, f.next_attempt_at, f.reject_code`;

const FROM = sql`gestion.credit_notes c join gestion.invoices i on i.id = c.invoice_id
                 left join gestion.ttn_submissions f on f.credit_note_id = c.id`;

const read = async (tx: Tx, id: string): Promise<CreditNoteOut> => {
  const r = (await tx.execute(sql`select ${COLUMNS} from ${FROM} where c.id = ${id}::uuid`))
    .rows[0] as Raw;
  return view(r);
};

const view = (r: Raw): CreditNoteOut => {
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
    ticket_ref: (r.ticket_ref as string | null) ?? null,
    // FIN-03: a credit note goes to TTN from its issue only.
    el_fatoora: r.status === "issued" ? elFatooraOf({ ...r, status: r.ttn_status }) : null,
    el_fatoora_sending:
      r.status === "issued" ? elFatooraSendingOf({ ...r, status: r.ttn_status }) : null,
  };
};

/** INV2: every step runs under the actor, in one transaction with its definer (0065) and the read of the result; a refusal rolls it all back. */
export class CreditNotesRepo implements CreditNotesPort {
  constructor(private readonly db: Db) {}

  propose(
    actor: Actor,
    at: Date,
    invoiceId: string,
    total: number,
    reason: string,
    ticketRef: string | null,
    scope: string | null,
  ) {
    const expiresAt = scope === null ? null : entryKeyExpiry(at);
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select gestion.propose_credit_note(${invoiceId}::uuid, ${total}::bigint, ${reason}, ${at.toISOString()}::timestamptz,
                                               ${ticketRef}, ${CLAIM_FLAT_CAP_MILLIMES}::bigint,
                                               ${scope}, ${expiresAt}::timestamptz) as id`,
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

  resend(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select gestion.resend_credit_note(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  /** INV5: a read under the actor (RLS: the finance staff, customer service and operations). Newest `proposed_at` first. */
  async list(actor: Actor, q: CreditNoteListQuery): Promise<CreditNoteListOut | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    if (q.invoiceId) conds.push(sql`c.invoice_id = ${q.invoiceId}::uuid`);
    if (q.status?.length)
      conds.push(
        sql`c.status in (${sql.join(
          q.status.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      conds.push(sql`(c.proposed_at, c.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${COLUMNS}, to_char(c.proposed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as proposed_cursor
                from ${FROM}
               where ${sql.join(conds, sql` and `)}
               order by c.proposed_at desc, c.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(view),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(
                `${last.proposed_cursor as string}|${last.id as string}`,
                "utf8",
              ).toString("base64url")
            : null,
      };
    });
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
