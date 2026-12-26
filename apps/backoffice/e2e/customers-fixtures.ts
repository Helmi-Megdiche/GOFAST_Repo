import { normalizePhone } from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import type { Call } from "./helpers";
import { INV_PAID, INV_PARTIAL, INV_UNPAID, invoice, payment } from "./invoices-fixtures";

// BOR7: a small stateful /v1/customer-records (A10, A11), typed on the contract. Fake names and Tunisian-format fake phones only.

export type CustomerRecord = components["schemas"]["CustomerRecord"];
export type OfferConsent = components["schemas"]["OfferConsent"];
type Summary = components["schemas"]["CustomerRecordSummary"];
type Finance = components["schemas"]["CustomerFinance"];

type Reply = { status: number; body?: unknown } | "abort";

const id = (n: number) => `aa1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a0${n}`;
// The company of merchant-fixtures.ts, so that its credit and COD answer for this record.
export const YASMINE_ID = "aa1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
export const RIM_ID = id(2);
export const NOUR_ID = id(3);
export const SALMA_ID = id(4);
export const AMEL_ID = id(5);
export const NEW_ID = id(9);

const finance = (over: Partial<Finance> = {}): Finance => ({
  has_contract: false,
  contract_to_approve: false,
  outstanding_millimes: 0,
  credit_limit_millimes: null,
  credit_state: "ok",
  ...over,
});

// BO-18: one consent of each case. 23:30 UTC on the 20th is the 21st in Tunis.
export const AGREED: OfferConsent = {
  agreed: true,
  changed_at: "2026-12-20T23:30:00Z",
  source: "profile",
};
export const UNDATED: OfferConsent = { agreed: true, changed_at: null, source: null };
export const NEVER: OfferConsent = { agreed: false, changed_at: null, source: null };
export const BY_ONE_CLICK: OfferConsent = {
  agreed: false,
  changed_at: "2026-11-04T09:00:00Z",
  source: "one_click",
};
export const BY_LINK: OfferConsent = {
  agreed: false,
  changed_at: "2026-10-12T09:00:00Z",
  source: "message_link",
};

const person = (
  account_id: string,
  name: string,
  offers: OfferConsent,
): CustomerRecord["contacts"][number] => ({
  account_id,
  name,
  phone: null,
  email: null,
  role: "user",
  offers,
});

export const customerRecord = (
  over: Partial<CustomerRecord> & { id: string; name: string | null },
): CustomerRecord => {
  const kind = over.kind ?? "merchant";
  const phone = over.phone === undefined ? "+21620123456" : over.phone;
  return {
    kind,
    status: "active",
    suspension: null,
    created_at: "2026-09-03T08:00:00Z",
    phone,
    phone_verified: false,
    email: "contact@example.tn",
    contact_locked: false,
    email_locked: false,
    offers: kind === "individual" ? AGREED : null,
    tax_number: kind === "merchant" ? "1234567/A" : null,
    billing_address: null,
    orders_30d: 0,
    returned_30d: 0,
    revenue_30d_millimes: 0,
    finance: finance(),
    contacts:
      kind === "merchant"
        ? [
            {
              account_id: "acc-contact",
              name: "Rim A.",
              phone,
              email: "contact@example.tn",
              role: "admin",
              offers: AGREED,
            },
          ]
        : [],
    addresses: [],
    former_members: [],
    ...over,
  };
};

export const records = (): CustomerRecord[] => [
  customerRecord({
    id: YASMINE_ID,
    name: "Boutique Yasmine",
    billing_address: "45 avenue Habib Bourguiba, 1001 Tunis",
    orders_30d: 182,
    returned_30d: 22,
    revenue_30d_millimes: 1_638_000,
    finance: finance({
      has_contract: true,
      outstanding_millimes: 386_400,
      credit_limit_millimes: 1_000_000,
    }),
    contacts: [
      {
        account_id: "acc-contact",
        name: "Rim A.",
        phone: "+21620123456",
        email: "contact@example.tn",
        role: "admin",
        offers: AGREED,
      },
      person("acc-sami", "Sami K.", BY_ONE_CLICK),
      person("acc-leila", "Leïla T.", BY_LINK),
      person("acc-nadia", "Nadia B.", UNDATED),
      person("acc-karim", "Karim M.", NEVER),
    ],
    addresses: [
      {
        id: "ad1",
        label: "Boutique",
        text: "12 rue de Marseille, Tunis",
        landmark: "Face à la pharmacie",
        is_pickup_point: true,
      },
    ],
  }),
  customerRecord({
    id: RIM_ID,
    name: "Maison Rim",
    tax_number: "7654321/B",
    orders_30d: 96,
    returned_30d: 17,
    finance: finance({
      has_contract: true,
      outstanding_millimes: 842_100,
      credit_limit_millimes: 1_000_000,
      credit_state: "near_limit",
    }),
  }),
  customerRecord({
    id: NOUR_ID,
    name: "Boutique Nour",
    tax_number: null,
    orders_30d: 41,
    returned_30d: 4,
    finance: finance({ outstanding_millimes: 1_180_000, credit_state: "overdue" }),
  }),
  customerRecord({
    id: AMEL_ID,
    name: "Amel B.",
    kind: "individual",
    phone: "+21622333444",
    email: "amel.b@example.tn",
    orders_30d: 7,
    revenue_30d_millimes: 58_310,
    addresses: [
      {
        id: "ad2",
        label: "Maison",
        text: "Lac 2, immeuble Omega",
        landmark: "2e étage",
        is_pickup_point: false,
      },
    ],
  }),
  customerRecord({
    id: SALMA_ID,
    name: "Atelier Salma",
    finance: finance({ contract_to_approve: true }),
  }),
];

const error = (status: number, code: string, name?: string, reason?: string): Reply => ({
  status,
  body: {
    error: {
      code,
      message: "SERVER TEXT, never shown",
      fields: reason ? [{ name, reason }] : [],
      trace_id: "tr-e2e",
    },
  },
});

// BO-10: the claims, invoices and payments of the records. `record` is what `customer_record_id` keeps; the answers do not carry it.

type QueueItem = components["schemas"]["TicketQueueItem"];
type Of<T> = T & { record: string };

const claim = (ref: string, record: string, over: Partial<QueueItem> = {}): Of<QueueItem> => ({
  record,
  ref,
  state: "open",
  category: "delay",
  priority: "normal",
  customer_name: "Boutique Yasmine",
  assignee: null,
  order_code: "FG-R9XT-4MLA",
  declared_value_millimes: null,
  answer_due_at: "2026-12-23T09:00:00Z",
  created_at: "2026-12-21T09:00:00Z",
  updated_at: "2026-12-21T09:00:00Z",
  ...over,
});

export const claimsOfRecords = (): Of<QueueItem>[] => [
  claim("T-2041", YASMINE_ID, {
    category: "loss",
    priority: "critical",
    declared_value_millimes: 250_000,
    assignee: { id: "acc-agent", name: "Nadia B." },
  }),
  claim("T-1990", YASMINE_ID, {
    state: "resolved",
    answer_due_at: null,
    created_at: "2026-11-30T09:00:00Z",
  }),
  claim("T-2050", AMEL_ID, { customer_name: "Amel B." }),
];

export const invoicesOfRecords = () => [
  {
    record: YASMINE_ID,
    ...invoice({ id: INV_UNPAID, number: "FAC-2026-0000012", status: "unpaid" }),
  },
  {
    record: YASMINE_ID,
    ...invoice({
      id: INV_PAID,
      number: "FAC-2026-0000010",
      status: "paid",
      total_millimes: 9520,
      due_millimes: 0,
    }),
  },
  {
    record: RIM_ID,
    ...invoice({ id: INV_PARTIAL, number: "FAC-2026-0000011", status: "partial" }),
  },
];

export const paymentsOfRecords = () => [
  {
    record: YASMINE_ID,
    ...payment({
      id: "pay-1",
      method: "transfer",
      invoice_id: INV_PAID,
      invoice_number: "FAC-2026-0000010",
    }),
  },
  {
    record: YASMINE_ID,
    ...payment({
      id: "pay-2",
      method: "check",
      reference: "CH-004512",
      status: "canceled",
      cancel_reason: "Chèque impayé",
      invoice_id: INV_UNPAID,
      invoice_number: "FAC-2026-0000012",
    }),
  },
  { record: RIM_ID, ...payment({ id: "pay-3", method: "cash", reference: "ESP-1" }) },
];

type Recurring = components["schemas"]["RecurringOrder"];
type Day = Recurring["recent_days"][number];
const window = (day: string) => ({
  day,
  start_at: `${day}T08:00:00Z`,
  end_at: `${day}T10:00:00Z`,
});
export const past = (day: string, state: Day["state"], order: string | null = null): Day => ({
  day,
  start_at: `${day}T08:00:00Z`,
  state,
  reason: null,
  order_id: order,
  tracking_number: order ? "FG-7K4M-2QXP" : null,
});

export const recurring = (over: Partial<Recurring> & { id: string }): Recurring => ({
  source_order_id: "0196f000-0000-7000-8000-00000000a001",
  tracking_number: "FG-R9XT-4MLA",
  recipient_name: "Rim A.",
  weekdays: [1, 3],
  pickup_start: "09:00",
  pickup_end: "11:00",
  service: "standard",
  payment_mode: "cashPickup",
  agreed_total_millimes: 8500,
  agreed_fees: { retry_fee_millimes: 3000, return_fee_millimes: 4000, travel_fee_millimes: 2000 },
  next_day: window("2026-12-28"),
  waiting: [],
  recent_days: [],
  created_at: "2026-12-01T09:00:00Z",
  stopped_at: null,
  ...over,
});

/** The last order placed by the first one. */
export const RECURRING_ORDER_ID = "0196f000-0000-7000-8000-00000000a002";

/** Yasmine's: one running, one that waits for her yes (two days, its recipient gone), one stopped. */
export const recurringOfYasmine = (): Recurring[] => [
  recurring({
    id: "rec-1",
    recent_days: [past("2026-12-23", "ordered", RECURRING_ORDER_ID), past("2026-12-21", "skipped")],
  }),
  recurring({
    id: "rec-2",
    tracking_number: "FG-2HDW-8PQC",
    recipient_name: "",
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    agreed_total_millimes: 12000,
    next_day: window("2026-12-26"),
    waiting: [
      { ...window("2026-12-24"), reason: "priceChanged" },
      { ...window("2026-12-25"), reason: "paymentRefused" },
    ],
    recent_days: [past("2026-12-25", "waiting"), past("2026-12-24", "waiting")],
  }),
  recurring({
    id: "rec-3",
    tracking_number: "FG-5NVA-3KTE",
    recipient_name: "Sonia M.",
    weekdays: [5],
    next_day: null,
    stopped_at: "2026-12-10T09:00:00Z",
    recent_days: Array.from({ length: 10 }, (_, i) =>
      past(`2026-11-${String(28 - i).padStart(2, "0")}`, "skipped"),
    ),
  }),
];

/** The rows of one record (every row without the parameter), a page at a time, as the API would. */
function pageOf<T extends { record: string }>(rows: T[], query: URLSearchParams, size: number) {
  const id = query.get("customer_record_id");
  const found = id === null ? rows : rows.filter((r) => r.record === id);
  const from = Number(query.get("cursor") ?? 0);
  const to = from + Math.min(size, Number(query.get("limit") ?? size));
  return {
    items: found.slice(from, to).map(({ record: _record, ...row }) => row),
    next_cursor: to < found.length ? String(to) : null,
  };
}

export function customersApi(
  init: { records?: CustomerRecord[]; pageSize?: number; money?: boolean } = {},
) {
  const state = {
    records: init.records ?? records(),
    pageSize: init.pageSize ?? 50,
    /** False for Agent and Service client: no money, no counts. */
    money: init.money ?? true,
    /** Only Admin reads the former members: null for every other role. */
    admin: false,
    /** What the next PATCH, suspend, reopen or account closing answers instead of doing it. */
    refuse: null as Reply | null,
    claims: claimsOfRecords(),
    invoices: invoicesOfRecords(),
    payments: paymentsOfRecords(),
    /** CMD-11: the recurring orders, by customer record. */
    recurring: { [YASMINE_ID]: recurringOfYasmine() } as Record<string, Recurring[]>,
    recurringReply: null as Reply | null,
    /** While set, the queue, the invoices and the payments answer this instead. */
    listReply: null as Reply | null,
  };
  const masked = (r: CustomerRecord): CustomerRecord => {
    const seen = state.admin ? r : { ...r, former_members: null };
    return state.money ? seen : { ...seen, finance: null, revenue_30d_millimes: null };
  };
  const summary = (r: CustomerRecord): Summary => ({
    id: r.id,
    kind: r.kind,
    name: r.name,
    status: r.status,
    suspended: r.suspension !== null,
    orders_30d: r.orders_30d,
    returned_30d: r.returned_30d,
    finance: masked(r).finance,
  });
  const taken = (body: { phone?: string; email?: string | null }, self?: string): Reply | null => {
    for (const r of state.records.filter((x) => x.id !== self)) {
      if (body.phone && r.phone === body.phone)
        return error(422, "RULE_REFUSED", "phone", "phoneTaken");
      if (body.email && r.email === body.email)
        return error(422, "RULE_REFUSED", "email", "emailTaken");
    }
    return null;
  };
  const handler = (call: Call): Reply | undefined => {
    const { method, path } = call;
    const query = new URLSearchParams(call.search);
    if (method === "GET" && path === "/v1/recurring-orders") {
      // Staff read one customer's: without the record the API refuses, so does the fake.
      const id = query.get("customer_record_id");
      if (!id) return error(400, "VALIDATION_FAILED");
      return state.recurringReply ?? { status: 200, body: { items: state.recurring[id] ?? [] } };
    }
    if (method === "GET" && /^\/v1\/(tickets\/queue|invoices|payments)$/.test(path)) {
      if (state.listReply) return state.listReply;
      if (path === "/v1/invoices")
        return { status: 200, body: pageOf(state.invoices, query, state.pageSize) };
      if (path === "/v1/payments") {
        const status = query.get("status");
        const kept = state.payments.filter((p) => !status || p.status === status);
        return { status: 200, body: pageOf(kept, query, state.pageSize) };
      }
      const id = query.get("customer_record_id");
      const mine = state.claims.filter((c) => id === null || c.record === id);
      const resolved = mine.filter((c) => c.state === "resolved");
      const open = mine.filter((c) => c.state !== "resolved");
      const view = query.get("view") ?? "open";
      return {
        status: 200,
        body: {
          ...pageOf(
            view === "open" ? open : view === "resolved" ? resolved : [],
            query,
            state.pageSize,
          ),
          counts: { open: open.length, mine: 0, due_soon: 0, resolved: resolved.length },
        },
      };
    }
    if (path === "/v1/customer-records" && method === "GET") {
      const view = query.get("view");
      const q = (query.get("q") ?? "").toLowerCase();
      const found = state.records.filter(
        (r) =>
          (!q ||
            r.name?.toLowerCase().includes(q) ||
            (r.phone !== null && r.phone === normalizePhone(q))) &&
          (view === "merchant" || view === "individual" ? r.kind === view : true) &&
          (view === "overdue" ? r.finance?.credit_state === "overdue" : true) &&
          (view === "to_approve" ? r.finance?.contract_to_approve : true) &&
          (view === "suspended" ? r.suspension !== null && r.status === "active" : true),
      );
      const from = Number(query.get("cursor") ?? 0);
      const to = from + state.pageSize;
      return {
        status: 200,
        body: {
          items: found.slice(from, to).map(summary),
          counts:
            state.money && from === 0
              ? {
                  overdue: state.records.filter((r) => r.finance?.credit_state === "overdue")
                    .length,
                  to_approve: state.records.filter((r) => r.finance?.contract_to_approve).length,
                }
              : null,
          next_cursor: to < found.length ? String(to) : null,
        },
      };
    }
    if (path === "/v1/customer-records" && method === "POST") {
      const body = call.body as components["schemas"]["CustomerRecordCreate"];
      const refused = taken(body);
      if (refused) return refused;
      const made = customerRecord({
        id: NEW_ID,
        kind: body.kind,
        name: body.name,
        phone: body.phone,
        email: body.email ?? null,
        tax_number: body.tax_number ?? null,
        billing_address: body.billing_address ?? null,
      });
      state.records.push(made);
      return { status: 201, body: masked(made) };
    }
    const step = /^\/v1\/customer-records\/([^/]+)\/(suspend|reopen)$/.exec(path);
    if (step && method === "POST") {
      const record = state.records.find((r) => r.id === step[1]);
      if (!record) return error(404, "NOT_FOUND");
      if (record.status === "closed") return error(409, "STATE_CONFLICT", "id", "closed");
      const suspend = step[2] === "suspend";
      if (suspend === (record.suspension !== null))
        return error(409, "STATE_CONFLICT", "id", suspend ? "alreadySuspended" : "notSuspended");
      if (state.refuse) return state.refuse;
      const { reason } = call.body as components["schemas"]["CustomerSuspensionReason"];
      record.suspension = suspend ? { reason, suspended_at: "2026-12-20T23:30:00Z" } : null;
      return { status: 200, body: masked(record) };
    }
    const close = /^\/v1\/customer-records\/([^/]+)\/former-members\/([^/]+)\/close$/.exec(path);
    if (close && method === "POST") {
      const record = state.records.find((r) => r.id === close[1]);
      const person = record?.former_members?.find((p) => p.account_id === close[2]);
      if (!record || !person) return error(404, "NOT_FOUND");
      if (state.refuse) return state.refuse;
      record.former_members = record.former_members!.filter((p) => p !== person);
      return { status: 200, body: masked(record) };
    }
    const one = /^\/v1\/customer-records\/([^/]+)$/.exec(path);
    if (!one) return undefined;
    const found = state.records.find((r) => r.id === one[1]);
    if (!found) return error(404, "NOT_FOUND");
    if (method === "GET") return { status: 200, body: masked(found) };
    if (method === "PATCH") {
      if (state.refuse) return state.refuse;
      const body = call.body as components["schemas"]["CustomerRecordUpdate"];
      const refused = taken(body, found.id);
      if (refused) return refused;
      const { contact_name, ...rest } = body;
      Object.assign(found, rest);
      const contact = found.contacts[0];
      if (contact && contact_name) contact.name = contact_name;
      return { status: 200, body: masked(found) };
    }
    return undefined;
  };
  return { state, handler };
}
