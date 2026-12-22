import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type { CreditFacts, CreditPort } from "./credit.service.ts";

type Raw = Record<string, unknown>;

/** `core.credit_balance` (0074), inside a transaction that already acts as the reader. */
export async function creditFacts(
  tx: Tx,
  companyId: string,
  at: Date,
): Promise<CreditFacts | null> {
  const r = await tx.execute(
    sql`select * from core.credit_balance(${companyId}::uuid, ${at.toISOString()}::timestamptz)`,
  );
  const row = (r.rows as Raw[])[0];
  if (!row) return null;
  const optional = (v: unknown) => (v == null ? null : Number(v));
  return {
    creditLimitMillimes: optional(row.credit_limit_millimes),
    paymentTermsDays: optional(row.payment_terms_days),
    openOrdersMillimes: Number(row.open_orders_millimes),
    unbilledMillimes: Number(row.unbilled_millimes),
    invoicedDueMillimes: Number(row.invoiced_due_millimes),
    overdueInvoices: Number(row.overdue_invoices),
  };
}

export class CreditRepo implements CreditPort {
  constructor(private readonly db: Db) {}

  facts(actor: Actor, companyId: string, at: Date): Promise<CreditFacts | null> {
    return this.db.withActor(actor, (tx) => creditFacts(tx, companyId, at));
  }
}
