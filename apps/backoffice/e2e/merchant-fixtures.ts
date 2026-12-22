import type { components } from "@fastgo/contract";
import { customerRecord } from "./customers-fixtures";
import type { Call } from "./helpers";

// MER9: a small stateful /v1 for the companies, contracts and COD payouts (A11, A23, A25), typed on the contract, plugged in
// `fakeApi({ handlers })`. The state is shared by every page of a test, so several roles work on the same data. Fake names only.

export type Company = components["schemas"]["Company"];
export type Contract = components["schemas"]["Contract"];
export type Payout = components["schemas"]["CodPayoutDetail"];

type Reply = { status: number; body?: unknown } | "abort";

export const YASMINE = "aa1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
export const RIM = "aa1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a02";
export const NOUR = "aa1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a03";
export const SALMA = "aa1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a04";
export const OLD_CONTRACT = "bb1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
export const OLD_PAYOUT = "cc1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01";
export const OVERDUE_INVOICE = "dd1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";

export const todayTunis = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Tunis",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
const shift = (date: string, days: number) => {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
};
/** The latest Tuesday today or before (D10). */
export const tuesday = () => {
  const today = todayTunis();
  return shift(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 5) % 7));
};

const company = (id: string, legal_name: string, tax_number: string | null): Company => ({
  id,
  legal_name,
  tax_number,
  status: "active",
  created_at: "2026-09-03T08:00:00Z",
});
const COMPANIES: Company[] = [
  company(YASMINE, "Boutique Yasmine", "1234567/A"),
  company(RIM, "Maison Rim", "7654321/B"),
  company(NOUR, "Boutique Nour", null),
  company(SALMA, "Atelier Salma", "1112223/C"),
];

const contract = (id: string, c: Company, over: Partial<Contract> = {}): Contract => ({
  id,
  company_id: c.id,
  company_name: c.legal_name,
  status: "approved",
  credit_limit_millimes: 1_000_000,
  payment_terms_days: 30,
  cod_cycle: "weekly",
  cod_offsets_overdue: false,
  created_by: "acc-admin",
  created_at: "2026-10-01T08:00:00Z",
  approved_by: "acc-operations",
  approved_at: "2026-10-02T08:00:00Z",
  ended_at: null,
  ...over,
});

type Parcel = { company_id: string; tracking: string; collected: number };
const PARCELS: Parcel[] = [
  { company_id: YASMINE, tracking: "FG-7K4M-2QXP", collected: 1_200_001 },
  { company_id: YASMINE, tracking: "FG-3H9R-5WLD", collected: 48_500 },
  { company_id: RIM, tracking: "FG-R9XT-4MLA", collected: 980_000 },
  { company_id: NOUR, tracking: "FG-3WNA-9TZD", collected: 410_000 },
];
/** What each company owes on an overdue invoice. */
const OVERDUE: Record<string, number> = { [YASMINE]: 96_000 };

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

const oldPayout = (): Payout => {
  const on = shift(tuesday(), -7);
  return {
    id: OLD_PAYOUT,
    company_id: SALMA,
    company_name: "Atelier Salma",
    payout_on: on,
    period_from: shift(on, -7),
    period_to: shift(on, -1),
    status: "transferred",
    parcel_count: 1,
    collected_millimes: 270_000,
    fees_millimes: 0,
    deducted_millimes: 0,
    net_millimes: 270_000,
    prepared_at: `${on}T08:00:00Z`,
    transferred_on: on,
    transfer_reference: "VIR-88102",
    lines: [
      {
        parcel_id: "ee-old",
        barcode: "B0",
        tracking_number: "FG-N7LP-2DXH",
        delivered_at: `${shift(on, -3)}T10:00:00Z`,
        cod_millimes: 270_000,
        collected_millimes: 270_000,
        fee_millimes: 0,
      },
    ],
    deductions: [],
  };
};

export function merchantApi(init: { contracts?: Contract[]; pageSize?: number } = {}) {
  const state = {
    companies: structuredClone(COMPANIES),
    contracts: init.contracts ?? [
      contract(OLD_CONTRACT, COMPANIES[0]!, { cod_offsets_overdue: true }),
    ],
    parcels: structuredClone(PARCELS),
    payouts: [oldPayout()] as Payout[],
    actor: "acc-accountant",
    pageSize: init.pageSize ?? 50,
    /** Company id -> what happens to its next createCodPayout: the answer is lost after the work, or a 500 with nothing done. */
    fault: new Map<string, "lost" | "down">(),
    /** Idempotency-Key -> first answer (R202). */
    replies: new Map<string, Reply>(),
    seq: 0,
  };
  const page = <T>(items: T[], query: URLSearchParams) => {
    const from = Number(query.get("cursor") ?? 0);
    const to = from + state.pageSize;
    return { items: items.slice(from, to), next_cursor: to < items.length ? String(to) : null };
  };
  const inForce = (id: string) =>
    state.contracts.find((c) => c.company_id === id && c.status === "approved");
  const pending = (id: string, on: string) =>
    state.payouts.some((p) => p.company_id === id && p.payout_on === on)
      ? []
      : state.parcels.filter((p) => p.company_id === id);

  const create = (companyId: string, on: string): Reply => {
    const c = state.companies.find((x) => x.id === companyId);
    if (!c) return error(404, "NOT_FOUND");
    if (on > todayTunis()) return error(409, "STATE_CONFLICT", "tooEarly");
    if (state.payouts.some((p) => p.company_id === c.id && p.payout_on === on))
      return error(409, "STATE_CONFLICT", "alreadyPrepared");
    const parcels = state.parcels.filter((p) => p.company_id === c.id);
    if (parcels.length === 0) return error(409, "STATE_CONFLICT", "nothingToPay");
    const collected = parcels.reduce((n, p) => n + p.collected, 0);
    const deducted = inForce(c.id)?.cod_offsets_overdue
      ? Math.min(OVERDUE[c.id] ?? 0, collected)
      : 0;
    const payout: Payout = {
      id: `cc1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1${String(++state.seq).padStart(3, "0")}`,
      company_id: c.id,
      company_name: c.legal_name,
      payout_on: on,
      period_from: shift(on, -7),
      period_to: shift(on, -1),
      status: collected === deducted ? "offset" : "prepared",
      parcel_count: parcels.length,
      collected_millimes: collected,
      fees_millimes: 0,
      deducted_millimes: deducted,
      net_millimes: collected - deducted,
      prepared_at: `${on}T09:00:00Z`,
      transferred_on: null,
      transfer_reference: null,
      lines: parcels.map((p) => ({
        parcel_id: p.tracking,
        barcode: p.tracking,
        tracking_number: p.tracking,
        delivered_at: `${shift(on, -2)}T10:00:00Z`,
        cod_millimes: p.collected,
        collected_millimes: p.collected,
        fee_millimes: 0,
      })),
      deductions: deducted
        ? [
            {
              invoice_id: OVERDUE_INVOICE,
              invoice_number: "FAC-2026-0000007",
              due_on: shift(on, -10),
              amount_millimes: deducted,
            },
          ]
        : [],
    };
    state.payouts.unshift(payout);
    state.parcels = state.parcels.filter((p) => p.company_id !== c.id);
    return { status: 201, body: payout };
  };

  const handler = (call: Call): Reply | undefined => {
    const query = new URLSearchParams(call.search);
    const { method, path } = call;
    const key = call.headers["idempotency-key"];
    const ok = (body: unknown): Reply => ({ status: 200, body });
    if (method === "POST" && !key) return error(400, "VALIDATION_FAILED", "required");
    if (method === "POST" && state.replies.has(key!)) return state.replies.get(key!)!;
    const keep = (reply: Reply) => {
      if (reply !== "abort" && reply.status < 300) state.replies.set(key!, reply);
      return reply;
    };
    if (method === "GET" && path === "/v1/companies") {
      const q = (query.get("q") ?? "").toLowerCase();
      return ok(
        page(
          state.companies.filter(
            (c) => c.legal_name.toLowerCase().includes(q) || c.tax_number?.startsWith(q),
          ),
          query,
        ),
      );
    }
    // A11 reads the customer record (BOR7): the company as the record gives it. Agent and Service client get no money.
    const record = /^\/v1\/customer-records\/([^/]+)$/.exec(path);
    if (method === "GET" && record) {
      const found = state.companies.find((c) => c.id === record[1]);
      if (!found) return error(404, "NOT_FOUND");
      return ok(
        customerRecord({
          id: found.id,
          name: found.legal_name,
          tax_number: found.tax_number,
          status: found.status,
          created_at: found.created_at,
          revenue_30d_millimes: null,
          finance: null,
        }),
      );
    }
    if (method === "GET" && path === "/v1/contracts") {
      const statuses = query.getAll("status");
      const id = query.get("company_id");
      return ok(
        page(
          state.contracts.filter(
            (c) =>
              (statuses.length === 0 || statuses.includes(c.status)) &&
              (!id || c.company_id === id),
          ),
          query,
        ),
      );
    }
    if (method === "POST" && path === "/v1/contracts") {
      const body = call.body as components["schemas"]["ContractCreate"];
      const c = state.companies.find((x) => x.id === body.company_id);
      if (!c) return error(404, "NOT_FOUND");
      const created = contract(
        `bb1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2${String(++state.seq).padStart(3, "0")}`,
        c,
        {
          status: "draft",
          credit_limit_millimes: body.credit_limit_millimes,
          payment_terms_days: body.payment_terms_days,
          cod_offsets_overdue: body.cod_offsets_overdue ?? false,
          created_by: state.actor,
          created_at: "2026-12-20T09:00:00Z",
          approved_by: null,
          approved_at: null,
        },
      );
      state.contracts.unshift(created);
      return keep({ status: 201, body: created });
    }
    const approve = /^\/v1\/contracts\/([^/]+)\/approve$/.exec(path);
    if (method === "POST" && approve) {
      const found = state.contracts.find((c) => c.id === approve[1]);
      if (!found) return error(404, "NOT_FOUND");
      if (found.status !== "draft") return error(409, "STATE_CONFLICT", "notDraft");
      const before = inForce(found.company_id);
      if (before) Object.assign(before, { status: "ended", ended_at: "2026-12-21T09:00:00Z" });
      Object.assign(found, {
        status: "approved",
        approved_by: state.actor,
        approved_at: "2026-12-21T09:00:00Z",
      });
      return keep({ status: 200, body: found });
    }
    if (method === "GET" && path === "/v1/credit-balance") {
      const id = query.get("company_id")!;
      const active = inForce(id);
      return ok({
        company_id: id,
        credit_limit_millimes: active?.credit_limit_millimes ?? null,
        payment_terms_days: active?.payment_terms_days ?? null,
        outstanding_millimes: 386_400,
        open_orders_millimes: 386_400,
        unbilled_millimes: 0,
        invoiced_due_millimes: 0,
        available_millimes: active ? active.credit_limit_millimes - 386_400 : null,
        overdue_invoices: 0,
        account_payment: active ? "allowed" : "contractRequired",
      } satisfies components["schemas"]["CreditBalance"]);
    }
    if (method === "GET" && path === "/v1/cod-balance") {
      const on = query.get("payout_on")!;
      const only = query.get("company_id");
      const items = state.companies
        .filter((c) => !only || c.id === only)
        .map((c) => ({ c, parcels: pending(c.id, on) }))
        .filter((x) => x.parcels.length > 0)
        .map(({ c, parcels }) => ({
          company_id: c.id,
          company_name: c.legal_name,
          parcel_count: parcels.length,
          collected_millimes: parcels.reduce((n, p) => n + p.collected, 0),
        }));
      const net = (status: string) =>
        state.payouts.filter((p) => p.status === status).reduce((n, p) => n + p.net_millimes, 0);
      return ok({
        payout_on: on,
        company_count: items.length,
        to_prepare_millimes: items.reduce((n, i) => n + i.collected_millimes, 0),
        to_transfer_millimes: net("prepared"),
        with_drivers_millimes: 104_650,
        transferred_month_millimes: net("transferred"),
        ...page(items, query),
      } satisfies components["schemas"]["CodBalance"]);
    }
    if (method === "GET" && path === "/v1/cod-payouts") {
      const status = query.get("status");
      const id = query.get("company_id");
      return ok(
        page(
          state.payouts
            .filter((p) => (!status || p.status === status) && (!id || p.company_id === id))
            // The list has no statement.
            .map((p) => ({ ...p, lines: undefined, deductions: undefined })),
          query,
        ),
      );
    }
    if (method === "POST" && path === "/v1/cod-payouts") {
      const body = call.body as { company_id: string; payout_on: string };
      const fault = state.fault.get(body.company_id);
      state.fault.delete(body.company_id);
      if (fault === "down") return error(500, "INTERNAL_ERROR");
      const reply = keep(create(body.company_id, body.payout_on));
      return fault === "lost" ? "abort" : reply;
    }
    const transfer = /^\/v1\/cod-payouts\/([^/]+)\/transfer$/.exec(path);
    if (method === "POST" && transfer) {
      const found = state.payouts.find((p) => p.id === transfer[1]);
      if (!found) return error(404, "NOT_FOUND");
      const body = call.body as { reference: string; transferred_on: string };
      if (found.status !== "prepared") return error(409, "STATE_CONFLICT", "notPrepared");
      if (body.transferred_on > todayTunis()) return error(422, "RULE_REFUSED", "futureDate");
      Object.assign(found, {
        status: "transferred",
        transfer_reference: body.reference,
        transferred_on: body.transferred_on,
      });
      return keep({ status: 200, body: found });
    }
    const one = /^\/v1\/cod-payouts\/([^/]+)$/.exec(path);
    if (method === "GET" && one) {
      const found = state.payouts.find((p) => p.id === one[1]);
      return found ? ok(found) : error(404, "NOT_FOUND");
    }
    return undefined;
  };
  return { state, handler };
}
