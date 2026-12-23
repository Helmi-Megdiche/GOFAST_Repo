import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import { PROVISIONAL } from "../provisional.ts";

export type UploadArea = keyof typeof PROVISIONAL.publicUploadCeilings;
export type UploadCeilings = Record<UploadArea, number>;
export type UploadUsage = { area: UploadArea; files: number; bytes: number };

/** #497: what the public has put in the store and nobody has dealt with, by area (core.public_upload_usage, 0125). */
export async function readPublicUploadUsage(tx: Tx, at: Date): Promise<UploadUsage[]> {
  const r = await tx.execute(
    sql`select * from core.public_upload_usage(${at.toISOString()}::timestamptz)`,
  );
  // A bigint comes as a string.
  return (r.rows as { o_area: UploadArea; o_files: string; o_bytes: string }[]).map((row) => ({
    area: row.o_area,
    files: Number(row.o_files),
    bytes: Number(row.o_bytes),
  }));
}

/**
 * #497: refuses a file that would take its area past its ceiling. 503, not 422: it is temporary and not the sender's fault. A soft
 * ceiling: the uploads in flight are not counted.
 */
export class UploadCeiling {
  private readonly log = new Logger("UploadCeiling");
  private readonly ceilings: UploadCeilings;
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; ceilings?: UploadCeilings; now?: () => Date }) {
    this.ceilings = d.ceilings ?? PROVISIONAL.publicUploadCeilings;
    this.now = d.now ?? (() => new Date());
  }

  async check(area: UploadArea, size: number): Promise<void> {
    const usage = await this.d.db.withNoActor((tx) => readPublicUploadUsage(tx, this.now()));
    const bytes = usage.find((u) => u.area === area)!.bytes;
    const ceiling = this.ceilings[area];
    if (bytes + size <= ceiling) return;
    this.log.warn(JSON.stringify({ event: "public_upload_ceiling_reached", area, bytes, ceiling }));
    throw new ApiError("PROVIDER_UNAVAILABLE", [{ name: "file", reason: "storageFull" }]);
  }
}
