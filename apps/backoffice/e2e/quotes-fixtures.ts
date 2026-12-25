import type { components } from "@fastgo/contract";
import { claimsApi } from "./claims-fixtures";
import type { Call } from "./helpers";
import { pricingApi } from "./pricing-fixtures";

// GES-10 (YB3): a stateful fake of /v1/merchant-quotes, to be given to `fakeApi({ handlers })` with the tickets and the price grids.
// Fake names only; dates that must not expire are far ahead.

export type Quote = components["schemas"]["MerchantQuote"];
type QuoteCreate = components["schemas"]["MerchantQuoteCreate"];
type Reply =
  { status: number; body?: unknown; headers?: Record<string, string> } | "abort" | undefined;

export const TICKET = "T-2030";
export const COMPANY = {
  id: "c0000000-0000-4000-8000-000000000001",
  legal_name: "Maison Rim SARL",
  tax_number: "1234567/A",
};
export const REQUEST =
  "Bonjour, nous envoyons environ 40 colis par semaine depuis le Lac.\nPouvez-vous nous faire un devis ?";
const NAMES: Record<string, string> = {
  "acc-management": "Leila M.",
  "acc-operations": "Sami T.",
  "acc-admin": "Nadia B.",
};
const AT = "2030-02-20T09:00:00Z";

let next = 0;
export function quote(over: Partial<Quote> = {}): Quote {
  next += 1;
  return {
    id: `d0000000-0000-4000-8000-${String(next).padStart(12, "0")}`,
    number: `DV-${String(next).padStart(4, "0")}`,
    status: "draft",
    expired: false,
    ticket_ref: TICKET,
    company_id: null,
    company_name: null,
    shop: "Maison Rim",
    phone: "+21624123456",
    email: "rim@fastgo.example",
    valid_until: "2099-03-31",
    terms: {
      credit_limit_millimes: 500_000,
      payment_terms_days: 30,
      cod_cycle: "weekly",
      cod_offsets_overdue: true,
    },
    prices: [
      { service: "express", zone_id: null, base_millimes: 5500, packaging_millimes: null },
      { service: "standard", zone_id: null, base_millimes: 3800, packaging_millimes: 500 },
    ],
    fees: {
      distance_millimes: null,
      weight_included_g: 5000,
      weight_per_kg_millimes: 500,
      fragile_millimes: null,
    },
    created_by: "acc-operations",
    created_by_name: "Sami T.",
    created_at: AT,
    approved_by: null,
    approved_by_name: null,
    approved_at: null,
    closed_by_name: null,
    closed_at: null,
    contract_id: null,
    price_list_id: null,
    contracted_at: null,
    ...over,
  };
}

export const approved = {
  status: "approved",
  approved_by: "acc-management",
  approved_by_name: "Leila M.",
  approved_at: AT,
} as const;

const error = (status: number, code: string, reason?: string, name = "status"): Reply => ({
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

export function quotesApi(init: { quotes?: Quote[]; pageSize?: number } = {}) {
  const tickets = claimsApi("operations");
  const request = tickets.find(TICKET)!;
  request.contact = {
    request_type: "quote",
    name: "Maison Rim",
    phone: "+21624123456",
    email: "rim@fastgo.example",
    tracking_code: null,
    has_file: false,
    file: null,
  };
  request.messages = [{ ...request.messages[0]!, body: REQUEST }];
  const prices = pricingApi();
  const state = {
    actor: "acc-operations",
    quotes: init.quotes ?? [],
    /** The next step is refused with this answer. */
    refuse: null as Reply | null,
    /** The next write is done, but its answer is lost. */
    loseNext: false,
    replies: new Map<string, Reply>(),
  };
  const lose = (reply: Reply): Reply => {
    if (!state.loseNext) return reply;
    state.loseNext = false;
    return "abort";
  };
  const write = (call: Call, run: () => Reply): Reply => {
    const key = call.headers["idempotency-key"]!;
    const stored = state.replies.get(key);
    if (stored) return stored;
    if (state.refuse) {
      const refused = state.refuse;
      state.refuse = null;
      return refused;
    }
    const reply = run();
    state.replies.set(key, reply);
    return lose(reply);
  };
  const handler = (call: Call): Reply => {
    const { method, path } = call;
    const query = new URLSearchParams(call.search);
    // The other tabs of A25 are read with the page.
    if (method === "GET" && path === "/v1/contracts")
      return { status: 200, body: { items: [], next_cursor: null } };
    if (method === "GET" && path === "/v1/companies")
      return { status: 200, body: { items: [COMPANY], next_cursor: null } };
    if (path === "/v1/merchant-quotes" && method === "GET") {
      const status = query.getAll("status");
      const ticket = query.get("ticket_ref");
      const all = state.quotes
        .filter((q) => status.length === 0 || status.includes(q.status))
        .filter((q) => !ticket || q.ticket_ref === ticket);
      const size = init.pageSize ?? 50;
      const from = Number(query.get("cursor") ?? 0);
      return {
        status: 200,
        body: {
          items: all.slice(from, from + size),
          next_cursor: from + size < all.length ? String(from + size) : null,
        },
      };
    }
    if (path === "/v1/merchant-quotes" && method === "POST")
      return write(call, () => {
        const body = call.body as QuoteCreate;
        const made = quote({
          ...body,
          ticket_ref: body.ticket_ref ?? null,
          company_id: body.company_id ?? null,
          company_name: body.company_id ? COMPANY.legal_name : null,
          created_by: state.actor,
          created_by_name: NAMES[state.actor]!,
        });
        state.quotes.unshift(made);
        return { status: 201, body: made };
      });
    const match = /^\/v1\/merchant-quotes\/([^/]+)(\/approve|\/close|\/contract)?$/.exec(path);
    if (!match) return prices.handler(call) ?? tickets.handler(call);
    const found = state.quotes.find((q) => q.id === match[1]);
    if (!found) return error(404, "NOT_FOUND");
    if (method === "GET") return { status: 200, body: found };
    return write(call, () => {
      if (match[2] === "/approve") {
        if (found.created_by === state.actor)
          return error(403, "SAME_ACTOR", "preparedBySelf", "id");
        Object.assign(found, {
          ...approved,
          approved_by: state.actor,
          approved_by_name: NAMES[state.actor],
        });
      } else if (match[2] === "/close") {
        const { outcome } = call.body as { outcome: "accepted" | "refused" | "withdrawn" };
        Object.assign(found, {
          status: outcome,
          expired: false,
          closed_by_name: NAMES[state.actor],
          closed_at: AT,
        });
      } else {
        const body = call.body as { company_id: string };
        Object.assign(found, {
          status: "contracted",
          company_id: body.company_id,
          company_name: COMPANY.legal_name,
          contract_id: "e0000000-0000-4000-8000-000000000001",
          price_list_id: "f0000000-0000-4000-8000-000000000001",
          contracted_at: AT,
        });
      }
      return { status: 200, body: { ...found } };
    });
  };
  return { state, handler, tickets };
}
