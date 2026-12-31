import type { components } from "@fastgo/contract";
import {
  CONTACT_NAME_MAX_CHARS,
  claimMessageProblem,
  isValidTrackingCode,
  MAX_ATTACHMENT_BYTES,
  normalizeTrackingCode,
} from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import { ipKey } from "../auth/ip.ts";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Upload } from "../http/multipart.ts";
import { PROVISIONAL } from "../provisional.ts";
import { type FileStore, FileStoreUnavailable } from "../files/file-store.ts";
import { sniffType } from "../files/sniff.ts";
import { type PdfCopies, pdfCopies } from "../files/pdf-copies.ts";
import { forgetObject, storedFile } from "../files/upload.ts";
import type { UploadCeiling } from "../files/upload-ceiling.ts";
import type { CaptchaChallenge, CaptchaVerifier } from "./captcha.ts";
import { isRedisLost } from "../auth/redis.ts";

export type ContactRequestInput = Omit<components["schemas"]["ContactRequestInput"], "file">;
export type ContactRequestCreated = components["schemas"]["ContactRequestCreated"];

/** What the definer (core.create_contact_request, 0164) is given; every value has passed the service's checks (RV-22). */
export type ContactRow = {
  type: ContactRequestInput["type"];
  name: string;
  phone: string;
  email: string;
  trackingCode: string | null;
  body: string;
  file: { key: string; mimeType: string; size: number; sha256: string } | null;
  /** R904: the language of the receipt. */
  locale: "fr" | "ar" | "en";
  /** Whether the receipt e-mail is queued with the ticket. */
  receipt: boolean;
};

/** The database side: one call, one transaction (ticket, first message, contact row, file row, audit). */
export interface ContactPort {
  create(row: ContactRow, at: Date): Promise<{ ref: string; receivedAt: Date }>;
}

/** The per-IP counters (RateLimiter in production). */
export interface Limiter {
  hit(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<{ allowed: boolean; retryAfterMs: number }>;
  /** Takes a hit back. */
  undo(key: string): Promise<void>;
}

/** `ended`: the sender has left. */
export type Ctx = { ip: string; ended?: AbortSignal };

const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const hasNul = (text: string) => text.includes("\u0000");

/** The contract's name rule, which the database repeats (0032): blank after trimming, a NUL, or too long (code points). */
export function nameProblem(name: string): "invalid" | "minLength" | "maxLength" | null {
  if (hasNul(name)) return "invalid";
  const trimmed = name.trim();
  if (trimmed === "") return "minLength";
  return [...trimmed].length > CONTACT_NAME_MAX_CHARS ? "maxLength" : null;
}

/**
 * GH-27 (FE-06): the public contact form opens a ticket. The guard has checked the shape against the contract (400) and the multipart
 * parser the size of the file. The order of the plan (7664723737, v2 7675669722), every refusal before anything is stored:
 * 1. 400: the text rules the contract cannot say (blank, NUL), and the file's type read from its first bytes (`badType`);
 * 2. 429 per IP; 3. 422 `captcha` `failed` (the answer is spent here, single use); 4. 422 `tracking_code` `trackingInvalid`;
 * 5. the receipt is counted per address (FE-06: past the limit the ticket opens with no e-mail);
 * 6. a PDF is rebuilt (SEC10: 400 `badType` when it cannot be, 429 when too many wait), the only costly step, so after every refusal above;
 * 7. the file goes to the store (503 when it is down, or `file` `storageFull` when the ceiling of #497 is reached), then one definer writes everything; if that fails, the object is deleted.
 * Counters that cannot be read (Redis) are 503 (#241).
 * A refusal after the captcha gives the answer back, and the receipt's count with it (RV-22: nothing that cannot be undone before the last check), so the person can
 * send the same form again.
 */
export class ContactService {
  private readonly now: () => Date;
  private readonly log = new Logger("ContactService");
  constructor(
    private readonly d: {
      port: ContactPort;
      files: FileStore;
      captcha: CaptchaVerifier;
      /** #497: what the files of the last 24 hours may hold. */
      ceiling: Pick<UploadCeiling, "check">;
      /** SEC10: the copy of a PDF; the tests pass theirs. */
      pdf?: Pick<PdfCopies, "copy">;
      limiter: Limiter;
      /** Keyed hash of the IP (Keys.mac): no IP is readable in Redis. */
      mac: (scope: string, value: string) => string;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  /** #241: the counters live in Redis; without them the form is 503, never unlimited. The error is not logged (it could hold a key). */
  private counters<T>(work: Promise<T>): Promise<T> {
    return work.catch((error: unknown) => {
      // T59: a lost Redis is the filter's 503, with its Retry-After and its one log line.
      if (isRedisLost(error)) throw error;
      this.log.warn("contact counters unavailable");
      throw new ApiError("PROVIDER_UNAVAILABLE");
    });
  }

  private async limit(
    scope: string,
    rule: { limit: number; windowMs: number },
    ctx: Ctx,
  ): Promise<void> {
    const r = await this.counters(
      this.d.limiter.hit(
        `rl:${scope}:${this.d.mac(scope, ipKey(ctx.ip))}`,
        rule.limit,
        rule.windowMs,
      ),
    );
    if (!r.allowed) throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(r.retryAfterMs));
  }

  async challenge(ctx: Ctx): Promise<CaptchaChallenge> {
    await this.limit("captcha-ip", PROVISIONAL.captchaChallengesPerIp, ctx);
    return this.d.captcha.challenge(this.now());
  }

  async create(
    input: ContactRequestInput,
    uploads: Upload[],
    ctx: Ctx,
  ): Promise<ContactRequestCreated> {
    // 1. 400. The parser has refused a second file and one over the limit; the size is checked again here so the service never
    // depends on the parser's settings alone.
    const fields: FieldError[] = [];
    const name = nameProblem(input.name);
    if (name) fields.push({ name: "name", reason: name });
    const message = claimMessageProblem(input.message);
    if (message) fields.push({ name: "message", reason: message });
    if (uploads.length > 1) fields.push({ name: "file", reason: "tooMany" });
    const upload = uploads[0] ?? null;
    const mimeType = upload ? sniffType(upload.bytes) : null;
    if (upload && upload.size > MAX_ATTACHMENT_BYTES)
      fields.push({ name: "file", reason: "tooLarge" });
    else if (upload && !mimeType) fields.push({ name: "file", reason: "badType" });
    if (fields.length > 0) throw new ApiError("VALIDATION_FAILED", fields);

    // 2. 429.
    await this.limit("contact-ip", PROVISIONAL.contactRequestsPerIp, ctx);

    // 3. 422 captcha: spent now, given back by any later refusal.
    const at = this.now();
    const spent = await this.counters(this.d.captcha.spend(input.altcha, at));
    if (!spent) throw new ApiError("RULE_REFUSED", [{ name: "captcha", reason: "failed" }]);
    let receiptKey: string | null = null;
    const giveBack = async () => {
      await spent
        .giveBack()
        .catch(() => this.log.warn("captcha answer not given back (it expires by itself)"));
      if (receiptKey)
        await this.d.limiter
          .undo(receiptKey)
          .catch(() => this.log.warn("receipt count not given back (it expires by itself)"));
    };

    try {
      // 4. 422 tracking code (the domain validator; an empty value is no code).
      const raw = (input.tracking_code ?? "").trim();
      let trackingCode: string | null = null;
      if (raw !== "") {
        if (!isValidTrackingCode(raw))
          throw new ApiError("RULE_REFUSED", [
            { name: "tracking_code", reason: "trackingInvalid" },
          ]);
        trackingCode = normalizeTrackingCode(raw);
      }

      // 5. The receipt's count, per address (keyed hash: no address readable in Redis), before the file is stored so that a counter
      // that fails leaves no object. Past the limit the ticket opens with no e-mail.
      const rule = PROVISIONAL.contactReceiptsPerAddress;
      const key = `rl:contact-receipt:${this.d.mac("contact-receipt", input.email.trim().toLowerCase())}`;
      const { allowed: receipt } = await this.counters(
        this.d.limiter.hit(key, rule.limit, rule.windowMs),
      );
      receiptKey = key;

      // 6 and 7. The file, then the definer.
      let file: ContactRow["file"] = null;
      if (upload && mimeType) {
        // 503: a form with no file is never refused; the captcha answer is given back below.
        await this.d.ceiling.check("contact", upload.size);
        const stored = await storedFile(this.d.pdf ?? pdfCopies(), upload, mimeType, ctx.ended);
        const key = this.d.files.newKey("contact");
        try {
          await this.d.files.put(key, stored.bytes, mimeType);
        } catch (error) {
          // The store may have kept the object even though its answer was lost (timeout): try to remove it (review S3).
          await this.d.files
            .delete(key)
            .catch(() => this.log.error(`object may be left after a failed upload: ${key}`));
          if (error instanceof FileStoreUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
          throw error;
        }
        file = { key, mimeType, size: stored.size, sha256: stored.sha256 };
      }
      let created: { ref: string; receivedAt: Date };
      try {
        created = await this.d.port.create(
          {
            type: input.type,
            name: input.name.trim(),
            phone: input.phone,
            email: input.email,
            trackingCode,
            body: input.message.trim(),
            file,
            locale: input.locale ?? "fr",
            receipt,
          },
          at,
        );
      } catch (error) {
        // No row points at the object: delete it, unless the COMMIT answer was lost (an orphan would be a stored file nobody can find or erase).
        if (file) {
          const key = file.key;
          // Review M5: the error may come from the COMMIT after the server kept the transaction (a cut connection): the key is logged
          // before the object goes, so a ticket whose file row points at a deleted object can be found. No personal data in it.
          this.log.error(
            `ticket insert failed, the object goes unless the commit may have succeeded: ${key}`,
          );
          await forgetObject(this.d.files, key, this.log, "insert", error);
        }
        throw error;
      }
      return {
        reference: created.ref,
        received_at: created.receivedAt.toISOString(),
        receipt_email: receipt,
      };
    } catch (error) {
      await giveBack();
      throw error;
    }
  }
}
