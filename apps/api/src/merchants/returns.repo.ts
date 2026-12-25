import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { ReturnsAnalysisPort, ReturnsFigures } from "./returns.service.ts";

export class ReturnsAnalysisRepo implements ReturnsAnalysisPort {
  constructor(private readonly db: Db) {}

  async analysis(actor: Actor, q: { from: string; to: string; at: Date }): Promise<ReturnsFigures> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(
          sql`select gestion.returns_analysis(${q.from}::date, ${q.to}::date, ${q.at.toISOString()}::timestamptz) as body`,
        );
        return (r.rows[0] as { body: ReturnsFigures }).body;
      });
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }
}
