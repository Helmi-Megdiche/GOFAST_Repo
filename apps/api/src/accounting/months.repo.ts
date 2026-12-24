import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { BalanceRow, ClosingOut, MonthsOut, MonthsPort } from "./months.service.ts";

/**
 * What the definers of 0142 raise, as the API's own error. 55P03 (the books are being written) is not mapped: the error filter answers 409 `busy`.
 */
export const monthErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "42501") return new ApiError("ACCESS_DENIED");
  if (code === "22023") {
    if (hint === "running" || hint === "notNext")
      return new ApiError("RULE_REFUSED", [{ name: "month", reason: hint }]);
    if (hint === "openCash")
      return new ApiError("RULE_REFUSED", [{ name: "open_cash_accepted", reason: hint }]);
    if (hint === "bankNotChecked")
      return new ApiError("VALIDATION_FAILED", [{ name: "bank_checked", reason: "required" }]);
    if (hint === "reasonRequired")
      return new ApiError("VALIDATION_FAILED", [{ name: "reason", reason: "required" }]);
  }
  if (code === "55000" && (hint === "notClosed" || hint === "notLast"))
    return new ApiError("STATE_CONFLICT", [{ name: "month", reason: hint }]);
  return undefined;
};

/** XA10: one definer call each under the actor; the definers check the role again. */
export class MonthsRepo implements MonthsPort {
  constructor(private readonly db: Db) {}

  balance(actor: Actor, from: string, to: string): Promise<BalanceRow[]> {
    return this.call(
      actor,
      sql`select gestion.accounting_balance(${from}::date, ${to}::date) as body`,
    );
  }

  months(actor: Actor, at: Date, limit: number): Promise<MonthsOut> {
    return this.call(
      actor,
      sql`select gestion.accounting_months(${at.toISOString()}::timestamptz, ${limit}::integer) as body`,
    );
  }

  close(
    actor: Actor,
    at: Date,
    month: string,
    bankChecked: boolean,
    openCashAccepted: boolean,
  ): Promise<ClosingOut> {
    return this.call(
      actor,
      sql`select gestion.close_accounting_month(${month}::date, ${bankChecked}::boolean, ${openCashAccepted}::boolean,
            ${at.toISOString()}::timestamptz) as body`,
    );
  }

  reopen(actor: Actor, at: Date, month: string, reason: string): Promise<ClosingOut> {
    return this.call(
      actor,
      sql`select gestion.reopen_accounting_month(${month}::date, ${reason}, ${at.toISOString()}::timestamptz) as body`,
    );
  }

  private async call<T>(actor: Actor, query: SQL): Promise<T> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(query);
        return (r.rows[0] as { body: T }).body;
      });
    } catch (error) {
      throw monthErrorOf(error) ?? error;
    }
  }
}
