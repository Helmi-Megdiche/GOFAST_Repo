import { normalizePhone } from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import type { Call } from "./helpers";

// BOR7: a small stateful /v1/customer-records (A10, A11), typed on the contract. Fake names and Tunisian-format fake phones only.

export type CustomerRecord = components["schemas"]["CustomerRecord"];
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
    tax_number: kind === "merchant" ? "1234567/A" : null,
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
    orders_30d: 182,
    returned_30d: 22,
    revenue_30d_millimes: 1_638_000,
    finance: finance({
      has_contract: true,
      outstanding_millimes: 386_400,
      credit_limit_millimes: 1_000_000,
    }),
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
