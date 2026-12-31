import type { components } from "@fastgo/contract";
import { Logger } from "@nestjs/common";
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { cleanFileName } from "../files/file-name.ts";
import { type FileReader, type FileStore, FileStoreUnavailable } from "../files/file-store.ts";
import { type PdfCopies, pdfCopies, type PdfSender } from "../files/pdf-copies.ts";
import type { VirusScanner } from "../files/scan.ts";
import {
  checkSingleFile,
  fileUnavailable,
  forgetObject,
  putOrForget,
  scanOrUnavailable,
  type StoredFile,
  storedFile,
} from "../files/upload.ts";
import type { UploadCeiling } from "../files/upload-ceiling.ts";
import { ApiError } from "../http/errors.ts";
import type { Upload } from "../http/multipart.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import { isDbFault } from "./db-fault.ts";

export type TicketAttachment = components["schemas"]["TicketAttachment"];

/** What a writer of a message is refused with when an id is not one of the caller's unsent uploads (0110). */
export const attachmentErrorOf = (error: unknown): ApiError | undefined =>
  pgCode(error) === "22023" && pgHint(error) === "attachmentNotFound"
    ? new ApiError("RULE_REFUSED", [{ name: "attachment_ids", reason: "attachmentNotFound" }])
    : undefined;

const refusedFile = () => new ApiError("RULE_REFUSED", [{ name: "file", reason: "infected" }]);

type Found = { o_key: string; o_mime: string; o_name: string; o_state: string };

/**
 * GH-413 (ESP-06, BO-12): the files of a claim. An upload is checked (type read from the bytes, size), then the database says in a dry
 * run whether the account may still take one (RV-22), then the scan, the store and the definer, which checks again under its lock. A
 * failure after the object was stored deletes it. Who reads a file is the definer's, by the stored role (RV-19).
 */
export class ClaimAttachmentsService {
  private readonly log = new Logger("ClaimAttachmentsService");
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      db: Db;
      files: FileStore & FileReader;
      scanner: VirusScanner;
      /** #497: what all the files waiting to be sent may hold. */
      ceiling: UploadCeiling;
      /** SEC10: the copy of a PDF; the tests pass theirs. */
      pdf?: Pick<PdfCopies, "copy">;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  private async row<T>(actor: Actor, query: SQL): Promise<T> {
    try {
      return await this.d.db.withActor(actor, async (tx) => (await tx.execute(query)).rows[0] as T);
    } catch (error) {
      if (pgCode(error) === "55000" && pgHint(error) === "tooManyUnsent")
        throw new ApiError("RULE_REFUSED", [{ name: "file", reason: "tooManyUnsent" }]);
      if (isDbFault(error)) throw error;
      throw definerErrorOf(error) ?? error;
    }
  }

  async create(actor: Actor, uploads: Upload[], sender?: PdfSender): Promise<TicketAttachment> {
    const { upload, type } = checkSingleFile(uploads);
    const name = cleanFileName(upload.name, type);
    const write = (file: (StoredFile & { key: string }) | null) =>
      this.row<{ o_file: string }>(
        actor,
        sql`select o_file from core.create_claim_upload(${file?.key ?? null}, ${file ? type : null},
              ${file?.size ?? null}::integer, ${file?.sha256 ?? null}, ${file ? name : null},
              ${this.now().toISOString()}::timestamptz)`,
      );

    await write(null);
    await this.d.ceiling.check("claimUploads", upload.size);
    if ((await scanOrUnavailable(this.d.scanner, upload.bytes)) === "infected") throw refusedFile();
    const file = await storedFile(this.d.pdf ?? pdfCopies(), upload, type, sender);
    const key = this.d.files.newKey("claim");
    await putOrForget(this.d.files, key, file.bytes, type, this.log, "claim upload");
    try {
      const { o_file } = await write({ ...file, key });
      return { id: o_file, name, content_type: type, size_bytes: file.size };
    } catch (error) {
      // The error may come from a COMMIT the server kept (a cut connection): log the key first.
      this.log.error(
        `claim upload insert failed, the object goes unless the commit may have succeeded: ${key}`,
      );
      await forgetObject(this.d.files, key, this.log, "claim upload", error);
      throw error;
    }
  }

  private async get(key: string): Promise<Buffer> {
    try {
      return await this.d.files.get(key);
    } catch (error) {
      if (error instanceof FileStoreUnavailable) throw fileUnavailable("storeUnavailable");
      throw error;
    }
  }

  /** A contact form's file has no verdict until a handler opens it: it is scanned then, and a refusal is kept (no second scan). */
  async read(
    actor: Actor,
    ref: string,
    id: string,
  ): Promise<{ bytes: Buffer; type: string; name: string }> {
    const found = await this.row<Found>(
      actor,
      sql`select o_key, o_mime, o_name, o_state from core.claim_attachment_file(${ref}, ${id}::uuid)`,
    );
    if (found.o_state === "infected") throw refusedFile();
    const bytes = await this.get(found.o_key);
    if (found.o_state === "unscanned") {
      const verdict = await scanOrUnavailable(this.d.scanner, bytes);
      const { kept } = await this.row<{ kept: string }>(
        actor,
        sql`select core.contact_file_verdict(${ref}, ${id}::uuid, ${verdict},
              ${this.now().toISOString()}::timestamptz) as kept`,
      );
      // An infected verdict wins, whichever of two openings recorded its own first.
      if (verdict === "infected" || kept === "infected") throw refusedFile();
    }
    return { bytes, type: found.o_mime, name: found.o_name };
  }
}
