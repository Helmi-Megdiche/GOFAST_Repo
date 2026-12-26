import type { components } from "@fastgo/contract";
import {
  CLAIM_DUE_SOON_HOURS,
  CLAIM_LATE_REASON_MAX_CHARS,
  CLAIM_TEMPLATE_TITLE_MAX_CHARS,
  type ClaimStatus,
  claimAnswerDueMs,
  claimMessageProblem,
  claimReportDeadlineMs,
  claimStateOf,
  hasReportDelay,
  isClaimCategory,
  isStorableTimestamp,
  reopenableUntilMs,
} from "@fastgo/domain";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import {
  replyProblem,
  type TicketInput,
  type TicketMessage,
  type TicketMessageInput,
} from "./claims.service.ts";
import { findingFields, type Report, reportOf } from "./finding.ts";

// BO-12, R804, DR21: the claims as staff handle them. Rights, the agent's own scope, the audit log and what a note leaves untouched are
// the definers' of migration 0088.

type Schemas = components["schemas"];
export type StaffTicket = Schemas["StaffTicket"];
export type TicketQueuePage = Schemas["TicketQueuePage"];
export type TicketQueueView = Schemas["TicketQueueView"];
export type TicketAssignee = Schemas["TicketAssignee"];
export type TicketUpdate = Schemas["TicketUpdate"];
export type TicketTemplate = Schemas["TicketTemplate"];
export type TicketTemplateCreate = Schemas["TicketTemplateCreate"];
export type TicketTemplateUpdate = Schemas["TicketTemplateUpdate"];

type Stored = {
  status: "open" | "to_complete" | "resolved";
  waiting_since: string | null;
  first_closed_at: string | null;
  created_at: string;
  updated_at: string;
  /** R804: the claim's own times, kept from its opening; not answered. */
  claim_reopen_days: number;
  claim_answer_hours: number;
};
type Given = "state" | "answer_due_at" | "created_at" | "updated_at";
/** A queue line as `core.claim_queue` gives it; `key` is its place in the order of the view. */
export type QueueRow = Omit<Schemas["TicketQueueItem"], Given> &
  Stored & { key: [number, string, number] };
/** `core.claim_staff_view`. `loss_validated_at` is read to compute `report_due_at`, and not answered. */
export type StaffViewRow = Omit<StaffTicket, Given | "reopenable_until" | "report_due_at"> &
  Stored & { loss_validated_at: string | null };

export type QueueFilters = {
  view: TicketQueueView;
  category?: string;
  priority?: Schemas["TicketPriority"];
  /** BO-10: a company id, or a private customer's account id. */
  customer_record_id?: string;
  limit: number;
};

export interface StaffClaimsPort {
  queue(
    actor: Actor,
    q: QueueFilters & { dueBefore: Date; after: QueueRow["key"] | null },
    at: Date,
  ): Promise<{ items: QueueRow[]; counts: TicketQueuePage["counts"] }>;
  view(actor: Actor, ref: string, at: Date): Promise<StaffViewRow>;
  assignees(actor: Actor): Promise<TicketAssignee[]>;
  create(
    actor: Actor,
    v: { orderCode: string; category: string; body: string; files: string[] },
    at: Date,
    report?: Report,
  ): Promise<{ outcome: "created"; ref: string } | { outcome: "orderNotFound" }>;
  reply(
    actor: Actor,
    ref: string,
    v: { body: string; internal: boolean; awaitsClient: boolean; files: string[] },
    at: Date,
  ): Promise<
    | { outcome: "replied"; id: string; createdAt: Date; attachments: TicketMessage["attachments"] }
    | { outcome: "resolved" | "archived" | "noClientChannel" }
  >;
  /** With `report`, the finding is judged in the transaction of the update, against the instant the claim was opened. */
  update(
    actor: Actor,
    ref: string,
    changes: TicketUpdate,
    at: Date,
    report?: (reportedAt: Date) => Report,
  ): Promise<StaffViewRow>;
  templates(actor: Actor): Promise<TicketTemplate[]>;
  createTemplate(actor: Actor, v: TicketTemplateCreate, at: Date): Promise<TicketTemplate>;
  updateTemplate(
    actor: Actor,
    id: string,
    changes: TicketTemplateUpdate,
    at: Date,
  ): Promise<TicketTemplate>;
}

const HOUR = 3_600_000;
const STATUS: Record<Stored["status"], ClaimStatus> = {
  open: "open",
  to_complete: "toComplete",
  resolved: "resolved",
};
const iso = (v: string): string => new Date(v).toISOString();
const isoOrNull = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();
const msOrNull = (v: string | null | undefined): number | null => (v ? Date.parse(v) : null);

const invalid = (name: string, reason: string) =>
  new ApiError("VALIDATION_FAILED", [{ name, reason }]);
const check = (fields: FieldError[]): void => {
  if (fields.length > 0) throw new ApiError("VALIDATION_FAILED", fields);
};

/** A timestamp as PostgreSQL writes one in a key (`2026-12-22 10:00:00.5+00`), or `infinity`. PostgreSQL refuses an offset of 16 h or more. */
const PG_TIME = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d{1,6})?)([+-](?:0\d|1[0-5]))(:[0-5]\d)?$/;
const isKeyTime = (v: unknown): v is string => {
  if (v === "infinity") return true;
  const m = typeof v === "string" ? PG_TIME.exec(v) : null;
  return !!m && isStorableTimestamp(`${m[1]}T${m[2]}${m[3]}${m[4] ?? ":00"}`);
};

const cursorOf = (view: TicketQueueView, key: QueueRow["key"]): string =>
  Buffer.from(JSON.stringify({ view, key })).toString("base64url");

/** RV-22: a cursor this API did not give for this view is a 400, never a cast the database fails. */
const readCursor = (view: TicketQueueView, cursor: string): QueueRow["key"] => {
  let read: unknown;
  try {
    read = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw invalid("cursor", "invalid");
  }
  const { view: of, key } = (read ?? {}) as { view?: unknown; key?: unknown };
  if (of !== view || !Array.isArray(key) || key.length !== 3) throw invalid("cursor", "invalid");
  const [rank, at, n] = key as unknown[];
  if (![0, 1, 2].includes(rank as number) || !isKeyTime(at)) throw invalid("cursor", "invalid");
  if (!Number.isSafeInteger(n) || (n as number) < 1) throw invalid("cursor", "invalid");
  return [rank as number, at, n as number];
};

const TEXTS = ["title", "body_fr", "body_ar", "body_en"] as const;
/** The template texts as they are stored: trimmed, checked by code points; 400 on one PostgreSQL cannot hold. */
const stored = <T extends TicketTemplateUpdate>(body: T): T => {
  const out = { ...body };
  const bad: FieldError[] = [];
  for (const k of TEXTS) {
    const sent = body[k];
    if (typeof sent !== "string") continue;
    const reason = /\p{Surrogate}/u.test(sent)
      ? "invalid"
      : claimMessageProblem(sent, k === "title" ? CLAIM_TEMPLATE_TITLE_MAX_CHARS : undefined);
    if (reason) bad.push({ name: k, reason });
    out[k] = sent.trim();
  }
  check(bad);
  return out;
};

/** The fields that state a finding when a claim moves to damage or loss. */
const FINDING_FIELDS = ["found_on", "found_time", "late_reason"] as const;

/** The 400s on those fields, all answered before the database. */
function findingUpdateFields(body: TicketUpdate): FieldError[] {
  const sent = FINDING_FIELDS.filter((name) => body[name] !== undefined);
  if (sent.length === 0) return [];
  const { category } = body;
  if (category === undefined || !hasReportDelay(category))
    return sent.map((name) => ({ name, reason: "notAllowed" }));
  if (body.found_on === undefined) return [{ name: "found_on", reason: "required" }];
  const late =
    body.late_reason === undefined
      ? null
      : claimMessageProblem(body.late_reason, CLAIM_LATE_REASON_MAX_CHARS);
  return [
    ...findingFields({ ...body, category }),
    ...(late ? [{ name: "late_reason", reason: late }] : []),
  ];
}

/** A row without what the database gives only to decide: the API derives the answer's own fields from it. */
const answered = <T extends Stored>(row: T) =>
  Object.fromEntries(Object.entries(row).filter(([k]) => !ONLY_STORED.has(k))) as Omit<
    T,
    keyof Stored | "key" | "loss_validated_at"
  >;
const ONLY_STORED = new Set([
  "key",
  "status",
  "waiting_since",
  "first_closed_at",
  "created_at",
  "updated_at",
  "loss_validated_at",
  "claim_reopen_days",
  "claim_answer_hours",
]);

export class StaffClaimsService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: StaffClaimsPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  private shared(r: Stored, at: Date) {
    const state = claimStateOf(
      { status: STATUS[r.status], closedAt: r.first_closed_at, reopenDays: r.claim_reopen_days },
      at.getTime(),
    );
    return {
      state: state === "toComplete" ? ("to_complete" as const) : state,
      answer_due_at: isoOrNull(
        claimAnswerDueMs(
          r.waiting_since === null ? null : Date.parse(r.waiting_since),
          r.claim_answer_hours,
        ),
      ),
      created_at: iso(r.created_at),
      updated_at: iso(r.updated_at),
    };
  }

  private ticket(row: StaffViewRow, at: Date): StaffTicket {
    const { first_closed_at, loss_validated_at, claim_reopen_days } = row;
    const rest = answered(row);
    const facts = this.shared(row, at);
    return {
      ...rest,
      ...facts,
      // null for a contact request, which has no delay
      report_due_at:
        row.report_delay_hours === null
          ? null
          : isoOrNull(
              claimReportDeadlineMs(
                {
                  category: row.category,
                  finding: row.found_on
                    ? { foundOn: row.found_on, foundTime: row.found_time }
                    : null,
                  deliveredAtMs: msOrNull(row.order?.delivered_at),
                  lossValidatedAtMs: msOrNull(loss_validated_at),
                },
                row.report_delay_hours,
              ),
            ),
      reopenable_until:
        facts.state === "resolved"
          ? isoOrNull(
              reopenableUntilMs({
                status: "resolved",
                closedAt: first_closed_at,
                reopenDays: claim_reopen_days,
              }),
            )
          : null,
      credit: row.credit && {
        ...row.credit,
        credit_notes: row.credit.credit_notes.map((n) => ({
          ...n,
          proposed_at: iso(n.proposed_at),
        })),
      },
      order: row.order && {
        ...row.order,
        delivered_at: row.order.delivered_at && iso(row.order.delivered_at),
      },
      messages: row.messages.map((m) => ({ ...m, created_at: iso(m.created_at) })),
    };
  }

  async queue(actor: Actor, q: QueueFilters & { cursor?: string }): Promise<TicketQueuePage> {
    const { cursor, ...filters } = q;
    const after = cursor === undefined ? null : readCursor(q.view, cursor);
    const at = this.now();
    // Late or due soon: the answer (by each claim's own hours) is due within the margin from now.
    const dueBefore = new Date(at.getTime() + CLAIM_DUE_SOON_HOURS * HOUR);
    const { items, counts } = await this.d.port.queue(actor, { ...filters, dueBefore, after }, at);
    const page = items.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => ({ ...answered(row), ...this.shared(row, at) })),
      counts,
      next_cursor: items.length > q.limit && last ? cursorOf(q.view, last.key) : null,
    };
  }

  async get(actor: Actor, ref: string): Promise<StaffTicket> {
    const at = this.now();
    return this.ticket(await this.d.port.view(actor, ref, at), at);
  }

  assignees(actor: Actor): Promise<TicketAssignee[]> {
    return this.d.port.assignees(actor);
  }

  async create(actor: Actor, body: TicketInput): Promise<{ ref: string }> {
    const reason = claimMessageProblem(body.message);
    const late =
      body.late_reason === undefined
        ? null
        : claimMessageProblem(body.late_reason, CLAIM_LATE_REASON_MAX_CHARS);
    check([
      ...(isClaimCategory(body.category) ? [] : [{ name: "category", reason: "categoryInvalid" }]),
      ...(reason ? [{ name: "message", reason }] : []),
      ...(isClaimCategory(body.category) ? findingFields(body) : []),
      ...(late ? [{ name: "late_reason", reason: late }] : []),
    ]);
    const at = this.now();
    const r = await this.d.port.create(
      actor,
      {
        orderCode: body.order_code,
        category: body.category,
        body: body.message.trim(),
        files: body.attachment_ids ?? [],
      },
      at,
      reportOf(body, body.late_reason?.trim() ?? null, at),
    );
    if (r.outcome === "orderNotFound")
      throw new ApiError("RULE_REFUSED", [{ name: "order_code", reason: "orderNotFound" }]);
    return { ref: r.ref };
  }

  async reply(actor: Actor, ref: string, body: TicketMessageInput): Promise<TicketMessage> {
    const reason = replyProblem(body.message);
    check([
      ...(reason ? [{ name: "message", reason }] : []),
      ...(body.internal && body.awaits_client
        ? [{ name: "awaits_client", reason: "invalid" }]
        : []),
    ]);
    const text = body.message.trim();
    const r = await this.d.port.reply(
      actor,
      ref,
      {
        body: text,
        internal: body.internal ?? false,
        awaitsClient: body.awaits_client ?? false,
        files: body.attachment_ids ?? [],
      },
      this.now(),
    );
    if (r.outcome === "noClientChannel")
      throw new ApiError("RULE_REFUSED", [{ name: "internal", reason: "noClientChannel" }]);
    if (r.outcome !== "replied")
      throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: r.outcome }]);
    return {
      id: r.id,
      author: "staff",
      body: text,
      created_at: r.createdAt.toISOString(),
      attachments: r.attachments,
    };
  }

  async update(actor: Actor, ref: string, body: TicketUpdate): Promise<StaffTicket> {
    // `contact` is left to the definer: the category a contact request already has is no change, any other use of it is refused there.
    if (
      body.category !== undefined &&
      body.category !== "contact" &&
      !isClaimCategory(body.category)
    )
      throw invalid("category", "categoryInvalid");
    check(findingUpdateFields(body));
    const changes = body.assignee_id
      ? { ...body, assignee_id: body.assignee_id.toLowerCase() }
      : body;
    const at = this.now();
    const { category, found_on, found_time, late_reason } = body;
    const report =
      category === undefined || found_on === undefined
        ? undefined
        : (reportedAt: Date) =>
            reportOf(
              { category, found_on, found_time },
              late_reason?.trim() ?? null,
              at,
              reportedAt,
            )!;
    return this.ticket(await this.d.port.update(actor, ref, changes, at, report), at);
  }

  templates(actor: Actor): Promise<TicketTemplate[]> {
    return this.d.port.templates(actor);
  }

  async createTemplate(actor: Actor, body: TicketTemplateCreate): Promise<TicketTemplate> {
    return this.d.port.createTemplate(actor, stored(body), this.now());
  }

  async updateTemplate(
    actor: Actor,
    id: string,
    body: TicketTemplateUpdate,
  ): Promise<TicketTemplate> {
    return this.d.port.updateTemplate(actor, id, stored(body), this.now());
  }
}
