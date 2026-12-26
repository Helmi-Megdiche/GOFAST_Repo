import type { components } from "@fastgo/contract";
import { normalizePhone } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { bad, check } from "../me/me.service.ts";
import { identityErrors, oneLine } from "../merchants/company-identity.ts";
import { readNameCursor } from "../merchants/name-cursor.ts";

// BOR7 (BO-10, DR12, DR13): the customers as the back-office reads and writes them. Who may see what, the figures and the rules of a change are the
// database's (0095); this class refuses what the input alone decides (RV-22).

export type CustomerRecordOut = components["schemas"]["CustomerRecord"];
export type CustomerRecordPageOut = components["schemas"]["CustomerRecordPage"];
export type CustomerRecordViewIn = components["schemas"]["CustomerRecordView"];
export type CustomerSuspensionReasonIn = components["schemas"]["CustomerSuspensionReason"];
export type CustomerRecordUpdateIn = components["schemas"]["CustomerRecordUpdate"];
// The generated types make the defaulted fields required; a body that omits them reaches the service as is (the guard does not apply defaults).
export type CustomerRecordCreateIn = Omit<
  components["schemas"]["CustomerRecordCreate"],
  "email" | "tax_number" | "billing_address" | "locale"
> & {
  email?: string | null;
  tax_number?: string | null;
  billing_address?: string | null;
  locale?: components["schemas"]["Locale"];
};
/** A create as the database takes it: trimmed, every field there. */
export type CustomerRecordNew = {
  kind: components["schemas"]["CustomerRecordKind"];
  name: string;
  contact_name: string | null;
  phone: string;
  email: string | null;
  tax_number: string | null;
  billing_address: string | null;
  locale: components["schemas"]["Locale"];
};

export type RecordListIn = {
  view?: CustomerRecordViewIn;
  q?: string;
  cursor?: string;
  limit: number;
};

export type RecordListQuery = {
  view?: CustomerRecordViewIn;
  /** LIKE patterns already escaped (`\` is the escape character), and the exact phone in E.164 when the text is one. */
  search?: { name: string; taxNumber: string; phone: string };
  /** `[name, id]` of the last record of the page before. */
  after?: [string, string];
  limit: number;
  at: Date;
};

export interface RecordsPort {
  list(actor: Actor, q: RecordListQuery): Promise<CustomerRecordPageOut>;
  /** null when there is no such record. */
  get(actor: Actor, id: string, at: Date): Promise<CustomerRecordOut | null>;
  create(actor: Actor, body: CustomerRecordNew, at: Date): Promise<CustomerRecordOut>;
  /** Only the fields present in `body` are sent. */
  update(
    actor: Actor,
    id: string,
    body: CustomerRecordUpdateIn,
    at: Date,
  ): Promise<CustomerRecordOut>;
  /** BOR8: suspends (`suspended`) or reopens; the database checks the role and the state, and writes the audit line. */
  setSuspension(
    actor: Actor,
    id: string,
    suspended: boolean,
    reason: string,
    at: Date,
  ): Promise<CustomerRecordOut>;
  /** QH2: closes the account of a person removed from the company; the database checks the role and the rules, and writes the audit line. */
  closeFormerMember(
    actor: Actor,
    id: string,
    accountId: string,
    at: Date,
  ): Promise<CustomerRecordOut>;
}

/** Rows DR02 and DR14: they read no money. */
const NO_FINANCE = new Set<Actor["role"]>(["agent", "customer_service"]);

const invalid = (name: string): ApiError =>
  new ApiError("VALIDATION_FAILED", [{ name, reason: "invalid" }]);

const trimmed = <T extends string | null | undefined>(v: T): T =>
  (typeof v === "string" ? v.trim() : v) as T;

export class RecordsService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      port: RecordsPort;
      sessions?: { destroyAll(accountId: string): Promise<unknown> };
      warn?: (message: string) => void;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  async list(
    actor: Actor,
    { view, q, cursor, limit }: RecordListIn,
  ): Promise<CustomerRecordPageOut> {
    if ((view === "overdue" || view === "to_approve") && NO_FINANCE.has(actor.role))
      throw new ApiError("ACCESS_DENIED");
    const text = q?.trim() ?? "";
    // PostgreSQL refuses NUL in a text value.
    if (text.includes("\0")) throw invalid("q");
    const after = cursor ? readNameCursor(cursor) : undefined;
    if (after === null) throw invalid("cursor");
    const escaped = text.replace(/[\\%_]/g, (c) => `\\${c}`);
    return this.d.port.list(actor, {
      view,
      search: text
        ? { name: `%${escaped}%`, taxNumber: `${escaped}%`, phone: normalizePhone(text) ?? text }
        : undefined,
      after,
      limit,
      at: this.now(),
    });
  }

  async get(actor: Actor, id: string): Promise<CustomerRecordOut> {
    const record = await this.d.port.get(actor, id, this.now());
    if (!record) throw new ApiError("NOT_FOUND");
    return record;
  }

  async create(actor: Actor, body: CustomerRecordCreateIn): Promise<CustomerRecordOut> {
    const merchant = body.kind === "merchant";
    if (merchant && body.contact_name === undefined)
      throw new ApiError("VALIDATION_FAILED", [{ name: "contact_name", reason: "required" }]);
    if (!merchant && body.contact_name !== undefined) throw invalid("contact_name");
    if (!merchant && (body.tax_number ?? null) !== null) throw invalid("tax_number");
    if (!merchant && (body.billing_address ?? null) !== null) throw invalid("billing_address");
    check([
      ...bad("name", body.name, true),
      ...bad("contact_name", body.contact_name, merchant),
      ...identityErrors(body),
      ...bad("email", body.email ?? undefined, false),
    ]);
    return this.d.port.create(
      actor,
      {
        kind: body.kind,
        name: body.name.trim(),
        contact_name: trimmed(body.contact_name) ?? null,
        phone: body.phone,
        email: body.email ?? null,
        tax_number: oneLine(body.tax_number ?? null),
        billing_address: body.billing_address ?? null,
        locale: body.locale ?? "fr",
      },
      this.now(),
    );
  }

  async update(actor: Actor, id: string, body: CustomerRecordUpdateIn): Promise<CustomerRecordOut> {
    const sent = { ...body };
    check([
      ...("name" in sent ? bad("name", sent.name, true) : []),
      ...("contact_name" in sent ? bad("contact_name", sent.contact_name, true) : []),
      ...identityErrors(sent),
      ...bad("email", sent.email ?? undefined, false),
    ]);
    if (sent.name !== undefined) sent.name = sent.name.trim();
    if (sent.contact_name !== undefined) sent.contact_name = sent.contact_name.trim();
    if (sent.tax_number !== undefined) sent.tax_number = oneLine(sent.tax_number);
    return this.d.port.update(actor, id, sent, this.now());
  }

  suspend(actor: Actor, id: string, reason: string): Promise<CustomerRecordOut> {
    return this.setSuspension(actor, id, true, reason);
  }

  reopen(actor: Actor, id: string, reason: string): Promise<CustomerRecordOut> {
    return this.setSuspension(actor, id, false, reason);
  }

  async closeFormerMember(actor: Actor, id: string, accountId: string): Promise<CustomerRecordOut> {
    const record = await this.d.port.closeFormerMember(actor, id, accountId, this.now());
    // After the commit, as when the person closes alone: best effort, the stored status refuses the sessions.
    try {
      await this.d.sessions?.destroyAll(accountId);
    } catch {
      this.d.warn?.(
        "close: the sessions of the closed account could not be destroyed; the stored status refuses them",
      );
    }
    return record;
  }

  private async setSuspension(
    actor: Actor,
    id: string,
    suspended: boolean,
    reason: string,
  ): Promise<CustomerRecordOut> {
    check(bad("reason", reason, true));
    return this.d.port.setSuspension(actor, id, suspended, reason.trim(), this.now());
  }
}
