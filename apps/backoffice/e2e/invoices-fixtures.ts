import type { components } from "@fastgo/contract";
import type { Call } from "./helpers";
import { TODAY, TODAY_AT } from "./today";

// Fake invoices, credit notes and payments for the back-office e2e (A19, A20, A21). Typed on the contract (a field that is missing or extra
// fails the typecheck). Fake names only. `invoiceApi()` is a small stateful /v1 for them, plugged in `fakeApi({ handlers })`: the state is
// shared by every page of a test, so three sign-ins (customer service, operations, accountant) work on the same data.

export type InvoiceSummary = components["schemas"]["InvoiceSummary"];
export type InvoiceDetail = components["schemas"]["InvoiceDetail"];
export type InvoiceTotals = components["schemas"]["InvoiceTotals"];
export type CreditNote = components["schemas"]["CreditNote"];
export type Payment = components["schemas"]["Payment"];
export type InvoiceReminder = components["schemas"]["InvoiceReminder"];
export type Refund = components["schemas"]["Refund"];
type RefundCreate = components["schemas"]["RefundCreateRequest"];

type Reply = { status: number; body?: unknown };

export const INV_UNPAID = "5b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
export const INV_PARTIAL = "5b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a02";
export const INV_PAID = "5b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a03";
export const INV_QUEUED = "5b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a04";

const base = {
  customer_id: "6c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01",
  net_millimes: 1375630,
  vat_millimes: null,
  stamp_millimes: null,
} as const;

export const invoice = (
  over: Partial<InvoiceSummary> & Pick<InvoiceSummary, "id" | "number" | "status">,
): InvoiceSummary => ({
  issued_at: "2026-11-01T08:00:00Z",
  total_millimes: 1638000,
  due_millimes: 1638000,
  ...base,
  ...over,
});

export const INVOICES: InvoiceSummary[] = [
  invoice({ id: INV_UNPAID, number: "FAC-2026-0000012", status: "unpaid" }),
  invoice({
    id: INV_PARTIAL,
    number: "FAC-2026-0000011",
    status: "partial",
    total_millimes: 742100,
    due_millimes: 342100,
  }),
  invoice({
    id: INV_PAID,
    number: "FAC-2026-0000010",
    status: "paid",
    total_millimes: 9520,
    due_millimes: 0,
    issued_at: "2026-10-28T08:00:00Z",
  }),
  invoice({
    id: INV_QUEUED,
    number: "FAC-2026-0000009",
    status: "unpaid",
    total_millimes: 500000,
    due_millimes: 500000,
  }),
];

/** RA17: rows with the new list fields, read with the clock fixed on `RA17_NOW`. */
export const RA17_NOW = new Date("2026-12-04T09:00:00Z");
export const LONG_NAME =
  "Société Tunisienne de Distribution et de Commerce Électronique Yasmine et Fils SA";
export const RA17_INVOICES: InvoiceSummary[] = [
  invoice({
    id: INV_PAID,
    number: "FAC-2026-0001284",
    status: "paid",
    total_millimes: 9520,
    due_millimes: 0,
    issued_at: "2026-10-28T08:00:00Z",
    customer_name: "Amel B.",
    el_fatoora_status: "accepted",
    due_on: null,
    overdue: false,
  }),
  invoice({
    id: INV_QUEUED,
    number: "FAC-2026-0001290",
    status: "unpaid",
    issued_at: "2026-12-01T08:00:00Z",
    customer_name: LONG_NAME,
    el_fatoora_status: "queued",
    due_on: "2026-12-31",
    overdue: false,
  }),
  invoice({
    id: INV_UNPAID,
    number: "FAC-2026-0000912",
    status: "unpaid",
    total_millimes: 1180000,
    due_millimes: 1180000,
    issued_at: "2026-10-01T08:00:00Z",
    customer_name: "Boutique Nour",
    el_fatoora_status: "accepted",
    due_on: "2026-10-31",
    overdue: true,
  }),
  invoice({
    id: INV_PARTIAL,
    number: "FAC-2026-0001127",
    status: "partial",
    total_millimes: 742100,
    due_millimes: 342100,
    issued_at: "2026-10-01T08:00:00Z",
    customer_name: "Maison Rim",
    el_fatoora_status: "rejected",
    due_on: "2026-12-03",
    overdue: true,
  }),
];

export const TOTALS: InvoiceTotals = {
  generated_at: "2026-12-04T09:00:00Z",
  month: "2026-12",
  invoiced: { total_millimes: 48620000, invoices: 31 },
  receivables: { due_millimes: 11208500, invoices: 19 },
  overdue: { due_millimes: 3420000, invoices: 7 },
  el_fatoora: { queued: 2, rejected: 1 },
};

const buyer = {
  name: "Boutique Yasmine",
  address: "12 rue des Oliviers, Tunis",
  tax_number: "1234567/A",
} as const;

/** FIN-07: the three steps of an invoice due on 2026-12-01, with a failed message and a step where nothing left. */
export const REMINDERS: InvoiceReminder[] = [
  { step: 0, sent_at: "2026-12-01T08:00:00Z", emails: 2, sms: 1, failed: 0 },
  { step: 15, sent_at: "2026-12-16T08:05:00Z", emails: 1, sms: 0, failed: 2 },
  { step: 30, sent_at: null, emails: 0, sms: 0, failed: 3 },
];

export const detailOf = ({
  customer_name: _name,
  el_fatoora_status: _fatoora,
  ...summary
}: InvoiceSummary): InvoiceDetail => ({
  ...summary,
  buyer,
  ...(summary.id === INV_QUEUED
    ? { el_fatoora: { status: "queued", ttn_reference: null, qr_payload: null, accepted_at: null } }
    : summary.id === INV_PAID
      ? {
          el_fatoora: {
            status: "accepted",
            ttn_reference: "TTN-77120",
            qr_payload: "qr",
            accepted_at: "2026-10-28T08:05:00Z",
          },
        }
      : {}),
  lines: [
    {
      order_id: "7d1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01",
      tracking_number: "FG-7K4M-2QXP",
      kind: "freight",
      parcel_index: null,
      service: "standard",
      net_millimes: 938000,
      vat_rate: null,
    },
    {
      order_id: "7d1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c02",
      tracking_number: "FG-3H9R-5WLD",
      kind: "returnFee",
      parcel_index: 2,
      service: "express",
      net_millimes: 8000,
      vat_rate: null,
    },
  ],
});

export const note = (
  over: Partial<CreditNote> & Pick<CreditNote, "id" | "status">,
): CreditNote => ({
  number: null,
  invoice_id: INV_UNPAID,
  invoice_number: "FAC-2026-0000012",
  total_millimes: 48500,
  reason: "Colis endommagé",
  proposed_by: "acc-customer_service",
  proposed_at: "2026-11-05T09:00:00Z",
  approved_by: null,
  approved_at: null,
  issued_by: null,
  issued_at: null,
  el_fatoora: null,
  ...over,
});

export const NOTE_PROPOSED = "8e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";
export const NOTE_APPROVED = "8e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d02";
export const NOTE_ISSUED = "8e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d03";

export const NOTES: CreditNote[] = [
  note({
    id: NOTE_PROPOSED,
    status: "proposed",
    total_millimes: 20000,
    reason: "Retard de livraison",
  }),
  note({
    id: NOTE_APPROVED,
    status: "approved",
    invoice_id: INV_PARTIAL,
    invoice_number: "FAC-2026-0000011",
    approved_by: "acc-operations",
    approved_at: "2026-11-06T09:00:00Z",
  }),
  note({
    id: NOTE_ISSUED,
    status: "issued",
    invoice_id: INV_PAID,
    invoice_number: "FAC-2026-0000010",
    number: "AV-2026-0000001",
    total_millimes: 3000,
    approved_by: "acc-operations",
    approved_at: "2026-10-30T09:00:00Z",
    issued_by: "acc-accountant",
    issued_at: "2026-10-31T09:00:00Z",
    el_fatoora: {
      status: "accepted",
      ttn_reference: "TTN-TEST-AV-0001",
      qr_payload: "QR-FAKE",
      accepted_at: "2026-10-31T10:00:00Z",
    },
  }),
];

export const NOTE_REJECTED = "8e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d04";

/** FIN-03 R604: an issued credit note of the paid invoice that TTN refused. Not in NOTES: a test that wants it passes it to `invoiceApi`. */
export const REJECTED_NOTE: CreditNote = note({
  id: NOTE_REJECTED,
  status: "issued",
  invoice_id: INV_PAID,
  invoice_number: "FAC-2026-0000010",
  number: "AV-2026-0000003",
  total_millimes: 3000,
  approved_by: "acc-operations",
  approved_at: "2026-10-30T09:00:00Z",
  issued_by: "acc-accountant",
  issued_at: "2026-10-31T09:00:00Z",
  el_fatoora: { status: "rejected", ttn_reference: null, qr_payload: null, accepted_at: null },
  el_fatoora_sending: { attempts: 1, next_attempt_at: null, reject_code: "TTN-E042" },
});

export const PAY_VALID = "9f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e01";
export const PAY_CANCELED = "9f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e02";
export const PAY_CASH = "9f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e03";
export const PAY_PROOF = "9f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e04";

export const payment = (over: Partial<Payment> & Pick<Payment, "id" | "method">): Payment => ({
  invoice_id: INV_PARTIAL,
  invoice_number: "FAC-2026-0000011",
  customer_id: base.customer_id,
  buyer_name: "Maison Rim",
  amount_millimes: 400000,
  reference: "VIR-88213",
  paid_on: "2026-11-02",
  source: "manual",
  cash_session_id: null,
  collected_by: null,
  entered_by: { id: "acc-accountant", name: "Sana B." },
  entered_at: "2026-11-02T10:00:00Z",
  status: "valid",
  canceled_at: null,
  canceled_by: null,
  cancel_reason: null,
  invoice_due_millimes: 342100,
  invoice_status: "partial",
  ...over,
});

export const PAYMENTS: Payment[] = [
  payment({ id: PAY_VALID, method: "transfer" }),
  payment({
    id: PAY_CANCELED,
    method: "check",
    buyer_name: "Atelier Salma",
    reference: "CH-004512",
    amount_millimes: 320000,
    paid_on: "2026-11-01",
    status: "canceled",
    canceled_at: "2026-11-03T10:00:00Z",
    canceled_by: { id: "acc-accountant", name: "Sana B." },
    cancel_reason: "Chèque impayé",
  }),
  payment({
    id: PAY_CASH,
    method: "cash",
    buyer_name: "Hedi K.",
    reference: null,
    amount_millimes: 12495,
    paid_on: "2026-10-31",
    source: "cashSession",
    cash_session_id: "aa1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0f01",
    collected_by: { id: "drv-1", name: "Sami R." },
    entered_by: null,
  }),
  payment({
    id: PAY_PROOF,
    method: "transfer",
    buyer_name: "Boutique Nour",
    reference: "VIR-90001",
    amount_millimes: 100000,
    paid_on: "2026-10-30",
    proof: {
      content_type: "application/pdf",
      size_bytes: 20000,
      uploaded_at: "2026-10-30T10:00:00Z",
      uploaded_by: { id: "acc-accountant", name: "Sana B." },
    },
  }),
];

export const error = (status: number, code: string, ...reasons: string[]): Reply => ({
  status,
  body: {
    error: {
      code,
      message: "SERVER TEXT, never shown",
      fields: reasons.map((reason) => ({ name: "x", reason })),
      trace_id: "tr-e2e",
    },
  },
});

const today = () => TODAY;

/** A stateful /v1 for invoices, credit notes, payments and refunds. `actor` is who is signed in (the test sets it before each sign-in). */
export function invoiceApi(
  init: {
    invoices?: InvoiceSummary[];
    notes?: CreditNote[];
    payments?: Payment[];
    /** Rows per page: a list answers `next_cursor` until the rest is shown. */
    pageSize?: number;
    /** FIN-07: the `reminders` of an invoice's detail, by id; an id without an entry has no such field. */
    reminders?: Record<string, InvoiceReminder[]>;
    refunds?: Refund[];
  } = {},
) {
  const state = {
    actor: "acc-accountant",
    actorName: "Sana B.",
    invoices: structuredClone(init.invoices ?? INVOICES),
    notes: structuredClone(init.notes ?? NOTES),
    payments: structuredClone(init.payments ?? PAYMENTS),
    refunds: structuredClone(init.refunds ?? []),
    /** GET /v1/invoice-totals; a test sets `totalsFail` to make the read fail. */
    totals: structuredClone(TOTALS),
    totalsFail: false,
    pageSize: init.pageSize ?? 50,
    /** The next answer of a step (approve, issue, propose, create, cancel, proof): a refusal to send once. */
    refuse: null as Reply | null,
    refuseProof: null as Reply | null,
    seq: 0,
  };
  const page = <T>(items: T[], query: URLSearchParams) => {
    const from = Number(query.get("cursor") ?? 0);
    const to = from + Math.min(state.pageSize, Number(query.get("limit") ?? state.pageSize));
    return {
      status: 200,
      body: { items: items.slice(from, to), next_cursor: to < items.length ? String(to) : null },
    } satisfies Reply;
  };
  const keyOf = (call: Call) => call.headers["idempotency-key"];
  // R606, as `gestion.create_refund` and `gestion.invoice_settle` compute it (migration 0069).
  const sum = <T>(items: T[], amount: (item: T) => number) =>
    items.reduce((total, item) => total + amount(item), 0);
  const issuedOf = (invoiceId: string) =>
    state.notes.filter((n) => n.invoice_id === invoiceId && n.status === "issued");
  const paidOf = (invoiceId: string) =>
    sum(
      state.payments.filter((p) => p.invoice_id === invoiceId && p.status === "valid"),
      (p) => p.amount_millimes,
    );
  const refundedOf = (match: (r: Refund) => boolean) =>
    sum(state.refunds.filter(match), (r) => r.amount_millimes);
  const creditedOf = (invoiceId: string) => sum(issuedOf(invoiceId), (n) => n.total_millimes);
  const refundableOf = (n: CreditNote, total: number) =>
    Math.max(
      0,
      Math.min(
        n.total_millimes - refundedOf((r) => r.credit_note_id === n.id),
        paidOf(n.invoice_id) -
          refundedOf((r) => r.invoice_id === n.invoice_id) -
          (total - creditedOf(n.invoice_id)),
      ),
    );
  const settle = (inv: InvoiceSummary) => {
    inv.due_millimes = Math.max(
      inv.total_millimes -
        creditedOf(inv.id) -
        (paidOf(inv.id) - refundedOf((r) => r.invoice_id === inv.id)),
      0,
    );
    inv.status =
      inv.due_millimes === 0
        ? "paid"
        : inv.due_millimes === inv.total_millimes
          ? "unpaid"
          : "partial";
  };
  /** R202: the refund each key recorded, with the content it came with. */
  const refundKeys = new Map<string, { content: string; refund: Refund }>();
  const handler = (call: Call): Reply | undefined => {
    const query = new URLSearchParams(call.search);
    const { method, path } = call;
    // FIN-02: the accountant's header counts the open monthly drafts; none here (invoice-drafts.spec.ts has its own fake).
    if (method === "GET" && path === "/v1/invoice-drafts") return page([], query);
    if (method === "GET" && path === "/v1/invoice-totals")
      return state.totalsFail ? error(500, "INTERNAL") : { status: 200, body: state.totals };
    if (method === "GET" && path === "/v1/invoices") {
      const statuses = query.getAll("status");
      const number = query.get("number");
      const items = state.invoices
        .filter((i) => statuses.length === 0 || statuses.includes(i.status))
        .filter((i) => !number || i.number === number)
        .filter((i) => query.get("overdue") !== "true" || i.overdue === true)
        .filter((i) => {
          const wanted = query.getAll("el_fatoora_status");
          return (
            wanted.length === 0 || (!!i.el_fatoora_status && wanted.includes(i.el_fatoora_status))
          );
        });
      return page(items, query);
    }
    const one = /^\/v1\/invoices\/([^/]+)$/.exec(path);
    if (method === "GET" && one) {
      const found = state.invoices.find((i) => i.id === one[1]);
      if (!found) return error(404, "NOT_FOUND");
      const reminders = init.reminders?.[found.id];
      return { status: 200, body: { ...detailOf(found), ...(reminders ? { reminders } : {}) } };
    }
    if (method === "GET" && path === "/v1/credit-notes") {
      const statuses = query.getAll("status");
      const invoiceId = query.get("invoice_id");
      return page(
        state.notes
          .filter((n) => statuses.length === 0 || statuses.includes(n.status))
          .filter((n) => !invoiceId || n.invoice_id === invoiceId),
        query,
      );
    }
    const stepOf = (
      kind: "propose" | "approve" | "issue" | "resend" | "create" | "cancel" | "proof" | "refund",
    ) => {
      if (!keyOf(call)) return error(400, "VALIDATION_FAILED", "required");
      const refusal = kind === "proof" ? state.refuseProof : state.refuse;
      if (refusal) {
        if (kind === "proof") state.refuseProof = null;
        else state.refuse = null;
        return refusal;
      }
      return undefined;
    };
    if (method === "POST" && path === "/v1/credit-notes") {
      const refused = stepOf("propose");
      if (refused) return refused;
      const body = call.body as { invoice_id: string; total_millimes: number; reason: string };
      const inv = state.invoices.find((i) => i.id === body.invoice_id);
      if (!inv) return error(404, "NOT_FOUND");
      if (!body.reason.trim()) return error(422, "RULE_REFUSED", "reasonRequired");
      if (body.total_millimes > inv.total_millimes)
        return error(422, "RULE_REFUSED", "exceedsInvoice");
      const created = note({
        id: `8e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b${String(900 + ++state.seq)}`,
        status: "proposed",
        invoice_id: inv.id,
        invoice_number: inv.number,
        total_millimes: body.total_millimes,
        reason: body.reason,
        proposed_by: state.actor,
      });
      state.notes.unshift(created);
      return { status: 201, body: created };
    }
    const noteStep = /^\/v1\/credit-notes\/([^/]+)\/(approve|issue)$/.exec(path);
    if (method === "POST" && noteStep) {
      const kind = noteStep[2] as "approve" | "issue";
      const refused = stepOf(kind);
      if (refused) return refused;
      const found = state.notes.find((n) => n.id === noteStep[1]);
      if (!found) return error(404, "NOT_FOUND");
      if (kind === "approve") {
        if (found.proposed_by === state.actor) return error(403, "SAME_ACTOR", "proposedBySelf");
        if (found.status !== "proposed") return error(409, "STATE_CONFLICT", "notProposed");
        Object.assign(found, {
          status: "approved",
          approved_by: state.actor,
          approved_at: "2026-12-01T09:00:00Z",
        });
      } else {
        if (found.proposed_by === state.actor) return error(403, "SAME_ACTOR", "proposedBySelf");
        if (found.approved_by === state.actor) return error(403, "SAME_ACTOR", "approvedBySelf");
        if (found.status !== "approved") return error(409, "STATE_CONFLICT", "notApproved");
        Object.assign(found, {
          status: "issued",
          number: "AV-2026-0000002",
          issued_by: state.actor,
          issued_at: "2026-12-02T09:00:00Z",
          el_fatoora: {
            status: "queued",
            ttn_reference: null,
            qr_payload: null,
            accepted_at: null,
          },
        });
        const inv = state.invoices.find((i) => i.id === found.invoice_id);
        if (inv) settle(inv);
      }
      return { status: 200, body: found };
    }
    const resend = /^\/v1\/credit-notes\/([^/]+)\/resend$/.exec(path);
    if (method === "POST" && resend) {
      const refused = stepOf("resend");
      if (refused) return refused;
      if (state.actor !== "acc-accountant") return error(403, "ACCESS_DENIED");
      const found = state.notes.find((n) => n.id === resend[1]);
      if (!found) return error(404, "NOT_FOUND");
      if (found.el_fatoora?.status !== "rejected")
        return error(409, "STATE_CONFLICT", "notRejected");
      Object.assign(found, {
        el_fatoora: { status: "queued", ttn_reference: null, qr_payload: null, accepted_at: null },
        el_fatoora_sending: { attempts: 1, next_attempt_at: TODAY_AT, reject_code: null },
      });
      return { status: 200, body: found };
    }
    const refundsOf = /^\/v1\/invoices\/([^/]+)\/refunds$/.exec(path);
    if (method === "GET" && refundsOf) {
      if (state.actor !== "acc-accountant") return error(403, "ACCESS_DENIED");
      const inv = state.invoices.find((i) => i.id === refundsOf[1]);
      if (!inv) return error(404, "NOT_FOUND");
      return {
        status: 200,
        body: {
          refundable: issuedOf(inv.id)
            .sort((a, b) => (a.issued_at ?? "").localeCompare(b.issued_at ?? ""))
            .map((n) => ({
              credit_note_id: n.id,
              credit_note_number: n.number!,
              refundable_millimes: refundableOf(n, inv.total_millimes),
            })),
          items: state.refunds.filter((r) => r.invoice_id === inv.id),
        },
      };
    }
    if (method === "POST" && path === "/v1/refunds") {
      if (state.actor !== "acc-accountant") return error(403, "ACCESS_DENIED");
      const refused = stepOf("refund");
      if (refused) return refused;
      const body = call.body as RefundCreate;
      const reference = body.reference.trim();
      if (!reference) return error(400, "VALIDATION_FAILED", "required");
      if (body.amount_millimes < 1) return error(400, "VALIDATION_FAILED", "invalid");
      const content = JSON.stringify(body);
      const first = refundKeys.get(keyOf(call)!);
      if (first)
        return first.content === content
          ? { status: 201, body: first.refund }
          : error(409, "KEY_REUSED");
      const credit = state.notes.find((n) => n.id === body.credit_note_id && n.status === "issued");
      const inv = state.invoices.find((i) => i.id === credit?.invoice_id);
      if (!credit || !inv) return error(422, "RULE_REFUSED", "creditNoteNotFound");
      if (body.refunded_on > today()) return error(422, "RULE_REFUSED", "futureDate");
      if (body.amount_millimes > refundableOf(credit, inv.total_millimes))
        return error(422, "RULE_REFUSED", "exceedsRefundable");
      const refund: Refund = {
        id: `ab1d7c1e-0a52-4c0e-9b6a-1c1a1f5b${String(900 + ++state.seq)}`,
        credit_note_id: credit.id,
        credit_note_number: credit.number!,
        invoice_id: inv.id,
        invoice_number: inv.number,
        amount_millimes: body.amount_millimes,
        method: body.method,
        reference,
        refunded_on: body.refunded_on,
        entered_by: { id: state.actor, name: state.actorName },
        entered_at: "2026-12-05T09:00:00Z",
      };
      state.refunds.unshift(refund);
      refundKeys.set(keyOf(call)!, { content, refund });
      settle(inv);
      return { status: 201, body: refund };
    }
    if (method === "GET" && path === "/v1/payments") {
      const invoiceId = query.get("invoice_id");
      const mode = query.get("method");
      const status = query.get("status");
      return page(
        state.payments
          .filter((p) => !invoiceId || p.invoice_id === invoiceId)
          .filter((p) => !status || p.status === status)
          .filter((p) => !mode || p.method === mode),
        query,
      );
    }
    if (method === "POST" && path === "/v1/payments") {
      const refused = stepOf("create");
      if (refused) return refused;
      const body = call.body as {
        invoice_id: string;
        amount_millimes: number;
        method: Payment["method"];
        reference: string;
        paid_on: string;
      };
      const inv = state.invoices.find((i) => i.id === body.invoice_id);
      if (!inv) return error(422, "RULE_REFUSED", "invoiceNotFound");
      if (body.paid_on > today()) return error(422, "RULE_REFUSED", "futureDate");
      if (body.amount_millimes > inv.due_millimes) return error(422, "RULE_REFUSED", "exceedsDue");
      inv.due_millimes -= body.amount_millimes;
      inv.status = inv.due_millimes === 0 ? "paid" : "partial";
      const created = payment({
        id: `9f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b${String(900 + ++state.seq)}`,
        method: body.method,
        invoice_id: inv.id,
        invoice_number: inv.number,
        buyer_name: buyer.name,
        amount_millimes: body.amount_millimes,
        reference: body.reference,
        paid_on: body.paid_on,
        entered_by: { id: state.actor, name: state.actorName },
        invoice_due_millimes: inv.due_millimes,
        invoice_status: inv.status,
      });
      state.payments.unshift(created);
      return { status: 201, body: created };
    }
    const cancel = /^\/v1\/payments\/([^/]+)\/cancel$/.exec(path);
    if (method === "POST" && cancel) {
      const refused = stepOf("cancel");
      if (refused) return refused;
      const found = state.payments.find((p) => p.id === cancel[1]);
      if (!found) return error(404, "NOT_FOUND");
      const reason = (call.body as { reason: string }).reason;
      if (!reason.trim()) return error(400, "VALIDATION_FAILED", "required");
      if (found.status === "canceled") return error(409, "STATE_CONFLICT", "alreadyCanceled");
      Object.assign(found, {
        status: "canceled",
        canceled_at: "2026-12-03T09:00:00Z",
        canceled_by: { id: state.actor, name: state.actorName },
        cancel_reason: reason,
      });
      const inv = state.invoices.find((i) => i.id === found.invoice_id);
      if (inv) {
        inv.due_millimes += found.amount_millimes;
        inv.status = inv.due_millimes >= inv.total_millimes ? "unpaid" : "partial";
      }
      return { status: 200, body: found };
    }
    const proof = /^\/v1\/payments\/([^/]+)\/proof$/.exec(path);
    if (method === "POST" && proof) {
      const refused = stepOf("proof");
      if (refused) return refused;
      const found = state.payments.find((p) => p.id === proof[1]);
      if (!found) return error(404, "NOT_FOUND");
      if (found.source === "cashSession") return error(422, "RULE_REFUSED", "cashSessionPayment");
      if (found.proof) return error(409, "STATE_CONFLICT", "proofExists");
      found.proof = {
        content_type: "image/png",
        size_bytes: 1200,
        uploaded_at: "2026-12-03T09:00:00Z",
        uploaded_by: { id: state.actor, name: state.actorName },
      };
      return { status: 201, body: found };
    }
    if (method === "GET" && proof) {
      const found = state.payments.find((p) => p.id === proof[1]);
      return found?.proof ? { status: 200, body: {} } : error(404, "NOT_FOUND");
    }
    return undefined;
  };
  return { state, handler };
}
