import { createHash } from "node:crypto";
import { randomToken } from "../auth/random-token.ts";
import type { components } from "@fastgo/contract";
import {
  DRIVER_APPLICATION_KINDS,
  type DriverApplicationKind,
  normalizePhone,
} from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import { sql, type SQL } from "drizzle-orm";
import { ipKey } from "../auth/ip.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import type { CaptchaVerifier } from "../contact/captcha.ts";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { countDriverStaffWrite } from "../driver/registration.service.ts";
import type { FileReader, FileStore } from "../files/file-store.ts";
import { FileStoreUnavailable } from "../files/file-store.ts";
import type { VirusScanner } from "../files/scan.ts";
import { type PdfCopies, pdfCopies, type PdfSender } from "../files/pdf-copies.ts";
import {
  checkSingleFile,
  forgetObject,
  putOrForget,
  scanOrUnavailable,
  type StoredFile,
  storedFile,
} from "../files/upload.ts";
import type { UploadCeiling } from "../files/upload-ceiling.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Upload } from "../http/multipart.ts";
import type { Actor } from "../http/session.ts";
import { bad, check } from "../me/me.service.ts";
import { PROVISIONAL } from "../provisional.ts";

type Schemas = components["schemas"];
type Item = Schemas["DriverApplicationItem"];
type Detail = Schemas["DriverApplication"];

const PREFIX = "driverapp";
/**
 * The life of an upload token: `core.driver_application_draft_keep()` (0213), a test compares. PROVISIONAL (SEC8, security pass 31 Dec
 * 2026, cahier silent).
 */
export const UPLOAD_TOKEN_MS = 2 * 60 * 60_000;
const REASON_MAX_CHARS = 500;

/** The token is 32 random bytes; only its sha256 reaches the database (RV-45). */
export const tokenHash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

const expired = () => new ApiError("RULE_REFUSED", [{ name: "upload_token", reason: "expired" }]);
const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const stamp = (v: string | Date | null) => (v === null ? null : new Date(v).toISOString());

type Row = {
  o_id: string;
  o_reference: string;
  o_status: Item["status"];
  o_name: string;
  o_phone: string;
  o_vehicle: Item["vehicle"];
  o_submitted_at: string | Date;
  o_cursor_at: string;
  o_decided_at: string | Date | null;
  o_same_phone: number;
  o_erase_at: string | Date | null;
  o_reason: string | null;
  o_decider_id: string | null;
  o_decider_name: string | null;
  o_driver_id: string | null;
};

const toItem = (r: Row): Item => ({
  id: r.o_id,
  reference: r.o_reference,
  status: r.o_status,
  full_name: r.o_name,
  phone: r.o_phone,
  vehicle: r.o_vehicle,
  submitted_at: stamp(r.o_submitted_at) as string,
  decided_at: stamp(r.o_decided_at),
  same_phone_count: r.o_same_phone,
  erase_at: stamp(r.o_erase_at),
});

function cursorOf(cursor: string): { at: string; id: string } {
  const m = TIMED_CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  // The pattern lets through an impossible date (month 13, year 0), which the cast would refuse with a 500 (RV-22).
  if (
    !m ||
    m[1]!.startsWith("0000") ||
    Number.isNaN(Date.parse(m[1]!)) ||
    new Date(m[1]!).toISOString().slice(0, 19) !== m[1]!.slice(0, 19)
  )
    throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
  return { at: m[1]!, id: m[2]! };
}

/**
 * BO-11, FE-05, DR19 (#62): the driver applications. The public can only create one: a captcha gives an upload token, the documents are
 * added one by one (type read from the bytes, scanned before stored), then the application is sent. Staff read and decide through the
 * definers of 0121, which read the stored role. No name, phone, token, reason or IP is logged.
 */
export class DriverApplicationsService {
  private readonly log = new Logger("DriverApplicationsService");
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      db: Db;
      files: FileStore & FileReader;
      scanner: VirusScanner;
      captcha: CaptchaVerifier;
      /** #497: what all the public uploads of an area may hold. */
      ceiling: UploadCeiling;
      /** SEC10: the copy of a PDF; the tests pass theirs. */
      pdf?: Pick<PdfCopies, "copy">;
      limiter: RateLimiter;
      /** Keyed hash of the IP (Keys.mac): no IP is readable in Redis. */
      mac: (scope: string, value: string) => string;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  // ---- the public ------------------------------------------------------------------------------------

  private async limit(
    scope: string,
    rule: { limit: number; windowMs: number },
    ip: string,
  ): Promise<void> {
    const r = await this.d.limiter.hit(
      `rl:${scope}:${this.d.mac(scope, ipKey(ip))}`,
      rule.limit,
      rule.windowMs,
    );
    if (!r.allowed) throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(r.retryAfterMs));
  }

  private async noActor<T>(query: SQL): Promise<T> {
    return this.d.db.withNoActor(async (tx) => (await tx.execute(query)).rows[0] as T);
  }

  async start(altcha: string, ctx: { ip: string }): Promise<Schemas["DriverApplicationUpload"]> {
    await this.limit(
      "driver-application-start-ip",
      PROVISIONAL.driverApplicationStartsPerIp,
      ctx.ip,
    );
    const at = this.now();
    const spent = await this.d.captcha.spend(altcha, at);
    if (!spent) throw new ApiError("RULE_REFUSED", [{ name: "captcha", reason: "failed" }]);
    const token = randomToken(32);
    try {
      await this.noActor(
        sql`select core.start_driver_application(${tokenHash(token)}, ${at.toISOString()}::timestamptz)`,
      );
    } catch (error) {
      await spent
        .giveBack()
        .catch(() => this.log.warn("captcha answer not given back (it expires by itself)"));
      throw error;
    }
    return {
      upload_token: token,
      expires_at: new Date(at.getTime() + UPLOAD_TOKEN_MS).toISOString(),
    };
  }

  async addDocument(
    input: { upload_token: string; kind: DriverApplicationKind },
    uploads: Upload[],
    sender?: PdfSender,
  ): Promise<Schemas["DriverApplicationDocumentStored"]> {
    const { upload, type } = checkSingleFile(uploads);
    const hash = tokenHash(input.upload_token);
    // SEC8: the size goes with the dry run too, so a file over the total of the application is refused before the scan.
    // #502: the dry run gives this upload its turn; the write gives it back, so a slow scan cannot replace a file received later.
    const write = async (key: string | null, turn: string | null, file: StoredFile = upload) => {
      const r = await this.noActor<{ o_outcome: string; o_turn: string | null }>(
        sql`select * from core.add_driver_application_file(${hash}, ${input.kind}, ${key}, ${key ? type : null},
              ${file.size}::integer, ${key ? file.sha256 : null},
              ${this.now().toISOString()}::timestamptz, ${turn}::bigint)`,
      );
      if (r.o_outcome === "expired") throw expired();
      if (r.o_outcome === "tooManyUploads")
        throw new ApiError("RULE_REFUSED", [{ name: "file", reason: "tooManyUploads" }]);
      return r.o_turn;
    };

    const turn = await write(null, null);
    await this.d.ceiling.check("driverApplications", upload.size);
    if ((await scanOrUnavailable(this.d.scanner, upload.bytes)) === "infected")
      throw new ApiError("RULE_REFUSED", [{ name: "file", reason: "infected" }]);
    const file = await storedFile(this.d.pdf ?? pdfCopies(), upload, type, sender);
    const key = this.d.files.newKey(PREFIX);
    await putOrForget(this.d.files, key, file.bytes, type, this.log, "application upload");
    try {
      await write(key, turn, file);
    } catch (error) {
      // A refusal of the definer wrote nothing. Any other error may come from a COMMIT the server kept: log the key first.
      if (!(error instanceof ApiError))
        this.log.error(
          `application upload insert failed, the object goes unless the commit may have succeeded: ${key}`,
        );
      await forgetObject(this.d.files, key, this.log, "application upload", error);
      throw error;
    }
    return { kind: input.kind, content_type: type, size_bytes: file.size };
  }

  async submit(
    body: Schemas["DriverApplicationRequest"],
    ctx: { ip: string },
  ): Promise<Schemas["DriverApplicationCreated"]> {
    check(bad("full_name", body.full_name, false));
    const name = body.full_name.trim();
    if (!name) throw new ApiError("VALIDATION_FAILED", [{ name: "full_name", reason: "required" }]);
    const phone = this.phoneOf(body.phone);
    await this.limit("driver-application-send-ip", PROVISIONAL.driverApplicationSendsPerIp, ctx.ip);
    const r = await this.noActor<{
      o_outcome: "sent" | "missing" | "expired";
      o_reference: string | null;
      o_received_at: string | Date | null;
      o_missing: DriverApplicationKind[] | null;
    }>(
      sql`select * from core.submit_driver_application(${tokenHash(body.upload_token)}, ${name}, ${phone}, ${body.vehicle},
            ${this.now().toISOString()}::timestamptz)`,
    );
    if (r.o_outcome === "expired") throw expired();
    if (r.o_outcome === "missing")
      throw new ApiError(
        "RULE_REFUSED",
        DRIVER_APPLICATION_KINDS.filter((k) => r.o_missing?.includes(k)).map((k): FieldError => ({
          name: `documents.${k}`,
          reason: "missing",
        })),
      );
    return { reference: r.o_reference!, received_at: stamp(r.o_received_at)! };
  }

  // ---- staff (DR19) ----------------------------------------------------------------------------------

  async list(
    actor: Actor,
    q: { status?: string; cursor?: string; limit: number },
  ): Promise<Schemas["DriverApplicationList"]> {
    const after = q.cursor ? cursorOf(q.cursor) : null;
    const rows = await this.staff(actor, (tx) =>
      this.rows(tx, { status: q.status, after, limit: q.limit + 1 }),
    );
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toItem),
      next_cursor:
        rows.length > q.limit && last
          ? Buffer.from(`${last.o_cursor_at}|${last.o_id}`, "utf8").toString("base64url")
          : null,
    };
  }

  get(actor: Actor, id: string): Promise<Detail> {
    return this.staff(actor, (tx) => this.detail(tx, id));
  }

  async document(
    actor: Actor,
    id: string,
    kind: DriverApplicationKind,
  ): Promise<{ bytes: Buffer; type: string; name: string }> {
    // The opening is written in the audit log by the definer, before the bytes leave.
    const found = await this.staff(actor, async (tx) => {
      const r = await tx.execute(
        sql`select * from core.driver_application_file(${id}::uuid, ${kind})`,
      );
      return r.rows[0] as { o_key: string; o_mime: string; o_reference: string };
    });
    let bytes: Buffer;
    try {
      bytes = await this.d.files.get(found.o_key);
    } catch (error) {
      if (error instanceof FileStoreUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
      throw error;
    }
    const ext =
      { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[found.o_mime] ?? "pdf";
    return { bytes, type: found.o_mime, name: `${found.o_reference}-${kind}.${ext}` };
  }

  async accept(
    actor: Actor,
    id: string,
    body: Schemas["DriverApplicationAccept"],
  ): Promise<Detail> {
    const phone = body.phone === undefined ? null : this.phoneOf(body.phone);
    // The same counter as createDriver: both tell whether a phone has an account.
    await countDriverStaffWrite(this.d.limiter, actor, this.now());
    return this.staff(actor, async (tx) => {
      await tx.execute(
        sql`select core.accept_driver_application(${id}::uuid, ${phone}, ${this.now().toISOString()}::timestamptz)`,
      );
      return this.detail(tx, id);
    });
  }

  async refuse(
    actor: Actor,
    id: string,
    body: Schemas["DriverApplicationRefuse"],
  ): Promise<Detail> {
    check(bad("reason", body.reason, true));
    const reason = body.reason.trim();
    if ([...reason].length > REASON_MAX_CHARS)
      throw new ApiError("VALIDATION_FAILED", [{ name: "reason", reason: "maxLength" }]);
    return this.staff(actor, async (tx) => {
      await tx.execute(
        sql`select core.refuse_driver_application(${id}::uuid, ${reason}, ${this.now().toISOString()}::timestamptz)`,
      );
      return this.detail(tx, id);
    });
  }

  private async rows(
    tx: Tx,
    q: { id?: string; status?: string; after?: { at: string; id: string } | null; limit: number },
  ): Promise<Row[]> {
    const r = await tx.execute(
      sql`select * from core.driver_application_rows(${q.id ?? null}::uuid, ${q.status ?? null}::text,
            ${q.after?.at ?? null}::timestamptz, ${q.after?.id ?? null}::uuid, ${q.limit}::integer)`,
    );
    return r.rows as Row[];
  }

  private async detail(tx: Tx, id: string): Promise<Detail> {
    const row = (await this.rows(tx, { id, limit: 1 }))[0];
    if (!row) throw new ApiError("NOT_FOUND");
    const docs = (
      await tx.execute(sql`select * from core.driver_application_documents(${id}::uuid)`)
    ).rows as {
      o_kind: DriverApplicationKind;
      o_mime: Schemas["DriverApplicationDocument"]["content_type"];
      o_size: number;
      o_uploaded_at: string | Date;
    }[];
    return {
      ...toItem(row),
      documents: docs.map((d) => ({
        kind: d.o_kind,
        content_type: d.o_mime,
        size_bytes: d.o_size,
        uploaded_at: stamp(d.o_uploaded_at)!,
      })),
      refusal_reason: row.o_reason,
      decided_by: row.o_decider_id
        ? { id: row.o_decider_id, name: row.o_decider_name ?? "" }
        : null,
      driver_id: row.o_driver_id,
    };
  }

  private async staff<T>(actor: Actor, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.d.db.withActor(actor, work);
    } catch (error) {
      const code = pgCode(error);
      if (code === "42501") throw new ApiError("ACCESS_DENIED");
      if (code === "P0002") throw new ApiError("NOT_FOUND");
      // The only unique value an acceptance sets is the driver's phone (core.create_driver, R101).
      if (code === "23505")
        throw new ApiError("RULE_REFUSED", [{ name: "phone", reason: "phoneTaken" }]);
      if (code === "55000" && pgHint(error) === "alreadyDecided")
        throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "alreadyDecided" }]);
      throw error;
    }
  }

  private phoneOf(raw: string): string {
    const phone = normalizePhone(raw);
    if (!phone) throw new ApiError("VALIDATION_FAILED", [{ name: "phone", reason: "format" }]);
    return phone;
  }
}
