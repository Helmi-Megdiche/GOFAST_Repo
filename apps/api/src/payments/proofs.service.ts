import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { pgCode, pgHint } from "../db/retry.ts";
import type { Db } from "../db/index.ts";
import { type FileReader, type FileStore, FileStoreUnavailable } from "../files/file-store.ts";
import { ScanUnavailable, type VirusScanner } from "../files/scan.ts";
import { sniffType } from "../files/sniff.ts";
import { ApiError } from "../http/errors.ts";
import type { Upload } from "../http/multipart.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type { PaymentOut } from "./payments.service.ts";

/** What the proof of a payment takes (FIN-05, GOFAST answers "Pièces jointes"): the pdf and the two image types. */
export const PROOF_TYPES = ["application/pdf", "image/jpeg", "image/png"] as const;
export type ProofType = (typeof PROOF_TYPES)[number];

/**
 * INV5 (FIN-05, DR26): the proof of a payment. THE ORDER OF THE ANSWERS (the contract's):
 * 1. the replay of the `Idempotency-Key` (the guard, which runs before this): the first answer again, or 409 `KEY_REUSED`;
 * 2. 400 on `file` (one file, pdf, jpeg or png read from its first bytes, 5 MB at most), before any database call (RV-22);
 * 3. the database, dry run: 404 (unknown payment; 403 first for any role but the accountant);
 * 4. 409 `proofExists`, 422 `cashSessionPayment`;
 * 5. the scan: 422 `infected`, 503 when clamd gives no verdict (nothing stored);
 * 6. the object store (503 when it is down), then the definer writes the row (checks again under its lock).
 * A failure after the object was stored deletes it: no row points at an object that nobody can find or erase.
 */
export class PaymentProofsService {
  private readonly log = new Logger("PaymentProofsService");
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

  /** The type read from the bytes, or the 400 of the contract. Exported for the unit tests: no database, no store, no scan. */
  static checkFile(uploads: Upload[]): { upload: Upload; type: ProofType } {
    if (uploads.length > 1)
      throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "tooMany" }]);
    const upload = uploads[0];
    if (!upload) throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "required" }]);
    if (upload.size > MAX_ATTACHMENT_BYTES)
      throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "tooLarge" }]);
    const type = sniffType(upload.bytes);
    if (type !== "application/pdf" && type !== "image/jpeg" && type !== "image/png")
      throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "invalidType" }]);
    return { upload, type };
  }

  /** What the definers of 0070 raise, in the contract's words. */
  private dbError(error: unknown): never {
    const code = pgCode(error);
    const hint = pgHint(error);
    if (code === "22023" && hint === "cashSessionPayment")
      throw new ApiError("RULE_REFUSED", [{ name: "file", reason: "cashSessionPayment" }]);
    // 40001 `proofExists`, or the primary key when two calls raced past the check.
    if ((code === "40001" && hint === "proofExists") || code === "23505")
      throw new ApiError("STATE_CONFLICT", [{ name: "proof", reason: "proofExists" }]);
    throw definerErrorOf(error) ?? error;
  }

  private async run(
    actor: Actor,
    paymentId: string,
    file: { key: string; type: ProofType; size: number } | null,
    at: Date,
  ): Promise<PaymentOut> {
    try {
      const row = (
        await this.d.db.withActor(actor, (tx) =>
          tx.execute(
            sql`select gestion.attach_payment_proof(${paymentId}::uuid, ${file?.key ?? null}, ${file?.type ?? null},
                  ${file?.size ?? null}::integer, ${at.toISOString()}::timestamptz) as r`,
          ),
        )
      ).rows[0] as { r: PaymentOut | null };
      if (!row.r) throw new ApiError("NOT_FOUND");
      return row.r;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      return this.dbError(error);
    }
  }

  async create(actor: Actor, paymentId: string, uploads: Upload[]): Promise<PaymentOut> {
    const { upload, type } = PaymentProofsService.checkFile(uploads);

    // 3. dry run: nothing written, nothing scanned, nothing stored for a payment that cannot take the proof.
    await this.run(actor, paymentId, null, this.now());

    // 4. the scan.
    let verdict: "clean" | "infected";
    try {
      verdict = await this.d.scanner.scan(upload.bytes);
    } catch (error) {
      if (error instanceof ScanUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
      throw error;
    }
    if (verdict === "infected")
      throw new ApiError("RULE_REFUSED", [{ name: "file", reason: "infected" }]);

    // 5. the object, then the row.
    const key = this.d.files.newKey("payment-proofs");
    try {
      await this.d.files.put(key, upload.bytes, type);
    } catch (error) {
      await this.forget(key);
      if (error instanceof FileStoreUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
      throw error;
    }
    try {
      return await this.run(actor, paymentId, { key, type, size: upload.size }, this.now());
    } catch (error) {
      // The error may come from the COMMIT after the server kept the transaction (a cut connection): log the key first.
      this.log.error(
        `payment proof insert failed, removing the object (a commit may have succeeded): ${key}`,
      );
      await this.forget(key);
      throw error;
    }
  }

  private async forget(key: string): Promise<void> {
    await this.d.files
      .delete(key)
      .catch(() => this.log.error(`orphan object left after a failed payment proof: ${key}`));
  }

  /** `GET /v1/payments/{id}/proof`: the accountant only (the definer checks the stored role); 404 for an unknown payment or no proof. */
  async read(actor: Actor, paymentId: string): Promise<{ bytes: Buffer; type: string }> {
    let found: { o_key: string; o_type: string } | undefined;
    try {
      found = (
        await this.d.db.withActor(actor, (tx) =>
          tx.execute(sql`select o_key, o_type from gestion.payment_proof_file(${paymentId}::uuid)`),
        )
      ).rows[0] as { o_key: string; o_type: string } | undefined;
    } catch (error) {
      return this.dbError(error);
    }
    if (!found) throw new ApiError("NOT_FOUND");
    try {
      return { bytes: await this.d.files.get(found.o_key), type: found.o_type };
    } catch (error) {
      // The contract of this route documents no 503 (only 500): a store outage is its standard server error.
      if (error instanceof FileStoreUnavailable) throw new ApiError("INTERNAL_ERROR");
      throw error;
    }
  }
}
