import type { components, paths } from "@fastgo/contract";
import { parseMillimes, rightOf, toLatinDigits, type BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { listAnswer, sendStep, type ListAnswer, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";

// ADM3 (A33, DR34, CC3, T54): the ceilings, rates and thresholds, changed by request and approval.

export type Setting = components["schemas"]["Setting"];
export type SettingChange = components["schemas"]["SettingChange"];
export type SettingChangeName = components["schemas"]["SettingChangeName"];
export type SettingChangeCreate = components["schemas"]["SettingChangeCreate"];
export type SettingChangeQuery = NonNullable<
  paths["/v1/setting-changes"]["get"]["parameters"]["query"]
>;

export const canReadSettings = (role: BackofficeRole): boolean => rightOf(role, "DR34") !== "–";
export const canAskChange = (role: BackofficeRole): boolean => rightOf(role, "DR34") === "A";
export const canApproveChange = (role: BackofficeRole): boolean => rightOf(role, "DR34") === "D";

// ---- The cards of the values tab ------------------------------------------------------------------------------------------------

// Plain strings: a setting that another lane adds is placed before the contract types know it.
const GROUPS = {
  cash: [
    "cash_ceiling_b2b_millimes",
    "cash_ceiling_b2c_millimes",
    "cash_warn_percent",
    "cash_handover_cutoff_hour",
    "cash_answer_hours",
  ],
  risk: [
    "auto_confirm_max_millimes",
    "auto_confirm_refusals_count",
    "auto_confirm_refusals_days",
    "proof_distance_alert_m",
  ],
  // R212, R504, R505 (BO-13): 0 is free.
  fees: ["cancel_fee_millimes", "retry_fee_millimes", "return_fee_millimes", "travel_fee_millimes"],
  // BO-15, R302, R303: what drives the offers.
  dispatch: [
    "auto_dispatch_lead_minutes",
    "mission_offer_seconds",
    "mission_refusals_alert",
    "driver_presence_seconds",
  ],
  alerts: [
    "driver_alerts_escalate_count",
    "driver_alerts_window_hours",
    "confirm_alert_express_minutes",
    "confirm_alert_standard_minutes",
  ],
  promise: ["promise_express_hours", "promise_standard_days"],
  // GES-02 (DR31): how long an upload of each kind is kept; null is not decided.
  documents: [
    "document_order_months",
    "document_customer_months",
    "document_contract_months",
    "document_driver_months",
    "document_vehicle_months",
    "document_staff_months",
  ],
} as const satisfies Record<string, readonly string[]>;
export type SettingGroup = keyof typeof GROUPS | "other";

export function groupSettings(items: Setting[]): { group: SettingGroup; items: Setting[] }[] {
  const byName = new Map<string, Setting>(items.map((item) => [item.setting, item]));
  const groups: { group: SettingGroup; items: Setting[] }[] = (
    Object.keys(GROUPS) as (keyof typeof GROUPS)[]
  ).map((group) => ({
    group,
    items: GROUPS[group].flatMap((name) => byName.get(name) ?? []),
  }));
  const known = new Set<string>(Object.values(GROUPS).flat());
  groups.push({ group: "other", items: items.filter((item) => !known.has(item.setting)) });
  return groups.filter((g) => g.items.length > 0);
}

// ---- Values ---------------------------------------------------------------------------------------------------------------------

const NUMBER_UNITS = [
  "percent",
  "hour",
  "seconds",
  "count",
  "meters",
  "hours",
  "days",
  "minutes",
  "months",
] as const;
export type ShownValue =
  | { kind: "off" }
  /** A period nobody has decided (documents): not "off", nothing is erased yet. */
  | { kind: "toSet" }
  | { kind: "money"; millimes: number }
  | { kind: (typeof NUMBER_UNITS)[number] | "number"; n: number };

/** How a value reads: whole minutes of seconds as minutes, an unknown unit as the bare number. */
export function displayValue(value: number | null, unit: string, exact = false): ShownValue {
  if (value === null) return { kind: unit === "months" ? "toSet" : "off" };
  if (unit === "millimes") return { kind: "money", millimes: value };
  if (!exact && unit === "seconds" && value > 0 && value % 60 === 0)
    return { kind: "minutes", n: value / 60 };
  return { kind: NUMBER_UNITS.find((u) => u === unit) ?? "number", n: value };
}

export type ValueRules = {
  unit: string;
  nullable: boolean;
  minimum: number;
  maximum: number;
  current: number | null;
};
export type ValueParse =
  | { ok: true; value: number | null }
  | { ok: false; error: "required" | "invalid" | "bounds" | "unchanged" };

export function parseSettingValue(
  text: string,
  off: boolean,
  rules: ValueRules,
  locale: Locale,
): ValueParse {
  let value: number | null = null;
  if (!(off && rules.nullable)) {
    if (text.trim() === "") return { ok: false, error: "required" };
    if (rules.unit === "millimes") {
      const parsed = parseMillimes(text, locale);
      if (!parsed.ok || parsed.millimes === null) return { ok: false, error: "invalid" };
      value = parsed.millimes;
    } else {
      const digits = toLatinDigits(text).trim();
      if (!/^\d{1,15}$/.test(digits)) return { ok: false, error: "invalid" };
      value = Number(digits);
    }
    if (value < rules.minimum || value > rules.maximum) return { ok: false, error: "bounds" };
  }
  return value === rules.current ? { ok: false, error: "unchanged" } : { ok: true, value };
}

// ---- Requests -------------------------------------------------------------------------------------------------------------------

export const CHANGE_VIEWS = ["pending", "approved", "all"] as const;
export type ChangeView = (typeof CHANGE_VIEWS)[number];
export const parseChangeView = (v: string | null): ChangeView =>
  CHANGE_VIEWS.find((view) => view === v) ?? "pending";
export const changesQuery = (view: ChangeView): SettingChangeQuery =>
  view === "all" ? {} : { status: [view] };

export const changeState = (
  change: Pick<SettingChange, "status" | "outdated">,
): "pending" | "outdated" | "approved" =>
  change.status === "approved" ? "approved" : change.outdated ? "outdated" : "pending";

/** Whether `me` approves this request, or why not (CC3: never the person who asked). */
export function approveState(
  change: Pick<SettingChange, "status" | "outdated" | "requested_by">,
  me: string,
): "approvable" | "own" | "outdated" | "none" {
  const state = changeState(change);
  if (state !== "pending") return state === "outdated" ? "outdated" : "none";
  return change.requested_by === me ? "own" : "approvable";
}

/** The request that still waits for a setting, or for the credit ceiling of one contract. */
export const pendingFor = (
  changes: readonly SettingChange[],
  setting: string,
  contractId: string | null = null,
): SettingChange | undefined =>
  changes.find(
    (c) => changeState(c) === "pending" && c.setting === setting && c.contract_id === contractId,
  );

// ---- Refusals -------------------------------------------------------------------------------------------------------------------

const REASONS = [
  "notPending",
  "outdated",
  "notApproved",
  "unchanged",
  "required",
  "invalid",
] as const;
/** A key of `backoffice.settings.errors`. */
export type SettingRefusal =
  (typeof REASONS)[number] | "sameActor" | "forbidden" | "notFound" | "keyReused" | "busy";

export function settingRefusalOf(status: number, body: unknown): SettingRefusal | null {
  const error = (body as { error?: { code?: string; fields?: { reason?: string }[] } } | undefined)
    ?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  if (status >= 500) return null;
  if (status === 403)
    return error?.code === "SAME_ACTOR" || reasons.includes("requestedBySelf")
      ? "sameActor"
      : "forbidden";
  if (status === 404) return "notFound";
  if (status === 409 && error?.code === "KEY_REUSED") return "keyReused";
  const named = REASONS.find((r) => reasons.includes(r));
  if (named) return named;
  if (status === 409) return "busy";
  return status === 400 || status === 422 ? "invalid" : null;
}

// ---- Reads and steps ------------------------------------------------------------------------------------------------------------

export type SettingsAnswer =
  { status: "ok"; items: Setting[] } | { status: "unauthorized" | "forbidden" | "unavailable" };

export async function fetchSettings(client: ApiClient): Promise<SettingsAnswer> {
  try {
    const { data, response } = await client.GET("/v1/settings");
    if (response.ok && data) return { status: "ok", items: data.items };
    const code = response.status;
    return { status: code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export async function fetchSettingChanges(
  client: ApiClient,
  query: SettingChangeQuery,
  cursor?: string,
): Promise<ListAnswer<SettingChange>> {
  try {
    const { data, response } = await client.GET("/v1/setting-changes", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: { array: { style: "form", explode: true } },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

/** Every waiting request: a badge or a warning must not miss one on a later page. */
export async function fetchAllPending(
  client: ApiClient,
  query: SettingChangeQuery = {},
): Promise<ListAnswer<SettingChange>> {
  const items: SettingChange[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchSettingChanges(client, { ...query, status: ["pending"] }, cursor);
    if (page.status !== "ok") return page;
    items.push(...page.items);
    if (page.nextCursor === null) return { status: "ok", items, nextCursor: null };
    cursor = page.nextCursor;
  }
}

export const createSettingChange = (
  client: ApiClient,
  body: SettingChangeCreate,
  key: string,
): Promise<StepAnswerOf<SettingChange, SettingRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/setting-changes", { params: { header: { "Idempotency-Key": key } }, body }),
    settingRefusalOf,
  );

export const approveSettingChange = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<StepAnswerOf<SettingChange, SettingRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/setting-changes/{id}/approve", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    settingRefusalOf,
  );
