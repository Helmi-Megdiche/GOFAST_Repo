import { Logger } from "@nestjs/common";
import type { Db } from "../db/index.ts";
import { PROVISIONAL } from "../provisional.ts";
import { readPublicUploadUsage, type UploadArea } from "./upload-ceiling.ts";

export const PUBLIC_UPLOADS_EVERY_MS = 5 * 60_000;
/** A worker restarted by every deploy still gives a figure at once. */
export const PUBLIC_UPLOADS_FIRST_MS = 10_000;

export type PublicUploadsFigure = {
  read_at: string;
  areas: Record<UploadArea, { files: number; bytes: number; ceiling: number }>;
};

/** #497: the worker's pass. One warning per area at or over the warn ratio of its ceiling; no personal data. */
export async function runPublicUploadsWatch(db: Db): Promise<PublicUploadsFigure> {
  const at = new Date();
  const usage = await db.withWorker((tx) => readPublicUploadUsage(tx, at));
  const areas = {} as PublicUploadsFigure["areas"];
  for (const { area, files, bytes } of usage) {
    const ceiling = PROVISIONAL.publicUploadCeilings[area];
    areas[area] = { files, bytes, ceiling };
    if (bytes >= ceiling * PROVISIONAL.publicUploadsWarnRatio)
      new Logger("worker").warn(
        JSON.stringify({ event: "public_uploads_high", area, files, bytes, ceiling }),
      );
  }
  return { read_at: at.toISOString(), areas };
}
