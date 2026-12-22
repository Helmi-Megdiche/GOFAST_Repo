import type { components } from "@fastgo/contract";
import { appliedSurcharges, SURCHARGE_CODES, type SurchargeCode } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import { surchargeTableOf } from "./pricing.repo.ts";

// ADM4 (CMD-04, R207): the night, rain and high-demand surcharges as staff read and switch them. Their values change by request and
// approval (the settings of 0086); the switch and its audit entry are `core.switch_surcharge`'s (0089), which checks the stored role.

export type SurchargeOut = components["schemas"]["Surcharge"];
export type SurchargeListOut = components["schemas"]["SurchargeList"];

export class SurchargesService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor): Promise<SurchargeListOut> {
    return this.d.db.withActor(actor, async (tx) => ({ items: await this.read(tx) }));
  }

  async switch(actor: Actor, code: SurchargeCode, active: boolean): Promise<SurchargeOut> {
    try {
      return await this.d.db.withActor(actor, async (tx) => {
        await tx.execute(
          sql`select core.switch_surcharge(${code}, ${active}, ${this.now().toISOString()}::timestamptz)`,
        );
        return (await this.read(tx)).find((s) => s.code === code)!;
      });
    } catch (error) {
      if (pgCode(error) === "22023" && pgHint(error) === "surchargeIncomplete")
        throw new ApiError("RULE_REFUSED", [{ name: "active", reason: "surchargeIncomplete" }]);
      throw definerErrorOf(error) ?? error;
    }
  }

  /** The three, in the order of the contract. The amount is the raw value; `applies_now` is the domain's rule. */
  private async read(tx: Tx): Promise<SurchargeOut[]> {
    const r = await tx.execute(sql`select * from core.pricing_settings`);
    const table = surchargeTableOf(r.rows[0] as Record<string, unknown>);
    const now = appliedSurcharges(table, this.now().getTime()).map((s) => s.code);
    return SURCHARGE_CODES.map((code) => {
      const v = table[code];
      return {
        code,
        active: v.active,
        applies_now: now.includes(code),
        amount_millimes: v.amountMillimes,
        ceiling_millimes: v.ceilingMillimes,
        start_hour: v.startHour ?? null,
        end_hour: v.endHour ?? null,
      };
    });
  }
}
