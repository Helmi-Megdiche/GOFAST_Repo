import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { MerchantDashboardOut, MerchantHomePort } from "./home.service.ts";

export class MerchantHomeRepo implements MerchantHomePort {
  constructor(private readonly db: Db) {}

  async figures(actor: Actor, at: Date): Promise<Omit<MerchantDashboardOut, "generated_at">> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(
          sql`select gestion.merchant_dashboard(${at.toISOString()}::timestamptz) as body`,
        );
        return (r.rows[0] as { body: Omit<MerchantDashboardOut, "generated_at"> }).body;
      });
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }
}
