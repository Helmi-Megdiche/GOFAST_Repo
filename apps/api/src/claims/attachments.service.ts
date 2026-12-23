import type { components } from "@fastgo/contract";
import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { cleanFileName } from "../files/file-name.ts";
import { type FileReader, type FileStore, FileStoreUnavailable } from "../files/file-store.ts";
import { ScanUnavailable, type VirusScanner } from "../files/scan.ts";
import { type AttachmentType, sniffType } from "../files/sniff.ts";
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
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  /** The one file of the form and the type of its bytes, or the 400 of the contract. */
  static checkFile(uploads: Upload[]): { upload: Upload; type: AttachmentType } {
    const bad = (reason: string) => new ApiError("VALIDATION_FAILED", [{ name: "file", reason }]);
    if (uploads.length > 1) throw bad("tooMany");
    const upload = uploads[0];
    if (!upload) throw bad("required");
    if (upload.size > MAX_ATTACHMENT_BYTES) throw bad("tooLarge");
    const type = sniffType(upload.bytes);
    if (!type) throw bad("badType");
    return { upload, type };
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

  private async scan(bytes: Buffer): Promise<"clean" | "infected"> {
    try {
      return await this.d.scanner.scan(bytes);
    } catch (error) {
      if (error instanceof ScanUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
      throw error;
    }
  }

  async create(actor: Actor, uploads: Upload[]): Promise<TicketAttachment> {
    const { upload, type } = ClaimAttachmentsService.checkFile(uploads);
    const name = cleanFileName(upload.name, type);
    const write = (file: { key: string } | null) =>
      this.row<{ o_file: string }>(
        actor,
        sql`select o_file from core.create_claim_upload(${file?.key ?? null}, ${file ? type : null},
              ${file ? upload.size : null}::integer, ${file ? upload.sha256 : null}, ${file ? name : null},
              ${this.now().toISOString()}::timestamptz)`,
      );

    await write(null);
    if ((await this.scan(upload.bytes)) === "infected") throw refusedFile();
    const key = this.d.files.newKey("claim");
    try {
      await this.d.files.put(key, upload.bytes, type);
    } catch (error) {
      await this.forget(key);
      if (error instanceof FileStoreUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
      throw error;
    }
    try {
      const { o_file } = await write({ key });
      return { id: o_file, name, content_type: type, size_bytes: upload.size };
    } catch (error) {
      // The error may come from a COMMIT the server kept (a cut connection): log the key first.
      this.log.error(
        `claim upload insert failed, removing the object (a commit may have succeeded): ${key}`,
      );
      await this.forget(key);
      throw error;
    }
  }

  private async forget(key: string): Promise<void> {
    await this.d.files
      .delete(key)
      .catch(() => this.log.error(`orphan object left after a failed claim upload: ${key}`));
  }

  private async get(key: string): Promise<Buffer> {
    try {
      return await this.d.files.get(key);
    } catch (error) {
      if (error instanceof FileStoreUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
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
      const verdict = await this.scan(bytes);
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

/** `attachment` with an ASCII fallback and the name as it is (RFC 6266, 5987). */
export function contentDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
