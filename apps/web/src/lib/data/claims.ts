import {
  attachmentError,
  type AttachmentError,
  canReopen,
  canReply,
  claimReportDeadlineMs,
  claimStateOf,
  fileError,
  findingProblem,
  hasReportDelay,
  type ClaimState,
  reopenableUntilMs,
  type Finding,
  type FindingProblem,
  type ServiceCode,
} from "@fastgo/domain";
import { now } from "../order/clock";
import { getAccountOrder, listAccountOrders, parcelsOf } from "./account-orders";
import { isClosedSession } from "./accounts";
import {
  CLAIM_CATEGORIES,
  TICKET_KEYS,
  TICKET_MESSAGES,
  TICKETS,
  type AttachmentMeta,
  type ClaimCategory,
  type Ticket,
  type TicketMessage,
} from "./claim-model";
import { mockDelay } from "./delay";
import { MOCK_CLAIM_FLAT_CAP_MILLIMES, MOCK_CLAIM_REOPEN_DAYS, MOCK_TERMS } from "./mock-rules";
import { seedBillingFixtures } from "./fixtures/billing";
import { getInvoice } from "./invoices";
import { consumeFailNext, readTable, writeRow } from "./mock-db";
import { STATUS_EVENTS, type StatusEvent } from "./order-model";
import { NetworkError } from "./orders";
import type { Session } from "./session";

/**
 * The client's claims (ESP-06, C06 and C07): `tickets` and `ticket_messages`. Every function is scoped
 * by `session.accountId`; another account's claim or order answers exactly like a missing one. A
 * claim never changes an order or a parcel ("un colis abîmé garde son état et ouvre une
 * réclamation"). Replay by key (ADR-6). No refund is ever computed here (R802, R803).
 */

/**
 * What the client sees: the three mockup statuses (H13) plus "archived" (R804), which is derived. GH-24 S1: the rule is the one of the API
 * (packages/domain/src/claims/state.ts): archived from exactly `closedAt` + its reopening days, or when `archivedAt` is set.
 */
export { claimStateOf, type ClaimState } from "@fastgo/domain";

/** The ticket with the reopening time of the mock (the API keeps it per claim). */
const timesOf = (ticket: Ticket) => ({ ...ticket, reopenDays: MOCK_CLAIM_REOPEN_DAYS });

/** Until when a closed claim can be reopened; null when it is not closed. */
const reopenableUntil = (ticket: Ticket): string | null => {
  const until = reopenableUntilMs(timesOf(ticket));
  return until === null ? null : new Date(until).toISOString();
};

function ownTicket(session: Session, ref: string): Ticket | null {
  seedBillingFixtures();
  const ticket = readTable<Ticket>(TICKETS)[ref];
  return ticket && ticket.ownerAccountId === session.accountId ? ticket : null;
}

const messagesOf = (ref: string): TicketMessage[] =>
  Object.values(readTable<TicketMessage>(TICKET_MESSAGES))
    .filter((m) => m.ticketRef === ref)
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));

export type ClaimRow = {
  ref: string;
  category: ClaimCategory;
  orderCode: string;
  state: ClaimState;
  updatedAt: string;
};

export type ClaimsPage = { items: ClaimRow[]; nextCursor: string | null };

/** The API's default page size (PROVISIONAL), so the mock pages as the API does. */
const PAGE = 20;

/** Mock of GET /v1/tickets: the account's claims, most recently updated first. The cursor is the last row's reference. */
export async function listClaims(session: Session, cursor?: string): Promise<ClaimsPage> {
  await mockDelay();
  if (consumeFailNext("listClaims")) throw new NetworkError();
  seedBillingFixtures();
  const at = now();
  const all = Object.values(readTable<Ticket>(TICKETS))
    .filter((ticket) => ticket.ownerAccountId === session.accountId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.ref.localeCompare(a.ref));
  const start = cursor ? all.findIndex((ticket) => ticket.ref === cursor) + 1 : 0;
  const items = all.slice(start, start + PAGE);
  return {
    items: items.map((ticket) => ({
      ref: ticket.ref,
      category: ticket.category,
      orderCode: ticket.orderCode,
      state: claimStateOf(timesOf(ticket), at),
      updatedAt: ticket.updatedAt,
    })),
    nextCursor: start + PAGE < all.length ? items[items.length - 1]!.ref : null,
  };
}

export type ClaimOrderInfo = {
  code: string;
  /** null: the source does not say (api, GET /v1/tickets/{id} has no order block). */
  service: ServiceCode | null;
  /** Api only: the value is not known here, so the rules block must not say "no declared value" (RV-28). */
  declaredValueUnknown?: true;
  /** R802: the declared value of the order's parcels, when there is one. Shown, never used in a refund. */
  declaredValueMillimes: number | null;
  /** R802: the amount of the order when nothing was declared; absent where it is not known. */
  flatCapMillimes?: number;
  /** When the last parcel was handed over, if any. */
  deliveredAt: string | null;
};

/** When a parcel of the order last reached a status; null when none did. */
function parcelDate(orderCode: string, status: "handed_over" | "lost"): string | null {
  const parcels = parcelsOf(orderCode);
  const dates = Object.values(readTable<StatusEvent>(STATUS_EVENTS))
    .filter(
      (event) =>
        event.subjectType === "parcel" &&
        event.toStatus === status &&
        parcels.some((p) => p.id === event.subjectId),
    )
    .map((event) => event.occurredAt)
    .sort();
  return dates.at(-1) ?? null;
}

function orderInfo(orderCode: string, service: ServiceCode): ClaimOrderInfo {
  const parcels = parcelsOf(orderCode);
  const declared = parcels.filter((p) => p.declaredValueMillimes !== null);
  return {
    code: orderCode,
    service,
    declaredValueMillimes: declared.length
      ? declared.reduce((sum, p) => sum + (p.declaredValueMillimes ?? 0), 0)
      : null,
    flatCapMillimes: MOCK_CLAIM_FLAT_CAP_MILLIMES,
    deliveredAt: parcelDate(orderCode, "handed_over"),
  };
}

export type ClaimMessageView = {
  id: string;
  from: "you" | "staff";
  at: string;
  body: string;
  attachments: AttachmentMeta[];
};

export type ClaimDetail = {
  ref: string;
  category: ClaimCategory;
  state: ClaimState;
  createdAt: string;
  updatedAt: string;
  invoiceNumber: string | null;
  /** R801: the stated day (YYYY-MM-DD, Tunis) and hour (HH:MM) of the finding; null when none was asked or known. */
  foundOn: string | null;
  foundTime: string | null;
  order: ClaimOrderInfo;
  /** R801: the hours its order had to report a damage or a loss. */
  reportDelayHours: number;
  /** R804: the hours within which this claim is answered. */
  answerHours: number;
  /** Only the messages the client may read (T30): the shape has no `isInternal` at all. */
  messages: ClaimMessageView[];
  /** R804: the closed claim can be reopened until this instant. */
  reopenableUntil: string | null;
  canReply: boolean;
  canReopen: boolean;
};

export type ClaimResult = { status: "found"; claim: ClaimDetail } | { status: "notFound" };

/** Mock of GET /v1/tickets/{ref}. */
export async function getClaim(session: Session, ref: string): Promise<ClaimResult> {
  await mockDelay();
  if (consumeFailNext("getClaim")) throw new NetworkError();
  const ticket = ownTicket(session, ref);
  if (!ticket) return { status: "notFound" };
  const order = getAccountOrder(session, ticket.orderCode);
  if ("notFound" in order) return { status: "notFound" };
  const state = claimStateOf(timesOf(ticket), now());
  return {
    status: "found",
    claim: {
      ref: ticket.ref,
      category: ticket.category,
      state,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      invoiceNumber: ticket.invoiceNumber,
      foundOn: ticket.foundOn ?? null,
      foundTime: ticket.foundTime ?? null,
      order: orderInfo(order.code, order.service),
      reportDelayHours: MOCK_TERMS.claimReportDelayHours,
      answerHours: MOCK_TERMS.claimAnswerHours,
      messages: messagesOf(ticket.ref)
        .filter((m) => !m.isInternal)
        .map((m) => ({
          id: m.id,
          from: m.author === "client" ? "you" : "staff",
          at: m.at,
          body: m.body,
          attachments: m.attachments,
        })),
      reopenableUntil: state === "resolved" ? reopenableUntil(ticket) : null,
      canReply: canReply(state),
      canReopen: canReopen(state),
    },
  };
}

// ── New claim (C07) ───────────────────────────────────────────────────────────────────────────

export type ClaimContext =
  | {
      status: "ready";
      /** The invoice contested from C05, when there is one. */
      invoiceNumber: string | null;
      /** The orders the client may pick from: the invoice's orders, or all of hers. */
      /** `createdAt` is not given for an invoice's orders on the API. */
      orders: { code: string; service: ServiceCode; createdAt?: string }[];
      /** The chosen order: from `commande`, or the only order of the invoice. */
      selected: ClaimOrderInfo | null;
      /** R801 R804: of a new claim; null where not known here (the delay is the order's own, the time is the catalog's). */
      reportDelayHours: number | null;
      answerHours: number | null;
    }
  | { status: "notFound" };

/**
 * What C07 needs to open: `commande` (an order code, from CMD-08 or the list) and `facture` (an
 * invoice number, from "Contester"). An order or invoice that is not hers answers `notFound`, like a
 * missing one. With an invoice of several orders, nothing is selected until the client picks one.
 */
export async function getClaimContext(
  session: Session,
  query: { commande: string | null; facture: string | null },
): Promise<ClaimContext> {
  await mockDelay();
  if (consumeFailNext("getClaimContext")) throw new NetworkError();
  let invoiceNumber: string | null = null;
  let allowed: string[] | null = null;
  if (query.facture) {
    const found = await getInvoice(session, query.facture);
    if (found.status !== "found" || found.kind !== "invoice") return { status: "notFound" };
    invoiceNumber = found.invoice.number;
    allowed = found.invoice.orderCodes;
  }
  const own = listAccountOrders(session).filter(
    (order) => !allowed || allowed.includes(order.code),
  );
  let selected: ClaimOrderInfo | null = null;
  if (query.commande) {
    const order = getAccountOrder(session, query.commande);
    if ("notFound" in order) return { status: "notFound" };
    if (allowed && !allowed.includes(order.code)) return { status: "notFound" };
    selected = orderInfo(order.code, order.service);
  } else if (allowed && own.length === 1) {
    selected = orderInfo(own[0]!.code, own[0]!.service);
  }
  return {
    status: "ready",
    invoiceNumber,
    orders: own.map((order) => ({
      code: order.code,
      service: order.service,
      createdAt: order.createdAt,
    })),
    selected,
    reportDelayHours: MOCK_TERMS.claimReportDelayHours,
    answerHours: MOCK_TERMS.claimAnswerHours,
  };
}

export type ClaimError =
  | "orderNotFound"
  | "invoiceNotFound"
  | "categoryInvalid"
  | "messageRequired"
  /** Api: a NUL character (400 on `message`). */
  | "messageInvalid"
  /** Api: the text as sent is over the cap (400 maxLength on `message`). */
  | "messageTooLong"
  /** Api: 403, the account may not do this (closed during the request). */
  | "accessDenied"
  /** Api: 429, the account opened too many claims in the last hour. Nothing was written. */
  | "wait"
  | "idempotencyConflict"
  /** Api: an upload of the request is older than 24 h or already sent (422 attachmentNotFound). */
  | "attachmentsExpired"
  /** R801, on the finding of a damage or a loss. */
  | "foundOnRequired"
  | "foundOnInvalid"
  | "foundInFuture"
  | "foundBeforePickup"
  /** The delay to report is over: nothing was written. */
  | "reportedLate"
  | `attachment.${AttachmentError}`;

type FindingError = Extract<ClaimError, `found${string}`>;

export const FINDING_ERRORS: Record<FindingProblem, FindingError> = {
  invalid: "foundOnInvalid",
  inFuture: "foundInFuture",
  beforePickup: "foundBeforePickup",
};

export type UploadResult =
  | { status: "uploaded"; attachment: AttachmentMeta }
  | {
      status: "refused";
      reason: "tooLarge" | "badType" | "pdfRefused" | "infected" | "tooManyUnsent" | "accessDenied";
    }
  | { status: "wait" }
  | { status: "unavailable" };

export type OpenResult =
  { status: "ok"; file: Blob } | { status: "notFound" } | { status: "unavailable" };

export type NewClaim = {
  orderCode: string;
  category: ClaimCategory;
  /** R801: for a damage or a loss only. */
  finding?: Finding;
  invoiceNumber: string | null;
  message: string;
  attachments: AttachmentMeta[];
};

export type CreateClaimResult =
  { status: "created"; ref: string; replay: boolean } | { status: "refused"; error: ClaimError };

const print = (value: unknown) => JSON.stringify(value);

function replayOf(
  key: string,
  fingerprint: string,
): { status: "same"; ref: string } | { status: "conflict" } | null {
  const known = readTable<{ fingerprint: string; ref: string }>(TICKET_KEYS)[key];
  if (!known) return null;
  return known.fingerprint === fingerprint
    ? { status: "same", ref: known.ref }
    : { status: "conflict" };
}

function nextRef(): string {
  const numbers = Object.keys(readTable<Ticket>(TICKETS)).map((ref) => Number(ref.slice(2)));
  return `T-${Math.max(2040, ...numbers.filter(Number.isFinite)) + 1}`;
}

/**
 * R801 as the server applies it (packages/domain/src/claims/report-delay.ts), on the mock's own facts: the creation of the order (no
 * pickup date is invented), the delivery and the loss of a parcel.
 */
function findingRefusal(
  order: { code: string; service: ServiceCode; createdAt: string },
  { category, finding }: NewClaim,
): ClaimError | null {
  if (!hasReportDelay(category)) return null;
  if (!finding) return "foundOnRequired";
  const atMs = now();
  const problem = findingProblem(finding, { atMs, earliestMs: Date.parse(order.createdAt) });
  if (problem) return FINDING_ERRORS[problem];
  const { deliveredAt } = orderInfo(order.code, order.service);
  const lostAt = parcelDate(order.code, "lost");
  const deadline = claimReportDeadlineMs(
    {
      category,
      finding,
      deliveredAtMs: deliveredAt === null ? null : Date.parse(deliveredAt),
      lossValidatedAtMs: lostAt === null ? null : Date.parse(lostAt),
    },
    MOCK_TERMS.claimReportDelayHours,
  );
  return deadline !== null && atMs > deadline ? "reportedLate" : null;
}

/**
 * Mock of POST /v1/tickets with an Idempotency-Key (ADR-6): the same key and request give the same
 * claim again. Every refusal comes before the first write. An order or invoice that is not hers is
 * `orderNotFound` / `invoiceNotFound`. The order and its parcels are never changed.
 */
export async function createClaim(
  session: Session,
  input: NewClaim,
  idempotencyKey: string,
): Promise<CreateClaimResult> {
  await mockDelay();
  if (consumeFailNext("createClaim")) throw new NetworkError();
  if (isClosedSession(session)) return { status: "refused", error: "orderNotFound" };
  seedBillingFixtures();
  const fingerprint = print(input);
  const known = replayOf(`${session.accountId}:${idempotencyKey}`, fingerprint);
  if (known?.status === "conflict") return { status: "refused", error: "idempotencyConflict" };
  if (known) return { status: "created", ref: known.ref, replay: true };

  if (!CLAIM_CATEGORIES.includes(input.category)) {
    return { status: "refused", error: "categoryInvalid" };
  }
  const order = getAccountOrder(session, input.orderCode);
  if ("notFound" in order) return { status: "refused", error: "orderNotFound" };
  if (input.invoiceNumber) {
    const invoice = await getInvoice(session, input.invoiceNumber);
    if (
      invoice.status !== "found" ||
      invoice.kind !== "invoice" ||
      !invoice.invoice.orderCodes.includes(order.code)
    ) {
      return { status: "refused", error: "invoiceNotFound" };
    }
  }
  if (!input.message.trim()) return { status: "refused", error: "messageRequired" };
  const late = findingRefusal(order, input);
  if (late) return { status: "refused", error: late };
  const problem = attachmentError(input.attachments);
  if (problem) return { status: "refused", error: `attachment.${problem}` };

  const at = new Date(now()).toISOString();
  const ref = nextRef();
  writeRow<Ticket>(TICKETS, ref, {
    ref,
    orderCode: order.code,
    ownerAccountId: session.accountId,
    openedBy: session.userId,
    category: input.category,
    status: "open",
    invoiceNumber: input.invoiceNumber,
    ...(hasReportDelay(input.category) && input.finding
      ? { foundOn: input.finding.foundOn, foundTime: input.finding.foundTime }
      : {}),
    createdAt: at,
    updatedAt: at,
    closedAt: null,
    archivedAt: null,
  });
  writeRow<TicketMessage>(TICKET_MESSAGES, `m-${ref}-1`, {
    id: `m-${ref}-1`,
    ticketRef: ref,
    author: "client",
    authorId: session.userId,
    body: input.message.trim(),
    at,
    isInternal: false,
    attachments: input.attachments,
  });
  writeRow(TICKET_KEYS, `${session.accountId}:${idempotencyKey}`, { fingerprint, ref });
  return { status: "created", ref, replay: false };
}

export type PostMessageResult =
  | { status: "sent"; replay: boolean }
  | { status: "notFound" }
  | { status: "closed" }
  | { status: "archived" }
  | {
      status: "refused";
      error: Exclude<
        ClaimError,
        "orderNotFound" | "invoiceNotFound" | "categoryInvalid" | "reportedLate" | `found${string}`
      >;
    };

/**
 * Mock of POST /v1/tickets/{ref}/messages with an Idempotency-Key. The state is read again at call
 * time: a closed claim must be reopened first, an archived one is read-only (R804). A reply of the
 * client to a claim that was "à compléter" makes it open again.
 */
export async function postClaimMessage(
  session: Session,
  ref: string,
  input: { message: string; attachments: AttachmentMeta[] },
  idempotencyKey: string,
): Promise<PostMessageResult> {
  await mockDelay();
  if (consumeFailNext("postClaimMessage")) throw new NetworkError();
  if (isClosedSession(session)) return { status: "notFound" };
  const ticket = ownTicket(session, ref);
  if (!ticket) return { status: "notFound" };
  const fingerprint = print({ ref, ...input });
  const known = replayOf(`${session.accountId}:${idempotencyKey}`, fingerprint);
  if (known?.status === "conflict") return { status: "refused", error: "idempotencyConflict" };
  if (known) return { status: "sent", replay: true };

  const state = claimStateOf(timesOf(ticket), now());
  if (state === "archived") return { status: "archived" };
  if (state === "resolved") return { status: "closed" };
  if (!input.message.trim()) return { status: "refused", error: "messageRequired" };
  const problem = attachmentError(input.attachments);
  if (problem) return { status: "refused", error: `attachment.${problem}` };

  const at = new Date(now()).toISOString();
  const id = `m-${ref}-${messagesOf(ref).length + 1}`;
  writeRow<TicketMessage>(TICKET_MESSAGES, id, {
    id,
    ticketRef: ref,
    author: "client",
    authorId: session.userId,
    body: input.message.trim(),
    at,
    isInternal: false,
    attachments: input.attachments,
  });
  writeRow<Ticket>(TICKETS, ref, { ...ticket, status: "open", updatedAt: at });
  writeRow(TICKET_KEYS, `${session.accountId}:${idempotencyKey}`, { fingerprint, ref });
  return { status: "sent", replay: false };
}

export type ReopenResult =
  | { status: "reopened" }
  | { status: "notFound" }
  | { status: "notClosed" }
  | { status: "archived" }
  /** Api: 403. */
  | { status: "denied" };

/** Mock of the reopen route: allowed while the claim is closed and the window has not passed (R804). */
export async function reopenClaim(session: Session, ref: string): Promise<ReopenResult> {
  await mockDelay();
  if (consumeFailNext("reopenClaim")) throw new NetworkError();
  if (isClosedSession(session)) return { status: "notFound" };
  const ticket = ownTicket(session, ref);
  if (!ticket) return { status: "notFound" };
  const state = claimStateOf(timesOf(ticket), now());
  if (state === "archived") return { status: "archived" };
  if (state !== "resolved") return { status: "notClosed" };
  writeRow<Ticket>(TICKETS, ref, {
    ...ticket,
    status: "open",
    closedAt: null,
    updatedAt: new Date(now()).toISOString(),
  });
  return { status: "reopened" };
}

/** The mock's file store: the bytes live in this tab's memory only, so a reload forgets them. */
const mockFiles = new Map<string, Blob>();

/** Mock of POST /v1/ticket-attachments: the file rule, then the bytes are kept under a random id. */
export async function uploadClaimFile(_session: Session, file: File): Promise<UploadResult> {
  await mockDelay();
  const info = { name: file.name, sizeBytes: file.size, type: file.type };
  const problem = fileError(info);
  if (problem) return { status: "refused", reason: problem };
  const id = crypto.randomUUID();
  mockFiles.set(id, file);
  return { status: "uploaded", attachment: { id, ...info } };
}

/** Mock of GET /v1/tickets/{ref}/attachments/{id}: her claim, not an internal note (T30). */
export async function openClaimFile(
  session: Session,
  ref: string,
  id: string,
): Promise<OpenResult> {
  await mockDelay();
  const file = mockFiles.get(id);
  const sent =
    ownTicket(session, ref) &&
    messagesOf(ref).some((m) => !m.isInternal && m.attachments.some((a) => a.id === id));
  return file && sent ? { status: "ok", file } : { status: "notFound" };
}
