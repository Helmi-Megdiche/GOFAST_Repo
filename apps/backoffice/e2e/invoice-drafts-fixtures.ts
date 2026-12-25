import type { components } from "@fastgo/contract";
import type { Call } from "./helpers";

// FIN-02: a small stateful /v1 for the monthly drafts and the invoices they become, typed on the contract, plugged in
// `fakeApi({ handlers })`. Months follow today's date in Africa/Tunis. Fake names only.

export type Draft = components["schemas"]["InvoiceDraftDetail"];
type DraftSummary = components["schemas"]["InvoiceDraftSummary"];
export type Invoice = components["schemas"]["InvoiceDetail"];

type Reply = { status: number; body?: unknown } | "abort";

export const todayTunis = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Tunis",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
/** The month (YYYY-MM) `back` months before the current one. */
export const month = (back: number): string => {
  const at = new Date(`${todayTunis().slice(0, 7)}-15T00:00:00Z`);
  at.setUTCMonth(at.getUTCMonth() - back);
  return at.toISOString().slice(0, 7);
};
export const invoiceNumber = (n: number): string =>
  `FAC-${todayTunis().slice(0, 4)}-${String(n).padStart(7, "0")}`;

export const YASMINE = "ee1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
export const RIM = "ee1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a02";
export const NOUR = "ee1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a03";
/** A draft of the current month. */
export const RUNNING = "ee1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a04";

const draft = (id: string, company_name: string, period: string, net: number[]): Draft => {
  const sum = net.reduce((a, b) => a + b, 0);
  return {
    id,
    company_id: `ff${id.slice(2)}`,
    company_name,
    period,
    status: "open",
    order_count: net.length,
    net_millimes: sum,
    vat_millimes: null,
    stamp_millimes: null,
    total_millimes: sum,
    invoice_id: null,
    updated_at: `${period}-15T10:00:00Z`,
    lines: net.map((net_millimes, i) => ({
      order_id: `7d1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c0${i}`,
      tracking_number: `FG-${id.slice(-4).toUpperCase()}-000${i}`,
      kind: i === 0 ? "freight" : "cancelFee",
      parcel_index: null,
      service: "standard",
      net_millimes,
      vat_rate: null,
    })),
  };
};

/** Oldest month first, as the API answers. */
export const drafts = (): Draft[] => [
  draft(YASMINE, "Boutique Yasmine", month(2), [938_000, 8_000]),
  draft(NOUR, "Boutique Nour", month(1), [12_500]),
  draft(RIM, "Maison Rim", month(1), [48_500, 7_000]),
  draft(RUNNING, "Atelier Salma", month(0), [9_500]),
];

const error = (status: number, code: string, reason?: string): Reply => ({
  status,
  body: {
    error: {
      code,
      message: "SERVER TEXT, never shown",
      fields: reason ? [{ name: "x", reason }] : [],
      trace_id: "tr-e2e",
    },
  },
});

export function draftApi(init: { drafts?: Draft[]; pageSize?: number } = {}) {
  const state = {
    drafts: init.drafts ?? drafts(),
    invoices: [] as Invoice[],
    pageSize: init.pageSize ?? 50,
    /** Once, per draft: the answer is lost after the server did the work, or the company has no contract. */
    fault: new Map<string, "lost" | "noContract">(),
    /** The answers already given, by key (R202). */
    replay: new Map<string, Invoice>(),
    seq: 12,
  };
  const page = <T>(items: T[], query: URLSearchParams): Reply => {
    const from = Number(query.get("cursor") ?? 0);
    const to = from + state.pageSize;
    return {
      status: 200,
      body: { items: items.slice(from, to), next_cursor: to < items.length ? String(to) : null },
    };
  };
  const summary = ({ lines: _lines, ...rest }: Draft): DraftSummary => rest;

  /** The draft becomes an invoice with the next number (R603). */
  const issue = (d: Draft): Invoice => {
    const n = ++state.seq;
    const invoice: Invoice = {
      id: `5b1d7c1e-0a52-4c0e-9b6a-${String(n).padStart(12, "0")}`,
      number: invoiceNumber(n),
      status: "unpaid",
      issued_at: new Date().toISOString(),
      customer_id: "6c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01",
      net_millimes: d.net_millimes,
      vat_millimes: d.vat_millimes,
      stamp_millimes: d.stamp_millimes,
      total_millimes: d.total_millimes,
      due_millimes: d.total_millimes,
      period: d.period,
      due_on: `${Number(todayTunis().slice(0, 4)) + 1}-01-15`,
      buyer: { name: d.company_name, address: "12 rue des Oliviers, Tunis", tax_number: null },
      lines: d.lines,
    };
    state.invoices.unshift(invoice);
    Object.assign(d, { status: "issued", invoice_id: invoice.id });
    return invoice;
  };

  /** An order of the month ends: one more line. */
  const grow = (id: string, millimes: number) => {
    const d = state.drafts.find((x) => x.id === id)!;
    d.lines = [...d.lines, { ...d.lines[0]!, net_millimes: millimes }];
    d.order_count += 1;
    d.net_millimes += millimes;
    d.total_millimes += millimes;
  };

  const handler = (call: Call): Reply | undefined => {
    const query = new URLSearchParams(call.search);
    const { method, path } = call;
    // RA17: the totals above the list (invoices.spec.ts covers them).
    if (method === "GET" && path === "/v1/invoice-totals")
      return {
        status: 200,
        body: {
          generated_at: "2026-12-04T09:00:00Z",
          month: todayTunis().slice(0, 7),
          invoiced: { total_millimes: 0, invoices: 0 },
          receivables: { due_millimes: 0, invoices: 0 },
          overdue: { due_millimes: 0, invoices: 0 },
          el_fatoora: { queued: 0, rejected: 0 },
        },
      };
    if (method === "GET" && path === "/v1/invoice-drafts") {
      const status = query.get("status");
      return page(state.drafts.filter((d) => !status || d.status === status).map(summary), query);
    }
    const one = /^\/v1\/invoice-drafts\/([^/]+)(\/issue)?$/.exec(path);
    if (one) {
      const d = state.drafts.find((x) => x.id === one[1]);
      if (method === "GET" && !one[2])
        return d ? { status: 200, body: d } : error(404, "NOT_FOUND");
      if (method === "POST" && one[2]) {
        const key = call.headers["idempotency-key"];
        if (!key) return error(400, "VALIDATION_FAILED", "required");
        const replayed = state.replay.get(key);
        if (replayed) return { status: 200, body: replayed };
        if (!d) return error(404, "NOT_FOUND");
        const fault = state.fault.get(d.id);
        state.fault.delete(d.id);
        if (fault === "noContract") return error(409, "STATE_CONFLICT", "noContract");
        if (d.status === "issued") return error(409, "STATE_CONFLICT", "alreadyIssued");
        if (d.period >= todayTunis().slice(0, 7)) return error(409, "STATE_CONFLICT", "periodOpen");
        const invoice = issue(d);
        state.replay.set(key, invoice);
        return fault === "lost" ? "abort" : { status: 200, body: invoice };
      }
    }
    if (method === "GET" && path === "/v1/invoices")
      return page(
        state.invoices.map(({ buyer: _b, lines: _l, period: _p, due_on: _d, ...rest }) => rest),
        query,
      );
    const invoice = /^\/v1\/invoices\/([^/]+)$/.exec(path);
    if (method === "GET" && invoice) {
      const found = state.invoices.find((i) => i.id === invoice[1]);
      return found ? { status: 200, body: found } : error(404, "NOT_FOUND");
    }
    // R606: no credit note was issued on these invoices, so there is nothing to refund.
    if (method === "GET" && /^\/v1\/invoices\/[^/]+\/refunds$/.test(path))
      return { status: 200, body: { refundable: [], items: [] } };
    if (method === "GET" && (path === "/v1/credit-notes" || path === "/v1/payments"))
      return page([], query);
    return undefined;
  };

  return { state, handler, issue, grow };
}
