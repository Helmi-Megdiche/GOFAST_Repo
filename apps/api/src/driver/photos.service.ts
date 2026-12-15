import type { components } from "@fastgo/contract";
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

type Schemas = components["schemas"];

/** What the failure photo takes (GOFAST answers, "Pièces jointes", narrowed to the two image types the driver app sends). */
export const PHOTO_TYPES = ["image/jpeg", "image/png"] as const;
type PhotoType = (typeof PHOTO_TYPES)[number];

export type PhotoAnswer =
  | { status: 201; body: Schemas["MissionPhotoCreated"] }
  | { status: 200; body: Schemas["MissionPhotoNotStored"] };

const NOT_STORED: PhotoAnswer = { status: 200, body: { stored: false, reason: "missionEnded" } };

/**
 * GH-230 (LIV-10, R502): the photo of a failed pickup or delivery. THE ORDER OF THE ANSWERS (the contract's):
 * 1. 400 on `file` (one file, jpeg or png read from its first bytes, 5 MB at most), before any database call (RV-22);
 * 2. the replay of the `Idempotency-Key` is the interceptor's, before this runs;
 * 3. the database, dry run: 404 (not his mission, in any state), 409 `status` `illegalMove` (never accepted), or `ended` (200, nothing stored);
 * 4. the scan: 422 `infected`, 503 when clamd gives no verdict (nothing stored);
 * 5. the object store (503 when it is down), then the definer writes the rows (checks again under its locks).
 * A failure after the object was stored deletes it: no row points at an object that nobody can find or erase.
 */
export class MissionPhotosService {
  private readonly log = new Logger("MissionPhotosService");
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
  static checkFile(uploads: Upload[]): { upload: Upload; type: PhotoType } {
    if (uploads.length > 1)
      throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "tooMany" }]);
    const upload = uploads[0];
    if (!upload) throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "required" }]);
    if (upload.size > MAX_ATTACHMENT_BYTES)
      throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "tooLarge" }]);
    const type = sniffType(upload.bytes);
    if (type !== "image/jpeg" && type !== "image/png")
      throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "invalidType" }]);
    return { upload, type };
  }

  /** The database's refusals, in the contract's words (as `DriverService.missionError`). */
  private dbError(error: unknown): never {
    const code = pgCode(error);
    if (code === "P0002") throw new ApiError("NOT_FOUND");
    if (code === "42501") throw new ApiError("ACCESS_DENIED");
    if (code === "55000" && pgHint(error) === "illegalMove")
      throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "illegalMove" }]);
    if (code === "22023" && pgHint(error) === "file")
      throw new ApiError("VALIDATION_FAILED", [{ name: "file", reason: "invalid" }]);
    throw error;
  }

  async create(actor: Actor, missionId: string, uploads: Upload[]): Promise<PhotoAnswer> {
    const { upload, type } = MissionPhotosService.checkFile(uploads);
    let at = this.now();

    // 3. dry run: nothing written, nothing scanned, nothing stored for a mission that cannot take the photo.
    const dry = await this.run(actor, missionId, at, null);
    if (dry.verdict === "ended") return NOT_STORED;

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
    at = this.now(); // M1: `scanned_at` is the time of the clean verdict, not of the start of the request

    // 5. the object, then the rows.
    const key = this.d.files.newKey("photo");
    try {
      await this.d.files.put(key, upload.bytes, type);
    } catch (error) {
      await this.forget(key);
      if (error instanceof FileStoreUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
      throw error;
    }
    try {
      const written = await this.run(actor, missionId, at, {
        key,
        type,
        size: upload.size,
        sha256: upload.sha256,
      });
      if (written.verdict === "stored" && written.photo)
        return { status: 201, body: { photo_id: written.photo } };
      // The mission ended between the dry run and the write (a cancel, a removal): nothing is stored.
      await this.forget(key);
      return NOT_STORED;
    } catch (error) {
      // The error may come from the COMMIT after the server kept the transaction (a cut connection): log the key first.
      this.log.error(
        `photo insert failed, removing the object (a commit may have succeeded): ${key}`,
      );
      await this.forget(key);
      throw error;
    }
  }

  private async forget(key: string): Promise<void> {
    await this.d.files
      .delete(key)
      .catch(() => this.log.error(`orphan object left after a failed photo: ${key}`));
  }

  private async run(
    actor: Actor,
    missionId: string,
    at: Date,
    file: { key: string; type: PhotoType; size: number; sha256: string } | null,
  ): Promise<{ verdict: "open" | "ended" | "stored"; photo: string | null }> {
    try {
      const row = (
        await this.d.db.withActor(actor, (tx) =>
          tx.execute(
            sql`select o_verdict, o_photo from core.create_mission_photo(${missionId}::uuid, ${file?.key ?? null}, ${file?.type ?? null},
                  ${file?.size ?? null}::integer, ${file?.sha256 ?? null}, ${at.toISOString()}::timestamptz)`,
          ),
        )
      ).rows[0] as { o_verdict: "open" | "ended" | "stored"; o_photo: string | null };
      return { verdict: row.o_verdict, photo: row.o_photo };
    } catch (error) {
      return this.dbError(error);
    }
  }

  /** `GET /v1/photos/{id}`: the roles are the guard's; the definer checks them again and finds the object key. */
  async read(actor: Actor, id: string): Promise<{ bytes: Buffer; type: string }> {
    let found: { o_key: string; o_mime: string };
    try {
      found = (
        await this.d.db.withActor(actor, (tx) =>
          tx.execute(sql`select o_key, o_mime from core.photo_file(${id}::uuid)`),
        )
      ).rows[0] as { o_key: string; o_mime: string };
    } catch (error) {
      return this.dbError(error);
    }
    try {
      return { bytes: await this.d.files.get(found.o_key), type: found.o_mime };
    } catch (error) {
      // The contract of GET /v1/photos/{id} documents no 503 (only 500): a store outage is its standard server error.
      if (error instanceof FileStoreUnavailable) throw new ApiError("INTERNAL_ERROR");
      throw error;
    }
  }
}
