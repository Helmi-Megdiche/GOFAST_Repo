import { isStorableTimestamp } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import { pgCode, pgHint } from "../db/retry.ts";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { entryKeyExpiry } from "../http/idempotency.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  PaymentEntry,
  PaymentListOut,
  PaymentListQuery,
  PaymentOut,
  PaymentsPort,
} from "./payments.service.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";

type Json = Record<string, unknown>;

/**
 * What the definers of 0067 raise, as the API's own error (the service answers first, this is the net): the rule refusals are 22023 with a hint,
 * a second cancel is 40001 `alreadyCanceled`; 42501 (not the accountant) and the rest are `definerErrorOf`'s.
 */
export const paymentErrorOf = (
  error: unknown,
  field: "reference" | "reason",
): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "22023") {
    if (hint === "invoiceNotFound")
      return new ApiError("RULE_REFUSED", [{ name: "invoice_id", reason: "invoiceNotFound" }]);
    if (hint === "exceedsDue")
      return new ApiError("RULE_REFUSED", [{ name: "amount_millimes", reason: "exceedsDue" }]);
    if (hint === "keyReused") return new ApiError("KEY_REUSED");
    if (hint === "futureDate")
      return new ApiError("RULE_REFUSED", [{ name: "paid_on", reason: "futureDate" }]);
    if (hint === "monthClosed")
      return new ApiError("RULE_REFUSED", [{ name: "paid_on", reason: "monthClosed" }]);
    if (hint === "required")
      return new ApiError("VALIDATION_FAILED", [{ name: field, reason: "required" }]);
    // GH-358: an unknown or missing hint is a fault of ours, not of the amount: unmapped, so a logged 500.
    if (hint === "invalid")
      return new ApiError("VALIDATION_FAILED", [{ name: "amount_millimes", reason: "invalid" }]);
    return undefined;
  }
  if (code === "55000" && hint === "codPayout")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: "codPayout" }]);
  if (code === "40001" && hint === "alreadyCanceled")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: "alreadyCanceled" }]);
  return definerErrorOf(error);
};

/** INV3: every write is a definer of 0067 under the actor (RV-21); the app login writes nothing in the tables. */
export class PaymentsRepo implements PaymentsPort {
  constructor(private readonly db: Db) {}

  async create(actor: Actor, e: PaymentEntry): Promise<PaymentOut> {
    const expiresAt = e.scope === null ? null : entryKeyExpiry(e.at);
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(
          sql`select gestion.create_payment(${e.invoiceId}::uuid, ${e.amountMillimes}::bigint, ${e.method}, ${e.reference},
                                            ${e.paidOn}::date, ${e.at.toISOString()}::timestamptz,
                                            ${e.scope}, ${expiresAt}::timestamptz) as r`,
        );
        return (r.rows[0] as { r: PaymentOut }).r;
      });
    } catch (error) {
      throw paymentErrorOf(error, "reference") ?? error;
    }
  }

  async cancel(actor: Actor, id: string, reason: string, at: Date): Promise<PaymentOut | null> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(
          sql`select gestion.cancel_payment(${id}::uuid, ${reason}, ${at.toISOString()}::timestamptz) as r`,
        );
        return (r.rows[0] as { r: PaymentOut | null }).r;
      });
    } catch (error) {
      throw paymentErrorOf(error, "reason") ?? error;
    }
  }

  async list(actor: Actor, q: PaymentListQuery): Promise<PaymentListOut | "badCursor"> {
    let afterAt: string | null = null;
    let afterId: string | null = null;
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      afterAt = m[1]!;
      afterId = m[2]!;
    }
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(
          sql`select gestion.list_payments(${q.invoiceId ?? null}::uuid, ${q.customerId ?? null}::uuid, ${q.status ?? null}, ${q.method ?? null},
                                           ${q.from ?? null}::date, ${q.to ?? null}::date, ${afterAt}::timestamptz, ${afterId}::uuid,
                                           ${q.limit + 1}::integer, ${q.customerRecordId ?? null}::uuid) as r`,
        );
        const found = (r.rows[0] as { r: Json[] }).r;
        const page = found.slice(0, q.limit);
        const last = page[page.length - 1];
        return {
          items: page.map(({ _c, ...payment }) => {
            void _c;
            return payment as PaymentOut;
          }),
          next_cursor:
            found.length > q.limit && last
              ? Buffer.from(`${last._c as string}|${last.id as string}`, "utf8").toString(
                  "base64url",
                )
              : null,
        };
      });
    } catch (error) {
      throw paymentErrorOf(error, "reference") ?? error;
    }
  }
}
