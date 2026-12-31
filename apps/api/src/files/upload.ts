import { createHash } from "node:crypto";
import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import type { Logger } from "@nestjs/common";
import { ApiError } from "../http/errors.ts";
import type { Upload } from "../http/multipart.ts";
import { commitUnknown } from "../db/keyed-call.ts";
import { type FileStore, FileStoreUnavailable } from "./file-store.ts";
import { ScanUnavailable, type VirusScanner } from "./scan.ts";
import type { PdfCopies, PdfSender } from "./pdf-copies.ts";
import { type AttachmentType, sniffType } from "./sniff.ts";

/** The steps of an upload that the claim files (GH-413) and the files of a driver application (GH-62) share. */

/** The one file of a form and the type of its bytes, or the 400 of the contract. */
export function checkSingleFile(uploads: Upload[]): { upload: Upload; type: AttachmentType } {
  const bad = (reason: string) => new ApiError("VALIDATION_FAILED", [{ name: "file", reason }]);
  if (uploads.length > 1) throw bad("tooMany");
  const upload = uploads[0];
  if (!upload) throw bad("required");
  if (upload.size > MAX_ATTACHMENT_BYTES) throw bad("tooLarge");
  const type = sniffType(upload.bytes);
  if (!type) throw bad("badType");
  return { upload, type };
}

/** What is stored of an upload. */
export type StoredFile = Pick<Upload, "bytes" | "size" | "sha256">;

/**
 * SEC10: what is stored of a file sent by somebody outside staff: for a PDF its rebuilt copy (`PdfCopies`), any other file as it came. A PDF
 * with no copy is the 400 of a type that is not accepted. After every refusal that costs less.
 */
export async function storedFile(
  pdf: Pick<PdfCopies, "copy">,
  upload: Upload,
  type: AttachmentType,
  sender?: PdfSender,
): Promise<StoredFile> {
  if (type !== "application/pdf") return upload;
  const bytes = await pdf.copy(upload.bytes, sender);
  if (!bytes) throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "badType" }]);
  return { bytes, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** T59: the 503 of a file step names what did not answer, so that a screen says the right cause. */
export const fileUnavailable = (reason: "scanUnavailable" | "storeUnavailable") =>
  new ApiError("PROVIDER_UNAVAILABLE", [{ name: "file", reason }]);

/** The verdict, or 503 when none could be had. */
export async function scanOrUnavailable(
  scanner: VirusScanner,
  bytes: Buffer,
): Promise<"clean" | "infected"> {
  try {
    return await scanner.scan(bytes);
  } catch (error) {
    if (error instanceof ScanUnavailable) throw fileUnavailable("scanUnavailable");
    throw error;
  }
}

/** Removes an object that nothing points at; kept when a row may (a lost COMMIT answer). The key is random (no personal data): logged so it can be removed by hand. */
export async function forgetObject(
  files: Pick<FileStore, "delete">,
  key: string,
  log: Logger,
  what: string,
  cause?: unknown,
): Promise<void> {
  if (commitUnknown(cause)) {
    log.warn(`object kept, the outcome of the ${what} is unknown: ${key}`);
    return;
  }
  await files
    .delete(key)
    .catch(() => log.error(`orphan object left after a failed ${what}: ${key}`));
}

/** Stores a new object; on failure tries to remove it (the store may have kept it, timeout) and answers 503 when the store is down. */
export async function putOrForget(
  files: Pick<FileStore, "put" | "delete">,
  key: string,
  bytes: Buffer,
  type: string,
  log: Logger,
  what: string,
): Promise<void> {
  try {
    await files.put(key, bytes, type);
  } catch (error) {
    await forgetObject(files, key, log, what);
    if (error instanceof FileStoreUnavailable) throw fileUnavailable("storeUnavailable");
    throw error;
  }
}
