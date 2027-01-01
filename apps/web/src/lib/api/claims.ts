import {
  CLAIM_MESSAGE_MAX_CHARS,
  canReopen,
  canReply,
  isClaimCategory,
  isValidTrackingCode,
  normalizeTrackingCode,
  type ClaimCategory,
  type ClaimState,
} from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import type {
  ClaimContext,
  ClaimDetail,
  ClaimOrderInfo,
  ClaimRow,
  ClaimError,
  CreateClaimResult,
  PostMessageResult,
  OpenResult,
  ReopenResult,
  UploadResult,
} from "../data/claims";
import type { AttachmentMeta } from "../data/claim-model";
import { INVOICE_NUMBER } from "../data/invoice-model";
import type { Session } from "../data/session";
import type { ClaimsPort } from "../data/ports";
import { BINARY_ACCEPT } from "./file";
import type { createApiClient } from "./client";
import { asErrorBody, AuthRequiredError, fieldNamesOf } from "./errors";
import { wireName } from "./file-name";
import { createApiInvoices } from "./invoices";
import { fail, listAll } from "./orders-read";

type Client = ReturnType<typeof createApiClient>;
type Summary = components["schemas"]["TicketSummary"];
type Detail = components["schemas"]["TicketDetail"];
type ApiOrder = components["schemas"]["Order"];

/**
 * ESP-06 (GH-33): the claims on the real API, `/v1/tickets` and `/v1/ticket-attachments` (C06, C07).
 * Nothing is kept here: no row or file outlives the call that read it. RV-28: the L1 contract keeps no
 * invoice number and no order block on a claim, so none is invented; the screens hide what is missing
 * (`declaredValueUnknown`). Every refusal the contract lists is mapped to the mock's result; 401 and any
 * other answer throw (AuthRequiredError, ServerError), a cut is a NetworkError from the client.
 */

const REF = /^T-[0-9]{4,}$/;

const stateOf = (state: Summary["state"]): ClaimState =>
  state === "to_complete" ? "toComplete" : state;

/** A category the web has no label for is shown as "other", never as a raw key. */
const categoryOf = (category: string): ClaimCategory =>
  isClaimCategory(category) ? category : "other";

const rowOf = (ticket: Summary): ClaimRow => ({
  ref: ticket.ref,
  category: categoryOf(ticket.category),
  orderCode: ticket.order_code,
  state: stateOf(ticket.state),
  updatedAt: ticket.updated_at,
});

/** A new claim: the order keeps its own report delay, and the answer time is read from the catalog. */
const UNKNOWN_TIMES = { reportDelayHours: null, answerHours: null };

/** What the api gives of an order: its code, and its service when the order was read. Nothing else is known. */
const orderInfo = (code: string, service: ClaimOrderInfo["service"]): ClaimOrderInfo => ({
  code,
  service,
  declaredValueMillimes: null,
  declaredValueUnknown: true,
  deliveredAt: null,
});

const attachmentOf = (file: components["schemas"]["TicketAttachment"]): AttachmentMeta => ({
  id: file.id,
  name: file.name,
  sizeBytes: file.size_bytes,
  type: file.content_type,
});

/** `attachment_ids` only when there is a file: without one, the body is the message as before. */
const attachmentIds = (files: AttachmentMeta[]) =>
  files.length > 0 ? { attachment_ids: files.map((f) => f.id) } : {};

/** 422 on `attachment_ids`: an upload is older than 24 h or already sent. Nothing was written. */
const expired = (error: unknown) =>
  (asErrorBody(error)?.error.fields ?? []).some(
    (f) => f.name === "attachment_ids" && f.reason === "attachmentNotFound",
  );

/** The refusals of an upload; anything else (required, tooMany, a new reason) reads as not sent. */
function uploadRefusal(status: number, error: unknown): UploadResult {
  // Caddy's 413 (a body over its cap) is not the contract's error and has no JSON body.
  if (status === 413) return { status: "refused", reason: "tooLarge" };
  if (status === 429) return { status: "wait" };
  // A 403 without this code is not the API's: the proxy's firewall, which says nothing about the account.
  if (status === 403 && asErrorBody(error)?.error.code === "ACCESS_DENIED") {
    return { status: "refused", reason: "accessDenied" };
  }
  const reason = asErrorBody(error)?.error.fields?.find((f) => f.name === "file")?.reason;
  if (
    status === 400 &&
    (reason === "tooLarge" || reason === "badType" || reason === "pdfRefused")
  ) {
    return { status: "refused", reason };
  }
  if (status === 422 && (reason === "infected" || reason === "tooManyUnsent")) {
    return { status: "refused", reason };
  }
  return { status: "unavailable" };
}

function detailOf(ticket: Detail): ClaimDetail {
  const state = stateOf(ticket.state);
  return {
    ref: ticket.ref,
    category: categoryOf(ticket.category),
    state,
    createdAt: ticket.created_at,
    updatedAt: ticket.updated_at,
    invoiceNumber: null,
    foundOn: ticket.found_on,
    foundTime: ticket.found_time,
    order: orderInfo(ticket.order_code, null),
    reportDelayHours: ticket.report_delay_hours,
    answerHours: ticket.answer_hours,
    messages: ticket.messages.map((m) => ({
      id: m.id,
      from: m.author === "client" ? "you" : "staff",
      at: m.created_at,
      body: m.body,
      attachments: m.attachments.map(attachmentOf),
    })),
    reopenableUntil: state === "resolved" ? ticket.reopenable_until : null,
    canReply: canReply(state),
    canReopen: canReopen(state),
  };
}

/** R801: the refusals of the finding (400 and 422 on `found_on`, 400 on `found_time`). */
const FINDING_REASONS: Record<string, ClaimError> = {
  required: "foundOnRequired",
  invalid: "foundOnInvalid",
  inFuture: "foundInFuture",
  beforePickup: "foundBeforePickup",
  reportedLate: "reportedLate",
};

/** `notAllowed` is not mapped: the form sends a finding for a damage or a loss only. */
function findingRefusal(error: unknown): ClaimError | null {
  const field = (asErrorBody(error)?.error.fields ?? []).find(
    (f) => f.name === "found_on" || f.name === "found_time",
  );
  return (field && FINDING_REASONS[field.reason]) || null;
}

/** The 400 of a message: blank is "required", over the cap is "too long", a NUL or anything else is "invalid". */
function messageRefusal(
  error: unknown,
): "messageRequired" | "messageTooLong" | "messageInvalid" | null {
  const fields = asErrorBody(error)?.error.fields ?? [];
  const field = fields.find((f) => f.name === "message");
  if (!field) return null;
  if (field.reason === "minLength") return "messageRequired";
  return field.reason === "maxLength" ? "messageTooLong" : "messageInvalid";
}

function stateReason(error: unknown): string | null {
  const fields = asErrorBody(error)?.error.fields ?? [];
  return fields.find((f) => f.name === "status")?.reason ?? null;
}

const isKeyReused = (error: unknown) => asErrorBody(error)?.error.code === "KEY_REUSED";

/** `uploads` and `files` are the same client with the longer timeouts a file needs. */
export function createApiClaims(
  client: Client,
  { uploads = client, files = client }: { uploads?: Client; files?: Client } = {},
): ClaimsPort {
  /** The order of hers with this number, read by its number (RV-32: the row must carry it). */
  async function findOrder(code: string): Promise<ApiOrder | null> {
    if (!isValidTrackingCode(code)) return null;
    const tracking = normalizeTrackingCode(code);
    const { data, error, response } = await client.GET("/v1/orders", {
      params: { query: { tracking, limit: 1 } },
    });
    if (!response.ok || !data) fail(response.status, error);
    return data.items.find((o) => o.tracking_number === tracking) ?? null;
  }

  const invoices = createApiInvoices(client);

  /** "Contester" (C05): the orders the invoice bills. Nothing about the invoice is sent with the claim: it is on the order. */
  async function invoiceContext(
    session: Session,
    facture: string,
    commande: string | null,
  ): Promise<ClaimContext> {
    // A credit note's number is not contested: no call.
    if (!INVOICE_NUMBER.test(facture)) return { status: "notFound" };
    const found = await invoices.get(session, facture);
    if (found.status !== "found" || found.kind !== "invoice") return { status: "notFound" };
    const orders = [
      ...new Map(
        found.invoice.lines.map((l) => [l.orderCode, { code: l.orderCode, service: l.service }]),
      ).values(),
    ];
    const chosen = commande
      ? orders.find((o) => o.code === normalizeTrackingCode(commande))
      : orders.length === 1
        ? orders[0]
        : undefined;
    if (commande && !chosen) return { status: "notFound" };
    return {
      status: "ready",
      invoiceNumber: found.invoice.number,
      orders,
      selected: chosen ? orderInfo(chosen.code, chosen.service) : null,
      ...UNKNOWN_TIMES,
    };
  }

  return {
    kind: "api",
    // S2: the contract caps the text as sent (code points, as the API's Ajv counts them), not the trimmed text.
    messageProblem: (message) => ([...message].length > CLAIM_MESSAGE_MAX_CHARS ? "tooLong" : null),

    async list(_session, cursor) {
      const { data, error, response } = await client.GET("/v1/tickets", {
        cache: "no-store",
        params: { query: cursor ? { cursor } : {} },
      });
      if (!response.ok || !data) fail(response.status, error);
      return { items: data.items.map(rowOf), nextCursor: data.next_cursor };
    },

    async get(_session, ref) {
      if (!REF.test(ref)) return { status: "notFound" };
      const { data, error, response } = await client.GET("/v1/tickets/{id}", {
        cache: "no-store",
        params: { path: { id: ref } },
      });
      if (response.status === 404) return { status: "notFound" };
      if (!response.ok || !data) fail(response.status, error);
      return { status: "found", claim: detailOf(data) };
    },

    async context(session, query): Promise<ClaimContext> {
      if (query.facture) return invoiceContext(session, query.facture, query.commande);
      if (query.commande) {
        const order = await findOrder(query.commande);
        if (!order) return { status: "notFound" };
        return {
          status: "ready",
          invoiceNumber: null,
          orders: [
            { code: order.tracking_number, service: order.service, createdAt: order.created_at },
          ],
          selected: orderInfo(order.tracking_number, order.service),
          ...UNKNOWN_TIMES,
        };
      }
      // A company may have thousands of orders: it types the number, so no list is read (ESP-06).
      if (session.kind === "merchant") {
        const none = { invoiceNumber: null, orders: [], selected: null };
        return { status: "ready", ...none, ...UNKNOWN_TIMES };
      }
      const all = await listAll(client);
      return {
        status: "ready",
        invoiceNumber: null,
        orders: all.map((o) => ({
          code: o.tracking_number,
          service: o.service,
          createdAt: o.created_at,
        })),
        selected: null,
        ...UNKNOWN_TIMES,
      };
    },

    async create(_session, input, key): Promise<CreateClaimResult> {
      const { data, error, response } = await client.POST("/v1/tickets", {
        params: { header: { "Idempotency-Key": key } },
        body: {
          order_code: input.orderCode,
          category: input.category,
          ...(input.finding ? { found_on: input.finding.foundOn } : {}),
          ...(input.finding?.foundTime ? { found_time: input.finding.foundTime } : {}),
          message: input.message,
          ...attachmentIds(input.attachments),
        },
      });
      if (response.ok && data) return { status: "created", ref: data.ref, replay: false };
      if (response.status === 409 && isKeyReused(error)) {
        return { status: "refused", error: "idempotencyConflict" };
      }
      if (response.status === 422 && expired(error)) {
        return { status: "refused", error: "attachmentsExpired" };
      }
      if (response.status === 422 && fieldNamesOf(error).includes("order_code")) {
        return { status: "refused", error: "orderNotFound" };
      }
      if (response.status === 400 || response.status === 422) {
        const finding = findingRefusal(error);
        if (finding) return { status: "refused", error: finding };
      }
      if (response.status === 400) {
        if (fieldNamesOf(error).includes("category")) {
          return { status: "refused", error: "categoryInvalid" };
        }
        const message = messageRefusal(error);
        if (message) return { status: "refused", error: message };
      }
      if (response.status === 403) return { status: "refused", error: "accessDenied" };
      // ESP-06: the account's limit of claims
      if (response.status === 429) return { status: "refused", error: "wait" };
      return fail(response.status, error);
    },

    async postMessage(_session, ref, input, key): Promise<PostMessageResult> {
      if (!REF.test(ref)) return { status: "notFound" };
      const { error, response } = await client.POST("/v1/tickets/{id}/messages", {
        params: { path: { id: ref }, header: { "Idempotency-Key": key } },
        body: { message: input.message, ...attachmentIds(input.attachments) },
      });
      if (response.ok) return { status: "sent", replay: false };
      if (response.status === 404) return { status: "notFound" };
      if (response.status === 422 && expired(error)) {
        return { status: "refused", error: "attachmentsExpired" };
      }
      if (response.status === 409) {
        if (isKeyReused(error)) return { status: "refused", error: "idempotencyConflict" };
        const reason = stateReason(error);
        if (reason === "resolved") return { status: "closed" };
        if (reason === "archived") return { status: "archived" };
      }
      if (response.status === 400) {
        const message = messageRefusal(error);
        if (message) return { status: "refused", error: message };
      }
      if (response.status === 403) return { status: "refused", error: "accessDenied" };
      return fail(response.status, error);
    },

    async reopen(_session, ref): Promise<ReopenResult> {
      if (!REF.test(ref)) return { status: "notFound" };
      // Replay by state (x-replay: state): no key. 200 is "as it is now", so the state in the answer says
      // whether it is open (reopened) or the claim was not resolved (to_complete: notClosed, as the mock).
      const { data, error, response } = await client.POST("/v1/tickets/{id}/reopen", {
        params: { path: { id: ref } },
      });
      if (response.ok && data) {
        return data.state === "open" ? { status: "reopened" } : { status: "notClosed" };
      }
      if (response.status === 404) return { status: "notFound" };
      if (response.status === 403) return { status: "denied" };
      if (response.status === 409 && stateReason(error) === "archived") {
        return { status: "archived" };
      }
      return fail(response.status, error);
    },

    async uploadAttachment(_session, file, key) {
      let answer;
      try {
        answer = await uploads.POST("/v1/ticket-attachments", {
          params: { header: { "Idempotency-Key": key } },
          body: { file: file.name },
          bodySerializer: () => {
            const form = new FormData();
            form.append("file", file, wireName(file.name));
            return form;
          },
        });
      } catch {
        // A cut or a timeout, also while the body is read (as labels.ts).
        return { status: "unavailable" };
      }
      const { data, error, response } = answer;
      if (response.status === 201 && data) {
        return { status: "uploaded", attachment: attachmentOf(data) };
      }
      if (response.status === 401) throw new AuthRequiredError();
      return uploadRefusal(response.status, error);
    },

    async openAttachment(_session, ref, id): Promise<OpenResult> {
      if (!REF.test(ref)) return { status: "notFound" };
      let answer;
      try {
        answer = await files.GET("/v1/tickets/{id}/attachments/{attachment_id}", {
          cache: "no-store",
          params: { path: { id: ref, attachment_id: id } },
          parseAs: "blob",
          headers: { Accept: BINARY_ACCEPT },
        });
      } catch {
        // A cut or a timeout, also while the body is read (as labels.ts).
        return { status: "unavailable" };
      }
      const { data, response } = answer;
      if (response.ok && data) return { status: "ok", file: data as unknown as Blob };
      if (response.status === 401) throw new AuthRequiredError();
      return response.status === 404 ? { status: "notFound" } : { status: "unavailable" };
    },
  };
}
