import type { components, paths } from "@fastgo/contract";
import { rightOf, type BackofficeRole, csvFile } from "@fastgo/domain";
import { failureOf, listAnswer, readOne, type Failure, type ListAnswer } from "./answers";
import type { OneAnswer } from "./answers";
import type { ApiClient } from "./api";
import { dayNumber } from "./dates";
import { TEXT_LANGS, formatTime, type TextLang } from "./settings";
import type { WeeklyShift } from "./planning";
import { tunisStamp } from "./orders-csv";
import { FILE_PREFIX } from "./file-name";

// ADM7 (A32, DR35, R805, T49): the audit log, its filters, what an entry changed, and the CSV.

export type AuditEvent = components["schemas"]["AuditEvent"];
export type AuditFilterChoices = components["schemas"]["AuditFilters"];
export type AuditIntegrity = components["schemas"]["AuditIntegrity"];
export type AuditQuery = NonNullable<paths["/v1/audit-events"]["get"]["parameters"]["query"]>;

export const canReadAudit = (role: BackofficeRole): boolean => rightOf(role, "DR35") !== "–";

// ---- Codes (every one written by apps/api; next-intl keys cannot hold a dot) -----------------------------------------------------

const ACTIONS = [
  "account.app.created",
  "account.claimLight",
  "signin.app",
  "contact.fileRefused",
  "weightPriceAsked",
  "weightPriceAccepted",
  "weightPriceRefused",
  "weightPriceLowered",
  "account.closed",
  "account.createLight",
  "account.email.released",
  "account.email.verified",
  "account.google.claimed",
  "account.google.created",
  "account.google.joined",
  "cashCeilingApproved",
  "cashCollected",
  "cashClosedUnconfirmed",
  "cashConfirmed",
  "cashCounted",
  "cashDeclared",
  "cashDeclaredForDriver",
  "cashEntered",
  "cashEscalated",
  "cashNotRemittedRaised",
  "cashResolved",
  "weeklyControlChecked",
  "accountingMonthClosed",
  "accountingMonthReopened",
  "claim.opened",
  "autoDispatchOffered",
  "autoDispatchPaused",
  "autoDispatchResumed",
  "bankLineMatched",
  "bankLineReopened",
  "bankLineSetAside",
  "bankStatementImported",
  "bankStatementRemoved",
  "campaignApproved",
  "campaignPrepared",
  "campaignStopped",
  "merchantQuoteApproved",
  "merchantQuoteClosed",
  "merchantQuoteContracted",
  "merchantQuotePrepared",
  "claim.reopened",
  "claim.updated",
  "codPayoutPrepared",
  "codPayoutTransferred",
  "contact.created",
  "customer.created",
  "customer.member_account_closed",
  "customer.phoneCode",
  "customer.phoneVerified",
  "customer.reopened",
  "customer.suspended",
  "customer.updated",
  "customerLookup",
  "deliveryValidated",
  "document.added",
  "document.erased",
  "document.read",
  "document.removed",
  "driver.access.closed",
  "driver.access.reopened",
  "driver.account.created",
  "driverApplication.received",
  "driverApplication.accepted",
  "driverApplication.refused",
  "driverApplication.documentRead",
  "driverApplication.erased",
  "driver.device.enrolled",
  "driver.device.removed",
  "driver.hours.updated",
  "driver.name.changed",
  "driver.phone.registrationClosed",
  "driver.phone.registrationOpened",
  "driver.pin.changed",
  "lossDeclared",
  "lossValidated",
  "order.edit",
  "order.phone_created",
  "parcel.recovered",
  "parcelWeighed",
  "password.reset",
  "paymentCanceled",
  "paymentEntered",
  "paymentProofAttached",
  "priceListApproved",
  "priceListPrepared",
  "promoCodeApproved",
  "promoCodePrepared",
  "promoCodeStopped",
  "proof.fileErased",
  "recurringRoundCreated",
  "recurringRoundStopped",
  "recurringRoundUpdated",
  "refundEntered",
  "roleChange.approved",
  "roleChange.refused",
  "roundAssigned",
  "roundCanceled",
  "roundCreated",
  "roundUpdated",
  "settingChangeApproved",
  "settingChangeRefused",
  "settingChangeRequested",
  "settingChangeWithdrawn",
  "signin.google",
  "signin.limited",
  "staff.signin",
  "staff.signin.locked",
  "staff.signin.refused",
  "staff.totp.emergency_reset",
  "staff.totp.enrolled",
  "staffFile.read",
  "staffFile.created",
  "staffFile.changed",
  "staffFiles.read",
  "staffHours.read",
  "staffLeave.added",
  "staffLeave.decided",
  "staffLeaves.read",
  "staffShift.added",
  "staffShift.ended",
  "staffShift.removed",
  "staffShifts.read",
  "staffUser.created",
  "staffUser.invitationAccepted",
  "staffUser.invitationSent",
  "staffUser.updated",
  "surchargeSwitched",
  "pickupFeeDecided",
  "team.api_key_created",
  "team.api_key_revoked",
  "team.member_invited",
  "team.member_joined",
  "team.member_removed",
  "team.role_set",
  "team.webhook_created",
  "team.webhook_deleted",
  "ticketTemplate.create",
  "ticketTemplate.update",
  "vehicle.changed",
  "vehicle.created",
  "vehicleMileage.added",
  "vehicleMileage.removed",
  "vehicleMaintenance.created",
  "vehicleMaintenance.changed",
  "vehicleMaintenance.removed",
  "equipment.created",
  "equipment.changed",
  "fleetExpense.created",
  "fleetExpense.changed",
  "fleetExpense.removed",
  "supplierPurchase.created",
  "supplierPurchase.changed",
  "supplierPurchase.removed",
  "zone.create",
  "zone.update",
] as const;
const ENTITIES = [
  "account",
  "accountingMonth",
  "api_key",
  "autoDispatchPause",
  "bankLine",
  "bankStatement",
  "campaign",
  "cash_session",
  "weekly_control",
  "codPayout",
  "company",
  "customer",
  "document",
  "driverApplication",
  "driver_device",
  "loss_declaration",
  "merchantQuote",
  "mission",
  "order",
  "parcel",
  "payment",
  "priceList",
  "promoCode",
  "recurringRound",
  "refund",
  "round",
  "setting",
  "staffFile",
  "surcharge",
  "teamInvitation",
  "ticket",
  "ticketTemplate",
  "vehicle",
  "vehicleMileage",
  "vehicleMaintenance",
  "equipment",
  "fleetExpense",
  "supplierPurchase",
  "webhook",
  "zone",
] as const;
const keysOf = (codes: readonly string[]): Record<string, string> =>
  Object.fromEntries(codes.map((c) => [c, c.replaceAll(".", "_")]));
export const ACTION_KEYS = keysOf(ACTIONS);
export const ENTITY_KEYS = keysOf(ENTITIES);
export const keyOfCode = (keys: Record<string, string>, code: string): string | null =>
  Object.hasOwn(keys, code) ? keys[code]! : null;

// ---- Period and address ---------------------------------------------------------------------------------------------------------

/** The API refuses more than this (both days included). */
export const AUDIT_MAX_DAYS = 366;
export type AuditFilterState = { from: string; to: string; actor: string; action: string };

export function defaultPeriod(today: string): { from: string; to: string } {
  const first = new Date((dayNumber(today)! - 6) * 86_400_000);
  return { from: first.toISOString().slice(0, 10), to: today };
}

export function parseAuditFilters(params: URLSearchParams, today: string): AuditFilterState {
  const days = defaultPeriod(today);
  return {
    from: params.get("du") ?? days.from,
    to: params.get("au") ?? days.to,
    actor: params.get("utilisateur") ?? "",
    action: params.get("type") ?? "",
  };
}

export function auditSearch(f: AuditFilterState, today: string): string {
  const days = defaultPeriod(today);
  const search = new URLSearchParams();
  if (f.from !== days.from) search.set("du", f.from);
  if (f.to !== days.to) search.set("au", f.to);
  if (f.actor) search.set("utilisateur", f.actor);
  if (f.action) search.set("type", f.action);
  return search.toString();
}

export type PeriodProblem = { field: "from" | "to"; problem: "badDate" | "order" | "tooLong" };
export function periodProblem(from: string, to: string): PeriodProblem | null {
  const first = dayNumber(from);
  const last = dayNumber(to);
  if (first === null) return { field: "from", problem: "badDate" };
  if (last === null) return { field: "to", problem: "badDate" };
  if (last < first) return { field: "to", problem: "order" };
  return last - first + 1 > AUDIT_MAX_DAYS ? { field: "to", problem: "tooLong" } : null;
}

export function auditQuery(f: AuditFilterState): AuditQuery {
  const query: AuditQuery = { from: f.from, to: f.to };
  if (f.actor) query.actor_id = f.actor;
  if (f.action) query.action = f.action;
  return query;
}

// ---- What an entry is about, and what it changed --------------------------------------------------------------------------------

const REFERENCES = [
  "tracking_number",
  "invoice_number",
  "credit_note_number",
  "number",
  "reference",
  "name",
  "setting",
];
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(v);

/** The best reference of the details, else the first 8 characters of the id. */
export function elementRef(
  event: Pick<AuditEvent, "details" | "entity_id"> & { entity?: string },
): string | null {
  const details = event.details as Record<string, unknown>;
  // A promo code is known by its code (CMD-10); in other entries `code` is something else.
  const references = event.entity === "promoCode" ? ["code"] : REFERENCES;
  for (const source of [details, details.after, details.before]) {
    if (!isObject(source)) continue;
    for (const key of references) {
      const value = source[key];
      if (typeof value === "string" && value !== "") return value;
    }
  }
  const id = event.entity_id;
  return id && isUuid(id) ? id.slice(0, 8) : id;
}

export type Value =
  | { kind: "none" }
  | { kind: "money"; millimes: number }
  | { kind: "role"; role: string }
  | { kind: "status"; status: string }
  | { kind: "bool"; value: boolean }
  | { kind: "time"; at: string }
  /** AL20: the number drivers call, E.164. */
  | { kind: "phone"; phone: string }
  /** A calendar date (YYYY-MM-DD). */
  | { kind: "date"; on: string }
  /** A code with a word in the catalog: `backoffice.audit.words.<key>`. */
  | { kind: "word"; key: string }
  | { kind: "text"; text: string; lang?: TextLang }
  /** FE-02: a time of day, HH:MM. FE-03: a parcel weight in grams, a longest side in centimetres. */
  | { kind: "clock"; hhmm: string }
  | { kind: "weight"; grams: number }
  | { kind: "length"; cm: number }
  | { kind: "json"; text: string }
  | { kind: "points"; count: number }
  /** The weekly hours of a driver (LIV-11), one entry per worked day. The log holds zone ids, so the zones are only counted. */
  | { kind: "shifts"; shifts: { weekday: number; start: string; end: string; zones: number }[] }
  /** The names of the fields a change touched (details of a person, without their values). */
  | { kind: "fields"; names: string[] };

const ROLES = [
  "management",
  "operations",
  "agent",
  "logistics",
  "customer_service",
  "accountant",
  "cashier",
  "admin",
  "hr",
];
/** The coded values of a claim (0088), of a promo code (CMD-10), of a vehicle (GES-03) and of the fleet (GES-07), as `<field>_<value>`. */
const WORDS = [
  "category_fuel",
  "category_maintenance",
  "category_insurance",
  "category_inspection",
  "category_equipment",
  "condition_good",
  "condition_toRepair",
  "condition_lost",
  "condition_retired",
  "payment_method_cash",
  "payment_method_transfer",
  "payment_method_check",
  "state_open",
  "state_resolved",
  "priority_critical",
  "priority_high",
  "priority_normal",
  "category_damage",
  "category_loss",
  "category_delay",
  "category_billing",
  "category_other",
  "category_contact",
  "kind_percent",
  "kind_amount",
  "kind_scooter",
  "kind_moto",
  "kind_voiture",
  "kind_utilitaire_leger",
  "status_draft",
  "status_approved",
  "status_stopped",
];
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d/;
const DAY = /^\d{4}-\d\d-\d\d$/;
/** The fields that are a calendar date: a promo code's days (CMD-10), a vehicle's papers (GES-03), the fleet's (GES-07), a claim's finding (R801) and the period of an HR read (GES-06). */
const DAY_FIELDS = [
  "starts_on",
  "ends_on",
  "spent_on",
  "bought_on",
  "read_on",
  "due_on",
  "done_on",
  "found_on",
  "insurance_until",
  "inspection_until",
  "from",
  "to",
];
const STATUSES = ["awaiting_approval", "invited", "active", "disabled"];

const isShift = (v: unknown): v is WeeklyShift =>
  isObject(v) &&
  typeof v.weekday === "number" &&
  typeof v.start_time === "string" &&
  typeof v.end_time === "string" &&
  Array.isArray(v.zone_ids);
const isShiftList = (v: unknown): v is WeeklyShift[] =>
  Array.isArray(v) && v.length > 0 && v.every(isShift);

/** A drawn shape (a zone outline): its points say nothing to read, their number does. */
const isOutline = (v: unknown): v is unknown[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((p) => isObject(p) && typeof p.lat === "number" && typeof p.lng === "number");

/** `names`: the entry's own, by account id. */
export function valueOf(
  key: string | null,
  value: unknown,
  names: Record<string, string> = {},
): Value {
  if (value === null || value === undefined || value === "") return { kind: "none" };
  if (
    (key === "fields" || key === "typed") &&
    Array.isArray(value) &&
    value.every((v) => typeof v === "string")
  )
    return { kind: "fields", names: value };
  if (isShiftList(value))
    return {
      kind: "shifts",
      shifts: value.map((s) => ({
        weekday: s.weekday,
        start: s.start_time,
        end: s.end_time,
        zones: s.zone_ids.length,
      })),
    };
  if (isOutline(value)) return { kind: "points", count: value.length };
  if (typeof value === "object") return { kind: "json", text: JSON.stringify(value) };
  if (typeof value === "boolean") return { kind: "bool", value };
  if (typeof value === "number" && key?.endsWith("_millimes") && Number.isSafeInteger(value))
    return { kind: "money", millimes: value };
  if (typeof value === "number" && key) {
    if (key === "driver_manager_phone") return { kind: "phone", phone: `+${value}` };
    if (/^cutoff_[a-z]+_time$/.test(key)) return { kind: "clock", hhmm: formatTime(value) };
    if (/^parcel_[a-z]+_max_weight_g$/.test(key)) return { kind: "weight", grams: value };
    if (/^parcel_[a-z]+_max_side_cm$/.test(key)) return { kind: "length", cm: value };
  }
  const text = String(value);
  if ((key === "driver_id" || key === "assignee_id") && Object.hasOwn(names, text))
    return { kind: "text", text: names[text]! };
  if ((key === "role" || key === "pending_role") && ROLES.includes(text))
    return { kind: "role", role: text };
  if (key === "status" && STATUSES.includes(text)) return { kind: "status", status: text };
  if (key?.endsWith("_at") && INSTANT.test(text) && !Number.isNaN(Date.parse(text)))
    return { kind: "time", at: text };
  if (key && DAY_FIELDS.includes(key) && DAY.test(text) && !Number.isNaN(Date.parse(text)))
    return { kind: "date", on: text };
  if (key && WORDS.includes(`${key}_${text}`)) return { kind: "word", key: `${key}_${text}` };
  return { kind: "text", text };
}

export type Entry = { key: string | null; value: Value };
export type Change = { before: Entry[]; after: Entry[] };

/** The older actions (order.edit) record `previous_x` beside `x`: the same pair under other names. */
function olderPair(d: Record<string, unknown>): Record<string, unknown> | null {
  const keys = Object.keys(d)
    .filter((k) => k.startsWith("previous_"))
    .map((k) => k.slice("previous_".length))
    .filter((k) => k in d);
  if (keys.length === 0) return null;
  const pick = (prefix: string) => Object.fromEntries(keys.map((k) => [k, d[prefix + k]]));
  return { before: pick("previous_"), after: pick("") };
}

/** From `details.before` and `details.after`; objects keep only the keys that differ, and nothing that differs is no change. */
export function changeOf(
  details: AuditEvent["details"],
  names?: AuditEvent["names"],
): Change | null {
  const d = details as Record<string, unknown>;
  const pair = "before" in d || "after" in d ? d : olderPair(d);
  if (!pair) return null;
  const { before, after } = pair;
  // A setting change records the two values alone: the setting's name says what they are.
  const scalarKey = typeof d.setting === "string" ? d.setting : null;
  const keys =
    isObject(before) || isObject(after)
      ? [...new Set([before, after].flatMap((o) => (isObject(o) ? Object.keys(o) : [])))].filter(
          (k) =>
            JSON.stringify(isObject(before) ? before[k] : undefined) !==
            JSON.stringify(isObject(after) ? after[k] : undefined),
        )
      : null;
  if (keys?.length === 0) return null;
  // Weekly hours: an empty week beside a written one is "none", not an empty list.
  const week = isShiftList(before) || isShiftList(after);
  const side = (v: unknown): Entry[] => {
    if (week && Array.isArray(v) && v.length === 0) return [{ key: null, value: { kind: "none" } }];
    // FE-03: a text in three languages, one line each.
    if (scalarKey === "forbidden_objects" && keys && isObject(v))
      return TEXT_LANGS.filter((lang) => keys.includes(lang)).map((lang) => ({
        key: `texts.${lang}`,
        value: { kind: "text", text: String(v[lang] ?? ""), lang },
      }));
    // FE-12: the address one language a line, then the point.
    if (scalarKey === "head_office" && keys && isObject(v))
      return [...TEXT_LANGS, "lat", "lng"]
        .filter((k) => keys.includes(k))
        .map((k) => ({
          key: `place.${k}`,
          value:
            k === "lat" || k === "lng"
              ? { kind: "text", text: String(v[k] ?? "") }
              : { kind: "text", text: String(v[k] ?? ""), lang: k as (typeof TEXT_LANGS)[number] },
        }));
    if (keys && isObject(v)) return keys.map((k) => ({ key: k, value: valueOf(k, v[k], names) }));
    return [{ key: null, value: valueOf(scalarKey, v) }];
  };
  return { before: side(before), after: side(after) };
}

// ---- Reads ------------------------------------------------------------------------------------------------------------------------

export async function fetchAudit(
  client: ApiClient,
  query: AuditQuery,
  cursor?: string,
): Promise<ListAnswer<AuditEvent>> {
  try {
    const { data, response } = await client.GET("/v1/audit-events", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchAuditChoices = (
  client: ApiClient,
  from: string,
  to: string,
): Promise<OneAnswer<AuditFilterChoices>> =>
  readOne(() => client.GET("/v1/audit-events/filters", { params: { query: { from, to } } }));

/** The whole log is recomputed: give this one a client with a long timeout. */
export async function fetchIntegrity(client: ApiClient): Promise<OneAnswer<AuditIntegrity>> {
  try {
    const { data, response } = await client.GET("/v1/audit-events/integrity");
    if (response.ok && data) return { status: "ok", item: data };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

// ---- Export -----------------------------------------------------------------------------------------------------------------------

export const EXPORT_PAGE_SIZE = 100;
/** Technical cap: 50 pages of 100, then the screen says the file is cut. */
export const EXPORT_MAX_PAGES = 50;
export const EXPORT_MAX_ROWS = EXPORT_PAGE_SIZE * EXPORT_MAX_PAGES;

export type ExportAnswer =
  { status: "ok"; items: AuditEvent[]; truncated: boolean } | { status: "rejected" } | Failure;

export async function collectAudit(client: ApiClient, query: AuditQuery): Promise<ExportAnswer> {
  const items: AuditEvent[] = [];
  let cursor: string | undefined;
  for (let page = 1; page <= EXPORT_MAX_PAGES; page++) {
    const answer = await fetchAudit(client, { ...query, limit: EXPORT_PAGE_SIZE }, cursor);
    if (answer.status !== "ok") return { status: answer.status };
    items.push(...answer.items);
    if (answer.nextCursor === null) return { status: "ok", items, truncated: false };
    cursor = answer.nextCursor;
  }
  return { status: "ok", items, truncated: true };
}

export type AuditCsvLabels = {
  /** The 12 column names, in the order of the file. */
  headers: string[];
  user: (event: AuditEvent) => string;
  role: (role: string) => string;
  action: (code: string) => string;
  entity: (code: string) => string;
  change: (event: AuditEvent) => [before: string, after: string];
  intact: (intact: boolean) => string;
};

export function auditCsv(events: readonly AuditEvent[], labels: AuditCsvLabels): string {
  const rows = [labels.headers];
  for (const e of events)
    rows.push([
      tunisStamp(e.at),
      labels.user(e),
      e.actor_role ? labels.role(e.actor_role) : "",
      labels.action(e.action),
      e.action,
      labels.entity(e.entity),
      e.entity_id ?? "",
      ...labels.change(e),
      JSON.stringify(e.details),
      labels.intact(e.intact),
      e.request_id ?? "",
    ]);
  return csvFile(rows);
}

export const auditFileName = (from: string, to: string): string =>
  `${FILE_PREFIX}-journal-${from}-${to}.csv`;
