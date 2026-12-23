import type { components } from "@fastgo/contract";
import type { Call } from "./helpers";
import { todayTunis } from "./merchant-fixtures";
import { CATALOG, ZONE_LAC } from "./phone-order-fixtures";

// ADM8: a small stateful /v1 for the price grids, surcharges and settings (A25, A33), typed on the contract, plugged in
// `fakeApi({ handlers })`. Shared by every page of a test, so several roles work on the same data. Fake names only.

export type PriceList = components["schemas"]["PriceList"];
export type Surcharge = components["schemas"]["Surcharge"];
export type Setting = components["schemas"]["Setting"];
export type SettingChange = components["schemas"]["SettingChange"];
type Contract = components["schemas"]["Contract"];
type Reply = { status: number; body?: unknown } | "abort";

export const GENERAL = "bd1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0001";
export { ZONE_LAC };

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
const NAMES: Record<string, string> = {
  "acc-operations": "Sami T.",
  "acc-admin": "Nadia B.",
  "acc-management": "Leila M.",
};

export const line = (
  service: PriceList["prices"][number]["service"],
  base: number,
  packaging: number | null = null,
  zone: string | null = null,
) => ({ service, zone_id: zone, base_millimes: base, packaging_millimes: packaging });

export const grid = (over: Partial<PriceList> = {}): PriceList => ({
  id: GENERAL,
  contract_id: null,
  company_id: null,
  company_name: null,
  version: 1,
  status: "approved",
  in_force: true,
  effective_on: "2026-11-16",
  valid_from: "2026-11-15T23:00:00Z",
  prices: [
    line("express", 6000),
    line("express", 8000, null, ZONE_LAC),
    line("standard", 4000, 500),
    line("scheduled", 5000),
  ],
  fees: {
    distance_millimes: null,
    weight_included_g: 5000,
    weight_per_kg_millimes: 300,
    fragile_millimes: null,
  },
  created_by: null,
  created_by_name: null,
  created_at: "2026-11-15T23:00:00Z",
  approved_by: null,
  approved_by_name: null,
  approved_at: "2026-11-15T23:00:00Z",
  ...over,
});

/** A draft prepared by operations: express changes, a zone line is new, the scheduled offer leaves. */
export const draft = (over: Partial<PriceList> = {}): PriceList =>
  grid({
    id: "bd1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0002",
    version: 2,
    status: "draft",
    in_force: false,
    effective_on: "2027-01-01",
    valid_from: null,
    prices: [
      line("express", 7000),
      line("express", 8000, null, ZONE_LAC),
      line("standard", 4000, 500),
      line("standard", 4500, null, ZONE_LAC),
    ],
    created_by: "acc-operations",
    created_by_name: NAMES["acc-operations"],
    created_at: "2026-12-20T09:00:00Z",
    approved_at: null,
    ...over,
  });

const surcharge = (code: Surcharge["code"], over: Partial<Surcharge> = {}): Surcharge => ({
  code,
  active: false,
  amount_millimes: null,
  ceiling_millimes: null,
  start_hour: null,
  end_hour: null,
  ...over,
});

const setting = (
  name: string,
  unit: string,
  value: number | null,
  over: Partial<Setting> = {},
): Setting => ({
  // Names and units the contract does not have yet are part of the test.
  setting: name as Setting["setting"],
  unit: unit as Setting["unit"],
  value,
  nullable: false,
  minimum: 0,
  maximum: 100_000_000,
  changed_at: null,
  changed_by: null,
  ...over,
});
const SETTINGS = [
  setting("cash_ceiling_b2b_millimes", "millimes", 1_500_000, {
    changed_at: "2026-12-02T10:00:00Z",
    changed_by: "acc-management",
  }),
  setting("cash_ceiling_b2c_millimes", "millimes", 500_000),
  setting("cash_warn_percent", "percent", 80, { minimum: 1, maximum: 100 }),
  setting("cash_handover_cutoff_hour", "hour", 20, { maximum: 23 }),
  setting("cash_answer_hours", "hours", 48),
  setting("auto_confirm_max_millimes", "millimes", null, { nullable: true }),
  setting("auto_confirm_refusals_count", "count", 3, { nullable: true, minimum: 1, maximum: 1000 }),
  setting("auto_confirm_refusals_days", "days", 30, { minimum: 1, maximum: 365 }),
  setting("auto_dispatch_lead_minutes", "minutes", null, { nullable: true, maximum: 1440 }),
  setting("mission_offer_seconds", "seconds", 120, { nullable: true, minimum: 1, maximum: 86400 }),
  setting("mission_refusals_alert", "count", 3, { minimum: 1, maximum: 100 }),
  setting("driver_presence_seconds", "seconds", 90, { minimum: 30, maximum: 3600 }),
  setting("proof_distance_alert_m", "meters", 300, { minimum: 10, maximum: 100_000 }),
  setting("cancel_fee_millimes", "millimes", 5_000),
  setting("retry_fee_millimes", "millimes", 0),
  setting("return_fee_millimes", "millimes", 6_000),
  setting("travel_fee_millimes", "millimes", 7_000),
  setting("driver_alerts_escalate_count", "count", 3, { minimum: 1, maximum: 100 }),
  setting("driver_alerts_window_hours", "hours", 24, { minimum: 1, maximum: 720 }),
  setting("promise_express_hours", "hours", 4, { minimum: 1, maximum: 72 }),
  setting("promise_standard_days", "days", 1, { minimum: 0, maximum: 30 }),
  setting("confirm_alert_express_minutes", "minutes", 15, { minimum: 1, maximum: 1440 }),
  setting("brand_new_setting", "furlongs", 7),
];

export function pricingApi(
  init: { grids?: PriceList[]; contracts?: () => Contract[]; pageSize?: number } = {},
) {
  const state = {
    actor: "acc-operations",
    grids: init.grids ?? [grid()],
    surcharges: [
      surcharge("night", { amount_millimes: 1000, ceiling_millimes: 2000, start_hour: 21 }),
      surcharge("rain", { amount_millimes: 800, ceiling_millimes: 1500 }),
      surcharge("demand"),
    ],
    settings: structuredClone(SETTINGS),
    changes: [] as SettingChange[],
    /** The next approval of a grid is refused as if the person had prepared it (CC4). */
    forceSameActor: false,
    /** The next creation of a grid is done, but its answer is lost. */
    loseNext: false,
    /** Idempotency-Key -> first answer (R202). */
    replies: new Map<string, Reply>(),
    seq: 0,
  };
  const page = <T>(items: T[], query: URLSearchParams) => {
    const size = init.pageSize ?? 50;
    const from = Number(query.get("cursor") ?? 0);
    const to = from + size;
    return { items: items.slice(from, to), next_cursor: to < items.length ? String(to) : null };
  };
  const ok = (body: unknown): Reply => ({ status: 200, body });
  const companyOf = (contractId: string) =>
    init.contracts?.().find((c) => c.id === contractId) ?? null;

  const askChange = (
    body: components["schemas"]["SettingChangeCreate"],
    by: string,
  ): SettingChange | Reply => {
    const contract = body.contract_id ? companyOf(body.contract_id) : null;
    const known = state.settings.find((s) => s.setting === body.setting);
    const [, code, part] = /^(night|rain|demand)_(.+)$/.exec(body.setting) ?? [];
    const sur = state.surcharges.find((s) => s.code === code);
    const before = contract
      ? contract.credit_limit_millimes
      : known
        ? known.value
        : sur
          ? (sur[
              part === "surcharge_millimes"
                ? "amount_millimes"
                : (part as "ceiling_millimes" | "start_hour" | "end_hour")
            ] ?? null)
          : null;
    if (before === body.value) return error(422, "RULE_REFUSED", "unchanged");
    return {
      id: `ch-${++state.seq}`,
      setting: body.setting,
      unit: (known?.unit ??
        (body.setting.endsWith("_hour") ? "hour" : "millimes")) as SettingChange["unit"],
      contract_id: contract?.id ?? null,
      company_id: contract?.company_id ?? null,
      company_name: contract?.company_name ?? null,
      value_before: before,
      value_after: body.value,
      status: "pending",
      outdated: false,
      requested_by: by,
      requested_by_name: NAMES[by] ?? null,
      requested_at: "2026-12-22T09:00:00Z",
      approved_by: null,
      approved_by_name: null,
      approved_at: null,
    };
  };

  const approveChange = (change: SettingChange) => {
    Object.assign(change, {
      status: "approved",
      approved_by: state.actor,
      approved_by_name: NAMES[state.actor] ?? null,
      approved_at: "2026-12-22T10:00:00Z",
    });
    for (const other of state.changes)
      if (
        other !== change &&
        other.status === "pending" &&
        other.setting === change.setting &&
        other.contract_id === change.contract_id
      )
        other.outdated = true;
    const known = state.settings.find((s) => s.setting === change.setting);
    if (known)
      Object.assign(known, { value: change.value_after, changed_at: "2026-12-22T10:00:00Z" });
    const contract = change.contract_id ? companyOf(change.contract_id) : null;
    if (contract) contract.credit_limit_millimes = change.value_after!;
  };

  const handler = (call: Call): Reply | undefined => {
    const { method, path } = call;
    const query = new URLSearchParams(call.search);
    const key = call.headers["idempotency-key"];
    const replay = key ? state.replies.get(key) : undefined;
    const keep = (reply: Reply) => {
      if (key) state.replies.set(key, reply);
      return reply;
    };
    if (method === "GET" && path === "/v1/services") return ok(CATALOG);
    if (method === "GET" && path === "/v1/price-lists") {
      const status = query.getAll("status");
      const scope = query.get("scope");
      const contract = query.get("contract_id");
      return ok(
        page(
          state.grids
            .filter(
              (g) =>
                (!status.length || status.includes(g.status)) &&
                (!scope || (scope === "general") === (g.contract_id === null)) &&
                (!contract || g.contract_id === contract) &&
                (query.get("in_force") !== "true" || g.in_force),
            )
            .sort((a, b) => b.created_at.localeCompare(a.created_at)),
          query,
        ),
      );
    }
    if (method === "POST" && path === "/v1/price-lists") {
      if (replay) return replay;
      const body = call.body as components["schemas"]["PriceListCreate"];
      const contract = body.contract_id ? companyOf(body.contract_id) : null;
      const created = draft({
        id: `bd1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1${String(++state.seq).padStart(3, "0")}`,
        contract_id: body.contract_id ?? null,
        company_id: contract?.company_id ?? null,
        company_name: contract?.company_name ?? null,
        version: state.grids.filter((g) => g.contract_id === (body.contract_id ?? null)).length + 1,
        effective_on: body.effective_on,
        prices: body.prices,
        fees: body.fees ?? {
          distance_millimes: null,
          weight_included_g: null,
          weight_per_kg_millimes: null,
          fragile_millimes: null,
        },
        created_by: state.actor,
        created_by_name: NAMES[state.actor] ?? null,
        created_at: "2026-12-22T09:00:00Z",
      });
      state.grids.push(created);
      const reply = keep({ status: 201, body: created });
      if (state.loseNext) {
        state.loseNext = false;
        return "abort";
      }
      return reply;
    }
    const approve = /^\/v1\/price-lists\/([^/]+)\/approve$/.exec(path);
    if (method === "POST" && approve) {
      if (replay) return replay;
      const found = state.grids.find((g) => g.id === approve[1]);
      if (!found) return error(404, "NOT_FOUND");
      if (state.forceSameActor || found.created_by === state.actor)
        return error(403, "SAME_ACTOR", "preparedBySelf");
      if (found.status !== "draft") return error(409, "STATE_CONFLICT", "notDraft");
      const now = found.effective_on <= todayTunis();
      const contractApproved =
        found.contract_id === null ||
        init.contracts?.().find((c) => c.id === found.contract_id)?.status === "approved";
      if (now)
        for (const g of state.grids) if (g.contract_id === found.contract_id) g.in_force = false;
      Object.assign(found, {
        status: "approved",
        in_force: now && contractApproved,
        valid_from: now ? "2026-12-22T10:00:00Z" : `${found.effective_on}T00:00:00+01:00`,
        approved_by: state.actor,
        approved_by_name: NAMES[state.actor] ?? null,
        approved_at: "2026-12-22T10:00:00Z",
      });
      return keep({ status: 200, body: found });
    }
    if (method === "GET" && path === "/v1/surcharges") return ok({ items: state.surcharges });
    const patch = /^\/v1\/surcharges\/(night|rain|demand)$/.exec(path);
    if (method === "PATCH" && patch) {
      const found = state.surcharges.find((s) => s.code === patch[1])!;
      found.active = (call.body as { active: boolean }).active;
      return ok(found);
    }
    if (method === "GET" && path === "/v1/settings") return ok({ items: state.settings });
    if (method === "GET" && path === "/v1/setting-changes") {
      const status = query.getAll("status");
      const name = query.get("setting");
      const contract = query.get("contract_id");
      return ok(
        page(
          state.changes
            .filter(
              (c) =>
                (!status.length || status.includes(c.status)) &&
                (!name || c.setting === name) &&
                (!contract || c.contract_id === contract),
            )
            .reverse(),
          query,
        ),
      );
    }
    if (method === "POST" && path === "/v1/setting-changes") {
      if (replay) return replay;
      const made = askChange(
        call.body as components["schemas"]["SettingChangeCreate"],
        state.actor,
      );
      if (made === "abort" || !("setting" in made)) return made;
      state.changes.push(made);
      return keep({ status: 201, body: made });
    }
    const agree = /^\/v1\/setting-changes\/([^/]+)\/approve$/.exec(path);
    if (method === "POST" && agree) {
      if (replay) return replay;
      const found = state.changes.find((c) => c.id === agree[1]);
      if (!found) return error(404, "NOT_FOUND");
      if (found.requested_by === state.actor) return error(403, "SAME_ACTOR", "requestedBySelf");
      if (found.status !== "pending") return error(409, "STATE_CONFLICT", "notPending");
      if (found.outdated) return error(409, "STATE_CONFLICT", "outdated");
      approveChange(found);
      return keep({ status: 200, body: found });
    }
    return undefined;
  };
  return { state, handler, askChange, approveChange };
}
