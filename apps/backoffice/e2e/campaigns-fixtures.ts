import type { components } from "@fastgo/contract";
import type { Call } from "./helpers";

// BO-18 (YB1): a stateful fake of /v1/campaigns, to be given to `fakeApi({ handlers })`. Fake names only; every date is fixed.

export type Campaign = components["schemas"]["Campaign"];
type Reply =
  { status: number; body?: unknown; headers?: Record<string, string> } | "abort" | undefined;

const zero = { waiting: 0, sent: 0, failed: 0, skipped: 0 };
const NAMES: Record<string, string> = {
  "acc-management": "Leila M.",
  "acc-operations": "Sami T.",
  "acc-admin": "Nadia B.",
};

export const TEXTS = {
  sms: {
    fr: "Apex Delivery : -20 % sur vos envois cette semaine !",
    ar: "Apex Delivery: تخفيض 20٪ على إرسالياتكم هذا الأسبوع!",
    en: "Apex Delivery: 20% off your deliveries this week!",
  },
  email: {
    fr: { subject: "Cette semaine, -20 % sur vos envois", body: "Bonjour,\n\nProfitez-en." },
    ar: { subject: "تخفيض 20٪ هذا الأسبوع", body: "مرحبا،\n\nاغتنموا الفرصة." },
    en: { subject: "20% off this week", body: "Hello,\n\nMake the most of it." },
  },
};

let next = 0;
export function campaign(over: Partial<Campaign> = {}): Campaign {
  next += 1;
  return {
    id: `00000000-0000-4000-8000-${String(next).padStart(12, "0")}`,
    name: "Semaine du printemps",
    audience: "all",
    sms: TEXTS.sms,
    email: TEXTS.email,
    starts_on: "2099-03-01",
    ends_on: "2099-03-07",
    state: "draft",
    sms_counts: zero,
    email_counts: zero,
    opt_outs: 0,
    created_by: "acc-operations",
    created_by_name: "Sami T.",
    created_at: "2030-02-20T09:00:00Z",
    approved_by: null,
    approved_by_name: null,
    approved_at: null,
    stopped_by: null,
    stopped_by_name: null,
    stopped_at: null,
    ...over,
  };
}

const approved = {
  approved_by: "acc-management",
  approved_by_name: "Leila M.",
  approved_at: "2030-02-21T09:00:00Z",
};

export const campaigns = (): Campaign[] => [
  campaign({ name: "Semaine du printemps" }),
  campaign({
    name: "Rentrée des commerçants",
    audience: "merchants",
    email: null,
    state: "sending",
    sms_counts: { waiting: 8, sent: 120, failed: 2, skipped: 1 },
    opt_outs: 3,
    ...approved,
  }),
  campaign({
    name: "Vœux de fin d'année",
    audience: "individuals",
    sms: null,
    state: "stopped",
    email_counts: { waiting: 0, sent: 40, failed: 0, skipped: 12 },
    opt_outs: 1,
    ...approved,
    stopped_by: "acc-operations",
    stopped_by_name: "Sami T.",
    stopped_at: "2030-02-22T09:00:00Z",
  }),
];

export function campaignApi(init: { items?: Campaign[] } = {}) {
  const state = {
    actor: "acc-operations",
    items: init.items ?? campaigns(),
    reach: { people: 260, sms: 240, email: 180, emails_per_day: 50 },
    /** The status of GET /v1/campaigns and of the reach. */
    listStatus: 200,
    reachStatus: 200,
    /** The next write is done, and its answer is lost. */
    loseNext: false,
    /** The next write is refused with this answer. */
    refuse: null as null | { status: number; code: string; name?: string; reason?: string },
    pageSize: 20,
    /** The writes by idempotency key: a replay writes nothing. */
    done: new Map<string, unknown>(),
    writes: 0,
  };
  const error = (status: number, code: string, name = "", reason = ""): Reply => ({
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
  const write = (call: Call, status: number, make: () => Campaign): Reply => {
    const key = call.headers["idempotency-key"]!;
    if (state.refuse) {
      const { status, code, name, reason } = state.refuse;
      state.refuse = null;
      return error(status, code, name, reason);
    }
    let body = state.done.get(key);
    if (!body) {
      body = make();
      state.writes += 1;
      state.done.set(key, body);
    }
    if (state.loseNext) {
      state.loseNext = false;
      return "abort";
    }
    return { status, body };
  };
  const handler = (call: Call): Reply => {
    const { method, path } = call;
    const query = new URLSearchParams(call.search);
    if (method === "GET" && path === "/v1/campaigns") {
      if (state.listStatus !== 200) return error(state.listStatus, "X");
      const from = Number(query.get("cursor") ?? 0);
      const end = from + state.pageSize;
      return {
        status: 200,
        body: {
          items: state.items.slice(from, end),
          next_cursor: end < state.items.length ? String(end) : null,
        },
      };
    }
    if (method === "GET" && path === "/v1/campaigns/audience")
      return state.reachStatus === 200
        ? { status: 200, body: state.reach }
        : error(state.reachStatus, "X");
    if (method === "POST" && path === "/v1/campaigns")
      return write(call, 201, () => {
        const created = campaign({
          ...(call.body as Partial<Campaign>),
          created_by: state.actor,
          created_by_name: NAMES[state.actor] ?? "",
        });
        state.items.unshift(created);
        return created;
      });
    const step = /^\/v1\/campaigns\/([^/]+)\/(approve|stop)$/.exec(path);
    if (method === "POST" && step) {
      const found = state.items.find((c) => c.id === step[1]);
      if (!found) return error(404, "NOT_FOUND");
      return write(call, 200, () => {
        Object.assign(
          found,
          step[2] === "approve"
            ? { state: "scheduled", ...approved }
            : {
                state: "stopped",
                stopped_by: state.actor,
                stopped_by_name: NAMES[state.actor] ?? "",
                stopped_at: "2030-02-23T09:00:00Z",
              },
        );
        return { ...found };
      });
    }
    return undefined;
  };
  return { state, handler };
}
