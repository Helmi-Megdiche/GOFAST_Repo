import type { components, paths } from "@fastgo/contract";
import { CLAIM_CATEGORIES, hasReportDelay, rightOf, type BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import {
  failureOf,
  readOne,
  sendStep,
  type Failure,
  type ListAnswer,
  type OneAnswer,
  type StepAnswerOf,
} from "./answers";
import type { ApiClient } from "./api";
import { todayTunis } from "./dates";

// BO-12 R801-R804 DR21 DR22: the claims as staff handle them (A15, A16).

type Schemas = components["schemas"];
export type QueueItem = Schemas["TicketQueueItem"];
export type QueueCounts = Schemas["TicketQueueCounts"];
export type QueueView = Schemas["TicketQueueView"];
export type Priority = Schemas["TicketPriority"];
export type Ticket = Schemas["StaffTicket"];
export type TicketMessage = Schemas["StaffTicketMessage"];
export type TicketCredit = Schemas["StaffTicketCredit"];
export type CreditInvoice = Schemas["StaffTicketCreditInvoice"];
export type Template = Schemas["TicketTemplate"];
export type TemplateBody = Schemas["TicketTemplateCreate"];
export type TemplateChange = Schemas["TicketTemplateUpdate"];
export type TicketChange = Schemas["TicketUpdate"];
export type Assignee = Schemas["TicketAssignee"];
export type Proof = Schemas["OrderProof"];
export type MessageInput = Schemas["TicketMessageInput"];
export type QueueQuery = NonNullable<paths["/v1/tickets/queue"]["get"]["parameters"]["query"]>;

// ---- Who does what (the matrix only) -------------------------------------------------------------------------------------------

export const canReadClaims = (role: BackofficeRole): boolean => rightOf(role, "DR21") !== "–";
export const canActOnClaims = (role: BackofficeRole): boolean =>
  ["G", "A"].includes(rightOf(role, "DR21"));
/** DR21 "G". An agent ("A") only takes a claim for themself or gives it back. */
export const canAssignAnyone = (role: BackofficeRole): boolean => rightOf(role, "DR21") === "G";
export const canManageTemplates = (role: BackofficeRole): boolean => rightOf(role, "DR21") === "G";
export const canProposeFromClaim = (role: BackofficeRole): boolean => rightOf(role, "DR22") !== "–";
export const canReadOrderFile = (role: BackofficeRole): boolean => rightOf(role, "DR03") !== "–";

// ---- Rules shown on screen -----------------------------------------------------------------------------------------------------

const HOUR = 3_600_000;

/**
 * R801, for a damage or a loss: whether it was opened by the server's `report_due_at`. "noDate": nothing to count from. Null: another
 * subject, no line.
 */
export const reportLine = (
  ticket: Pick<Ticket, "category" | "created_at" | "report_due_at">,
): "within" | "after" | "noDate" | null => {
  if (!hasReportDelay(ticket.category)) return null;
  if (ticket.report_due_at === null) return "noDate";
  return Date.parse(ticket.created_at) > Date.parse(ticket.report_due_at) ? "after" : "within";
};

export type Due =
  | { kind: "late" }
  | { kind: "minutes"; minutes: number }
  | { kind: "hours"; hours: number; minutes: number }
  | { kind: "tomorrow" | "date"; at: string };

/** How far R804's answer is: counted on the same Tunis day, then "tomorrow", then the date. */
export function dueIn(answerDueAt: string | null, now: number): Due | null {
  if (answerDueAt === null) return null;
  const at = Date.parse(answerDueAt);
  if (at <= now) return { kind: "late" };
  const day = todayTunis(new Date(at));
  if (day !== todayTunis(new Date(now)))
    return {
      kind: day === todayTunis(new Date(now + 24 * HOUR)) ? "tomorrow" : "date",
      at: answerDueAt,
    };
  const total = Math.ceil((at - now) / 60_000);
  return total < 60
    ? { kind: "minutes", minutes: total }
    : { kind: "hours", hours: Math.floor(total / 60), minutes: total % 60 };
}

/** R802 and R602: never above what is left of the claim cap, nor of the invoice. */
export const maxCredit = (
  credit: Pick<TicketCredit, "left_millimes">,
  invoice: Pick<CreditInvoice, "creditable_millimes">,
): number => Math.min(credit.left_millimes, invoice.creditable_millimes);

export const templateBody = (
  template: Pick<Template, "body_fr" | "body_ar" | "body_en">,
  locale: Locale,
): string => template[`body_${locale}`] ?? template.body_fr;

// ---- Filters -------------------------------------------------------------------------------------------------------------------

export const QUEUE_VIEWS = ["open", "mine", "due_soon", "resolved", "archived"] as const;
export const PRIORITIES = ["critical", "high", "normal"] as const;
export const FILTER_CATEGORIES = [...CLAIM_CATEGORIES, "contact"] as const;
export type ClaimFilters = {
  view: QueueView;
  category: (typeof FILTER_CATEGORIES)[number] | null;
  priority: Priority | null;
};

export function parseClaimFilters(params: URLSearchParams): ClaimFilters {
  return {
    view: QUEUE_VIEWS.find((v) => v === params.get("vue")) ?? "open",
    category: FILTER_CATEGORIES.find((c) => c === params.get("categorie")) ?? null,
    priority: PRIORITIES.find((p) => p === params.get("priorite")) ?? null,
  };
}

export function claimFiltersToSearch(f: ClaimFilters): string {
  const params = new URLSearchParams();
  if (f.view !== "open") params.set("vue", f.view);
  if (f.category) params.set("categorie", f.category);
  if (f.priority) params.set("priorite", f.priority);
  return params.toString();
}

export function queueQuery(f: ClaimFilters): QueueQuery {
  const query: QueueQuery = { view: f.view };
  if (f.category) query.category = f.category;
  if (f.priority) query.priority = f.priority;
  return query;
}

// ---- Refusals ------------------------------------------------------------------------------------------------------------------

const CONFLICTS = ["busy", "archived", "resolved"] as const;
const RULES = [
  "assigneeInvalid",
  "contactCategory",
  "noClientChannel",
  "orderNotFound",
  "exceedsInvoice",
  "exceedsClaimCap",
  "invoiceNotOfOrder",
  "ticketInvalid",
  "reasonRequired",
  "titleTaken",
  "required",
  "attachmentNotFound",
] as const;

/** R801: the refusals of the finding, on `found_on` (or `found_time`). */
const FINDING = {
  required: "foundOnRequired",
  invalid: "foundOnInvalid",
  inFuture: "foundInFuture",
  beforePickup: "foundBeforePickup",
  alreadyStated: "foundAlreadyStated",
  reportedLate: "reportedLate",
} as const;

/** Why a step was refused: a key of `backoffice.claims.errors`. */
export type ClaimRefusal =
  | (typeof CONFLICTS)[number]
  | (typeof RULES)[number]
  | (typeof FINDING)[keyof typeof FINDING]
  | "forbidden"
  | "notFound"
  | "keyReused"
  | "stale"
  | "invalid";
export type ClaimStep<T> = StepAnswerOf<T, ClaimRefusal>;

export function claimRefusalOf(status: number, body: unknown): ClaimRefusal | null {
  const error = (
    body as { error?: { code?: string; fields?: { name?: string; reason?: string }[] } } | undefined
  )?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) {
    if (error?.code === "KEY_REUSED") return "keyReused";
    return CONFLICTS.find((r) => reasons.includes(r)) ?? "stale";
  }
  const found = error?.fields?.find((f) => f.name === "found_on" || f.name === "found_time");
  if (found && found.reason! in FINDING) return FINDING[found.reason as keyof typeof FINDING];
  if (status === 400 || status === 422) return RULES.find((r) => reasons.includes(r)) ?? "invalid";
  return null;
}

// ---- Reads and steps -----------------------------------------------------------------------------------------------------------

export type QueueAnswer =
  | (Extract<ListAnswer<QueueItem>, { status: "ok" }> & { counts: QueueCounts })
  | { status: "rejected" }
  | Failure;

export async function fetchQueue(
  client: ApiClient,
  query: QueueQuery,
  cursor?: string,
): Promise<QueueAnswer> {
  try {
    const { data, response } = await client.GET("/v1/tickets/queue", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    if (response.ok && data)
      return { status: "ok", items: data.items, nextCursor: data.next_cursor, counts: data.counts };
    if (response.status === 400) return { status: "rejected" };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchTicket = (client: ApiClient, id: string): Promise<OneAnswer<Ticket>> =>
  readOne(() => client.GET("/v1/tickets/{id}/staff-view", { params: { path: { id } } }));

export const fetchAssignees = (client: ApiClient): Promise<OneAnswer<Assignee[]>> =>
  readOne(() => client.GET("/v1/tickets/assignees"));

export const fetchTemplates = (client: ApiClient): Promise<OneAnswer<Template[]>> =>
  readOne(() => client.GET("/v1/ticket-templates"));

export const fetchProofs = (
  client: ApiClient,
  id: string,
): Promise<OneAnswer<Schemas["OrderProofs"]>> =>
  readOne(() => client.GET("/v1/tickets/{id}/proofs", { params: { path: { id } } }));

export const proofImageHref = (ref: string, imageId: string): string =>
  `/v1/tickets/${ref}/proofs/${imageId}/image`;

const keyed = (key: string) => ({ header: { "Idempotency-Key": key } });

export const createTicket = (
  client: ApiClient,
  body: Schemas["TicketInput"],
  key: string,
): Promise<ClaimStep<Schemas["TicketCreated"]>> =>
  sendStep(() => client.POST("/v1/tickets", { params: keyed(key), body }), claimRefusalOf);

export const sendMessage = (
  client: ApiClient,
  id: string,
  body: MessageInput,
  key: string,
): Promise<ClaimStep<Schemas["TicketMessage"]>> =>
  sendStep(
    () =>
      client.POST("/v1/tickets/{id}/messages", {
        params: { path: { id }, ...keyed(key) },
        body,
      }),
    claimRefusalOf,
  );

export const updateTicket = (
  client: ApiClient,
  id: string,
  body: TicketChange,
): Promise<ClaimStep<Ticket>> =>
  sendStep(
    () => client.PATCH("/v1/tickets/{id}", { params: { path: { id } }, body }),
    claimRefusalOf,
  );

export const createTemplate = (
  client: ApiClient,
  body: TemplateBody,
  key: string,
): Promise<ClaimStep<Template>> =>
  sendStep(() => client.POST("/v1/ticket-templates", { params: keyed(key), body }), claimRefusalOf);

export const updateTemplate = (
  client: ApiClient,
  id: string,
  body: TemplateChange,
): Promise<ClaimStep<Template>> =>
  sendStep(
    () => client.PATCH("/v1/ticket-templates/{id}", { params: { path: { id } }, body }),
    claimRefusalOf,
  );

/** R803, first step, from the claim: `ticket_ref` links the note and applies the cap of R802. */
export const proposeFromClaim = (
  client: ApiClient,
  body: Schemas["CreditNoteCreate"],
  key: string,
): Promise<ClaimStep<Schemas["CreditNote"]>> =>
  sendStep(() => client.POST("/v1/credit-notes", { params: keyed(key), body }), claimRefusalOf);
