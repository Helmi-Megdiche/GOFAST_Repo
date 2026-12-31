import type { components, paths } from "@fastgo/contract";
import {
  normalizePhone,
  parseMillimes,
  rightOf,
  toLatinDigits,
  type BackofficeRole,
  TUNISIA_BOUNDS,
} from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { listAnswer, sendStep, type ListAnswer, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";

// ADM3 (A33, DR34, CC3, T54): the ceilings, rates and thresholds, changed by request and approval.

export type Setting = components["schemas"]["Setting"];
export type SettingChange = components["schemas"]["SettingChange"];
export type SettingChangeName = components["schemas"]["SettingChangeName"];
export type SettingChangeCreate = components["schemas"]["SettingChangeCreate"];
export type SettingTexts = components["schemas"]["SettingTexts"];
export type SettingPoint = components["schemas"]["DeliveryPoint"];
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
    // AL20: the number the driver app calls.
    "driver_manager_phone",
  ],
  alerts: [
    "driver_alerts_escalate_count",
    "driver_alerts_window_hours",
    "confirm_alert_express_minutes",
    "confirm_alert_standard_minutes",
  ],
  // ZA3 (R501, R503, D2, D8): what an order is told about its delivery.
  delivery: [
    "delivery_attempts_max",
    "recipient_answer_hours",
    "depot_keeping_hours",
    "code_value_threshold_millimes",
  ],
  // ZA4 (R205, R208): how long a price holds, then the weight gap tolerated.
  price: [
    "quote_validity_minutes",
    "weight_tolerance_flat_g",
    "weight_tolerance_flat_up_to_g",
    "weight_tolerance_percent",
  ],
  // ZA4 (R801, R802, R804), then R803 (GH-239): the claims a customer may open in a rolling hour.
  claims: [
    "claim_report_delay_hours",
    "claim_flat_cap_millimes",
    "claim_reopen_days",
    "claim_answer_hours",
    "claims_per_hour",
  ],
  promise: ["promise_express_hours", "promise_standard_days"],
  // FE-02 (QA1): the last time to order each offer.
  cutoffs: ["cutoff_express_time", "cutoff_standard_time", "cutoff_scheduled_time"],
  // FE-03 (QA1): the limits of each parcel type, then the objects GOFAST does not carry.
  parcels: [
    "parcel_document_max_weight_g",
    "parcel_small_max_weight_g",
    "parcel_medium_max_weight_g",
    "parcel_large_max_weight_g",
    "parcel_document_max_side_cm",
    "parcel_small_max_side_cm",
    "parcel_medium_max_side_cm",
    "parcel_large_max_side_cm",
    "forbidden_objects",
  ],
  // FE-12 (YC3): the address and map point of the head office, shown on the contact page.
  office: ["head_office"],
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

/** A value an order keeps: its dialogs say that the orders already placed keep theirs. */
export const isDeliverySetting = (name: string): boolean =>
  (GROUPS.delivery as readonly string[]).includes(name);

/** ZA4: a value a quote, an order or a claim keeps. */
export const isKeptSetting = (name: string): boolean =>
  name !== "claims_per_hour" && [...GROUPS.price, ...GROUPS.claims].some((kept) => kept === name);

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
  "centimeters",
] as const;
export type ShownValue =
  | { kind: "off" }
  /** A period nobody has decided (documents): not "off", nothing is erased yet. */
  | { kind: "toSet" }
  | { kind: "noLimit" }
  | { kind: "money"; millimes: number }
  | { kind: "time"; hhmm: string }
  /** E.164, from the digits the API keeps. */
  | { kind: "phone"; phone: string }
  | { kind: "kilograms"; grams: number }
  | { kind: (typeof NUMBER_UNITS)[number] | "number"; n: number };

/** Minutes after midnight (0 to 1439) as HH:MM. */
export const formatTime = (minutes: number): string =>
  [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, "0")).join(":");

/** "7:30" or "07:30", Latin or Arabic-Indic digits, to minutes after midnight. */
export function parseTime(input: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(toLatinDigits(input).trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

/** "2" or "2,5" kg to whole grams, without a float. One decimal, as in every order form (the API refuses a finer limit). */
export function parseKgToGrams(input: string): number | null {
  const match = /^(\d{1,9})(?:\.(\d))?$/.exec(toLatinDigits(input).trim().replace(",", "."));
  return match ? Number(match[1]) * 1000 + Number(match[2] ?? "0") * 100 : null;
}

/** How a value reads: whole minutes of seconds as minutes, an unknown unit as the bare number. */
export function displayValue(value: number | null, unit: string, exact = false): ShownValue {
  if (value === null) {
    if (["months", "time", "texts", "place", "phone"].includes(unit)) return { kind: "toSet" };
    return { kind: unit === "grams" || unit === "centimeters" ? "noLimit" : "off" };
  }
  if (unit === "time") return { kind: "time", hhmm: formatTime(value) };
  if (unit === "phone") return { kind: "phone", phone: `+${value}` };
  if (unit === "grams") return { kind: "kilograms", grams: value };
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
  | {
      ok: false;
      error: "required" | "invalid" | "invalidTime" | "invalidPhone" | "bounds" | "unchanged";
    };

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
    } else if (rules.unit === "time") {
      value = parseTime(text);
      if (value === null) return { ok: false, error: "invalidTime" };
    } else if (rules.unit === "phone") {
      const phone = normalizePhone(text);
      if (phone === null) return { ok: false, error: "invalidPhone" };
      value = Number(phone.slice(1));
    } else if (rules.unit === "grams") {
      value = parseKgToGrams(text);
      if (value === null) return { ok: false, error: "invalid" };
    } else {
      const digits = toLatinDigits(text).trim();
      if (!/^\d{1,15}$/.test(digits)) return { ok: false, error: "invalid" };
      value = Number(digits);
    }
    if (value < rules.minimum || value > rules.maximum) return { ok: false, error: "bounds" };
  }
  return value === rules.current ? { ok: false, error: "unchanged" } : { ok: true, value };
}

// ---- Texts (FE-03: the forbidden objects) ------------------------------------------------------------------------------------------

export const TEXT_LANGS = ["fr", "ar", "en"] as const;
export type TextLang = (typeof TEXT_LANGS)[number];
/** The longest text of one language, counted in characters (code points), as the contract does. */
export const TEXT_MAX = 1000;

export type TextsParse =
  | { ok: true; texts: SettingTexts | null }
  | { ok: false; error: "textsRequired" | "textsTooLong"; lang: TextLang }
  | { ok: false; error: "unchanged" };

export function parseSettingTexts(
  draft: SettingTexts,
  off: boolean,
  rules: { nullable: boolean; current: SettingTexts | null },
): TextsParse {
  if (off && rules.nullable)
    return rules.current === null ? { ok: false, error: "unchanged" } : { ok: true, texts: null };
  const texts = { fr: draft.fr.trim(), ar: draft.ar.trim(), en: draft.en.trim() };
  const missing = TEXT_LANGS.find((lang) => texts[lang] === "");
  if (missing) return { ok: false, error: "textsRequired", lang: missing };
  const long = TEXT_LANGS.find((lang) => [...texts[lang]].length > TEXT_MAX);
  if (long) return { ok: false, error: "textsTooLong", lang: long };
  return TEXT_LANGS.every((lang) => texts[lang] === rules.current?.[lang])
    ? { ok: false, error: "unchanged" }
    : { ok: true, texts };
}

// ---- The head office (FE-12: an address in three languages and a point) -----------------------------------------------------------

/** The longest address of one language (`gestion.head_office_ok`). */
export const ADDRESS_MAX = 300;

/** What the person types: the address in three languages, the point as two fields. */
export type PlaceDraft = SettingTexts & { lat: string; lng: string };
export type PlaceField = keyof PlaceDraft;

const PAIR = /^\s*(-?\d{1,3}\.\d+)(?:\s*[,;]\s*|\s+)(-?\d{1,3}\.\d+)\s*$/;

/** "36.80650, 10.18150", as a map copies it. Null for one number, also a French one ("36,80650"). */
export function splitPoint(input: string): { lat: string; lng: string } | null {
  const match = PAIR.exec(toLatinDigits(input).replaceAll("\u066b", "."));
  return match ? { lat: match[1]!, lng: match[2]! } : null;
}

/** One coordinate in degrees, or null. A comma is a decimal mark. */
export function parseCoordinate(input: string, max: 90 | 180): number | null {
  const text = toLatinDigits(input).trim().replaceAll("\u066b", ".").replace(",", ".");
  if (!/^-?\d{1,3}(\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Math.abs(value) <= max ? value : null;
}

export type PlaceParse =
  | { ok: true; texts: SettingTexts; point: SettingPoint }
  | { ok: true; texts: null; point: null }
  | {
      ok: false;
      error:
        "addressRequired" | "addressTooLong" | "pointRequired" | "pointInvalid" | "pointOutside";
      field: PlaceField;
    }
  | { ok: false; error: "unchanged" };

export function parseSettingPlace(
  draft: PlaceDraft,
  off: boolean,
  current: { texts: SettingTexts | null; point: SettingPoint | null },
): PlaceParse {
  if (off)
    return current.texts === null
      ? { ok: false, error: "unchanged" }
      : { ok: true, texts: null, point: null };
  // An address is one line.
  const line = (text: string) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  const texts = { fr: line(draft.fr), ar: line(draft.ar), en: line(draft.en) };
  const missing = TEXT_LANGS.find((lang) => texts[lang] === "");
  if (missing) return { ok: false, error: "addressRequired", field: missing };
  const long = TEXT_LANGS.find((lang) => [...texts[lang]].length > ADDRESS_MAX);
  if (long) return { ok: false, error: "addressTooLong", field: long };
  const pair = draft.lng.trim() === "" ? splitPoint(draft.lat) : null;
  const typed = pair ?? draft;
  if (typed.lat.trim() === "") return { ok: false, error: "pointRequired", field: "lat" };
  if (typed.lng.trim() === "") return { ok: false, error: "pointRequired", field: "lng" };
  const lat = parseCoordinate(typed.lat, 90);
  if (lat === null) return { ok: false, error: "pointInvalid", field: "lat" };
  const lng = parseCoordinate(typed.lng, 180);
  if (lng === null) return { ok: false, error: "pointInvalid", field: "lng" };
  // A swapped pair is a real place, in another country: the map of the site only knows Tunisia.
  if (lat < TUNISIA_BOUNDS.minLat || lat > TUNISIA_BOUNDS.maxLat)
    return { ok: false, error: "pointOutside", field: "lat" };
  if (lng < TUNISIA_BOUNDS.minLng || lng > TUNISIA_BOUNDS.maxLng)
    return { ok: false, error: "pointOutside", field: "lng" };
  const same =
    TEXT_LANGS.every((lang) => texts[lang] === current.texts?.[lang]) &&
    lat === current.point?.lat &&
    lng === current.point?.lng;
  return same ? { ok: false, error: "unchanged" } : { ok: true, texts, point: { lat, lng } };
}

// ---- Requests -------------------------------------------------------------------------------------------------------------------

export const CHANGE_VIEWS = ["pending", "approved", "closed", "all"] as const;
export type ChangeView = (typeof CHANGE_VIEWS)[number];
export const parseChangeView = (v: string | null): ChangeView =>
  CHANGE_VIEWS.find((view) => view === v) ?? "pending";
export const changesQuery = (view: ChangeView): SettingChangeQuery =>
  view === "all" ? {} : { status: view === "closed" ? ["refused", "withdrawn"] : [view] };

export const changeState = (
  change: Pick<SettingChange, "status" | "outdated">,
): "pending" | "outdated" | "approved" | "refused" | "withdrawn" =>
  change.status !== "pending" ? change.status : change.outdated ? "outdated" : "pending";

/** Whether `me` approves this request, or why not (CC3: never the person who asked). */
export function approveState(
  change: Pick<SettingChange, "status" | "outdated" | "requested_by">,
  me: string,
): "approvable" | "own" | "outdated" | "none" {
  const state = changeState(change);
  if (state !== "pending") return state === "outdated" ? "outdated" : "none";
  return change.requested_by === me ? "own" : "approvable";
}

/** ZA4: whether `me` can take this request back: their own, outdated too. */
export const withdrawState = (
  change: Pick<SettingChange, "status" | "requested_by">,
  me: string,
): boolean => change.status === "pending" && change.requested_by === me;

/** The request that still waits for a setting, or for the credit ceiling of one contract. */
export const pendingFor = (
  changes: readonly SettingChange[],
  setting: string,
  contractId: string | null = null,
): SettingChange | undefined =>
  changes.find(
    (c) => changeState(c) === "pending" && c.setting === setting && c.contract_id === contractId,
  );

/** R207: the other value in force of a surcharge: the ceiling of an amount, or the amount of a ceiling. */
export type CeilingPair = { side: "amount" | "ceiling"; other: number | null };

/** Whether `value` would put the amount above its ceiling. No check while one of the two is unset. */
export const aboveCeiling = (pair: CeilingPair, value: number | null): boolean =>
  value !== null &&
  pair.other !== null &&
  (pair.side === "amount" ? value > pair.other : pair.other > value);

// ---- Refusals -------------------------------------------------------------------------------------------------------------------

const REASONS = [
  "notPending",
  "outdated",
  "notApproved",
  "unchanged",
  "required",
  "invalid",
  "amountAboveCeiling",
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

const closeStep =
  (path: "/v1/setting-changes/{id}/refuse" | "/v1/setting-changes/{id}/withdraw") =>
  (
    client: ApiClient,
    id: string,
    key: string,
  ): Promise<StepAnswerOf<SettingChange, SettingRefusal>> =>
    sendStep(
      () => client.POST(path, { params: { path: { id }, header: { "Idempotency-Key": key } } }),
      settingRefusalOf,
    );
export const refuseSettingChange = closeStep("/v1/setting-changes/{id}/refuse");
export const withdrawSettingChange = closeStep("/v1/setting-changes/{id}/withdraw");
