import type { components } from "@fastgo/contract";
import { DOCUMENTS, type DocumentUploadKind, isStorableTimestamp } from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import { isDbFault } from "../claims/db-fault.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import type { DriverApplicationsService } from "../driver-applications/driver-applications.service.ts";
import { cleanFileName } from "../files/file-name.ts";
import { type FileReader, type FileStore, FileStoreUnavailable } from "../files/file-store.ts";
import type { VirusScanner } from "../files/scan.ts";
import { checkSingleFile, forgetObject, putOrForget, scanOrUnavailable } from "../files/upload.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";
import { ApiError } from "../http/errors.ts";
import type { Upload } from "../http/multipart.ts";
import type { Actor } from "../http/session.ts";
import type { InvoiceDocumentsService, Lang } from "../invoices/documents.service.ts";
import type { CodPayoutsService } from "../merchants/cod-payouts.service.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type { DocumentRow, DocumentsRepo, NewDocument } from "./documents.repo.ts";

type Schemas = components["schemas"];
export type Document = Schemas["Document"];
export type DocumentFile = { bytes: Buffer; type: string; name: string };

export type ListQuery = {
  kinds?: string[];
  q?: string;
  matchKinds?: string[];
  linkType?: string;
  linkId?: string;
  cursor?: string;
  limit: number;
};

const invalid = (name: string, reason: string) =>
  new ApiError("VALIDATION_FAILED", [{ name, reason }]);
/** RV-22: no text of the database holds a NUL. */
const textOf = (q: string | undefined): string => {
  if (q?.includes("\u0000")) throw invalid("q", "invalid");
  return q?.trim() ?? "";
};
const notFound = () => new ApiError("NOT_FOUND");

/** The definers' refusals as the contract's errors; a fault of the database itself stays a 500. */
async function guarded<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (pgCode(error) === "22023" && pgHint(error) === "linkNotFound")
      throw new ApiError("RULE_REFUSED", [{ name: "link_id", reason: "linkNotFound" }]);
    // GES-07: the receipt of a closed accounting month stays.
    if (pgCode(error) === "55000" && pgHint(error) === "monthClosed")
      throw new ApiError("STATE_CONFLICT", [{ name: "id", reason: "monthClosed" }]);
    if (isDbFault(error)) throw error;
    throw definerErrorOf(error) ?? error;
  }
}

const document = (r: DocumentRow): Document => ({
  source: r.source as Document["source"],
  id: r.id,
  kind: r.kind as Document["kind"],
  name: r.name,
  content_type: r.content_type as Document["content_type"],
  link: { type: r.link_type as Document["link"]["type"], id: r.link_id, label: r.label },
  added_at: new Date(r.added_at).toISOString(),
  keep_months: r.keep_months === null ? null : Number(r.keep_months),
  expires_on: r.expires_on,
  can_remove: r.can_remove,
});

/**
 * GES-02 (DR31, screen A28): one list of the documents of eight sources; nothing is stored twice. Who reads what is the database's, by the
 * stored role (RV-19). An opening goes through the source's own reader and is written in the audit log. A document the caller may not
 * read answers like an unknown one.
 */
export class DocumentsService {
  private readonly log = new Logger("DocumentsService");
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      repo: DocumentsRepo;
      files: FileStore & FileReader;
      scanner: VirusScanner;
      invoices: InvoiceDocumentsService;
      applications: DriverApplicationsService;
      payouts: CodPayoutsService;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  private cursorOf(cursor: string): { at: string; id: string } {
    const m = TIMED_CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!m || !isStorableTimestamp(m[1]!)) throw invalid("cursor", "invalid");
    return { at: m[1]!, id: m[2]! };
  }

  async list(actor: Actor, query: ListQuery): Promise<Schemas["DocumentPage"]> {
    if (!query.linkType !== !query.linkId)
      throw invalid(query.linkType ? "link_id" : "link_type", "required");
    const text = textOf(query.q) || null;
    const rows = await guarded(
      this.d.repo.list(actor, {
        kinds: query.kinds ?? null,
        q: text,
        matchKinds: text === null ? null : (query.matchKinds ?? null),
        linkType: query.linkType ?? null,
        linkId: query.linkId ?? null,
        after: query.cursor ? this.cursorOf(query.cursor) : null,
        limit: query.limit + 1,
      }),
    );
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(document),
      next_cursor:
        rows.length > query.limit && last
          ? Buffer.from(`${last.added_at}|${last.id}`, "utf8").toString("base64url")
          : null,
    };
  }

  private async bytes(key: string): Promise<Buffer> {
    try {
      return await this.d.files.get(key);
    } catch (error) {
      if (error instanceof FileStoreUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
      throw error;
    }
  }

  private async read(actor: Actor, source: string, id: string, lang: Lang): Promise<DocumentFile> {
    if (source === "invoice" || source === "credit_note") {
      const file =
        source === "invoice"
          ? await this.d.invoices.invoice(actor, id, lang)
          : await this.d.invoices.creditNote(actor, id, lang);
      return { bytes: file.pdf, type: "application/pdf", name: file.fileName };
    }
    if (source === "driver_application") {
      const paper = await guarded(this.d.repo.paperOf(actor, id));
      if (!paper) throw notFound();
      // The existing reader of the paper: it writes the one audit entry of the opening.
      return this.d.applications.document(
        actor,
        paper.application_id,
        paper.kind as Schemas["DriverApplicationKind"],
      );
    }
    if (source === "claim_file" || source === "payment_proof" || source === "cod_statement")
      return this.readElsewhere(actor, source, id, lang);
    const found = await guarded(this.d.repo.object(actor, source as "proof" | "upload", id));
    if (!found) throw notFound();
    return { bytes: await this.bytes(found.key), type: found.type, name: found.name };
  }

  /** The three sources of other modules: the row gives the name, the source's own reader the file. */
  private async readElsewhere(
    actor: Actor,
    source: "claim_file" | "payment_proof" | "cod_statement",
    id: string,
    lang: Lang,
  ): Promise<DocumentFile> {
    const found = await guarded(this.d.repo.find(actor, source, id));
    if (!found) throw notFound();
    if (source === "cod_statement") {
      const file = await this.d.payouts.pdf(actor, id, lang);
      return { bytes: file.pdf, type: "application/pdf", name: file.fileName };
    }
    const key = await guarded(
      source === "claim_file"
        ? this.d.repo.claimFileKey(actor, found.label, id)
        : this.d.repo.paymentProofKey(actor, id),
    );
    if (!key) throw notFound();
    return { bytes: await this.bytes(key), type: found.content_type, name: found.name };
  }

  async open(actor: Actor, source: string, id: string, lang: Lang): Promise<DocumentFile> {
    try {
      const file = await this.read(actor, source, id, lang);
      // Before the bytes leave; the paper of an application is already written by its own reader.
      if (source !== "driver_application") await guarded(this.d.repo.opened(actor, source, id));
      return file;
    } catch (error) {
      // A source the role may not read is like a document that does not exist (the other services answer 403).
      if (error instanceof ApiError && error.code === "ACCESS_DENIED") throw notFound();
      throw error;
    }
  }

  async create(actor: Actor, body: Schemas["DocumentInput"], uploads: Upload[]): Promise<Document> {
    const { upload, type } = await checkSingleFile(uploads);
    const expiresOn = body.expires_on ?? null;
    const kind = body.kind as DocumentUploadKind;
    // The year 0000 is a date of the format and none of the database.
    if (expiresOn !== null && (!DOCUMENTS[kind].hasExpiry || expiresOn.startsWith("0000")))
      throw invalid("expires_on", "invalid");
    const entry: NewDocument = {
      kind,
      linkId: body.link_id,
      expiresOn,
      at: this.now().toISOString(),
      file: null,
    };
    await guarded(this.d.repo.check(actor, entry));
    if ((await scanOrUnavailable(this.d.scanner, upload.bytes)) === "infected")
      throw new ApiError("RULE_REFUSED", [{ name: "file", reason: "infected" }]);
    const key = this.d.files.newKey("document");
    await putOrForget(this.d.files, key, upload.bytes, type, this.log, "document upload");
    try {
      const file = {
        key,
        type,
        size: upload.size,
        sha256: upload.sha256,
        name: cleanFileName(upload.name, type),
      };
      return document(await guarded(this.d.repo.create(actor, { ...entry, file })));
    } catch (error) {
      // The error may come from a COMMIT the server kept (a cut connection): log the key first.
      this.log.error(
        `document upload insert failed, the object goes unless the commit may have succeeded: ${key}`,
      );
      await forgetObject(this.d.files, key, this.log, "document upload", error);
      throw error;
    }
  }

  async remove(actor: Actor, id: string): Promise<void> {
    await guarded(this.d.repo.remove(actor, id, this.now().toISOString()));
  }

  async links(actor: Actor, kind: string, q: string): Promise<Schemas["DocumentLinkOptionList"]> {
    return { items: await guarded(this.d.repo.links(actor, kind, textOf(q))) };
  }
}
