import type { components } from "@fastgo/contract";
import { hasAccess, type BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import type { QueueQuery } from "./dispatch-filters";

// 26c-4 BO-06 BO-07 R301 R302 R303 R304 R305: the three calls of the dispatch screen, mapped to what the screen does with them. A cut or a
// timeout is `unavailable`; a 401 asks the session to read again; a 403 is the no-access page.

export type DispatchQueue = components["schemas"]["DispatchQueue"];
export type QueueItem = components["schemas"]["DispatchQueueItem"];
export type DispatchDriver = components["schemas"]["DispatchDriver"];
export type DriverReason = components["schemas"]["DispatchDriverReason"];
export type Assignment = components["schemas"]["Assignment"];
export type AssignmentCreate = components["schemas"]["AssignmentCreate"];
export type Via = components["schemas"]["AssignmentVia"];
export type DriverCash = components["schemas"]["DispatchDriverCash"];

export type Failure = { status: "unauthorized" | "forbidden" | "unavailable" };
const failure = (code: number): Failure["status"] =>
  code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable";

/** `rejected` is a 400: the query was refused (a stale or bad cursor), so a retry must not send the same cursor. */
export type QueueAnswer = { status: "ok"; queue: DispatchQueue } | { status: "rejected" } | Failure;
/** `notAssignable` is the 409 of the drivers route: the order is no longer waiting (R301). */
export type DriversAnswer =
  | { status: "ok"; drivers: DispatchDriver[] }
  | { status: "notAssignable" }
  | { status: "notFound" }
  | Failure;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** GET /v1/dispatch/queue. */
export async function fetchQueue(client: ApiClient, query: QueueQuery): Promise<QueueAnswer> {
  try {
    const { data, response } = await client.GET("/v1/dispatch/queue", { params: { query } });
    if (response.ok && data) return { status: "ok", queue: data };
    if (response.status === 400) return { status: "rejected" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/dispatch/drivers?order_id=. An id that is not a uuid cannot exist: not found, with no call. */
export async function fetchDrivers(client: ApiClient, orderId: string): Promise<DriversAnswer> {
  if (!UUID.test(orderId)) return { status: "notFound" };
  try {
    const { data, response } = await client.GET("/v1/dispatch/drivers", {
      params: { query: { order_id: orderId } },
    });
    if (response.ok && data) return { status: "ok", drivers: data.items };
    if (response.status === 404) return { status: "notFound" };
    if (response.status === 409) return { status: "notAssignable" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** Reasons that refuse an offer through the app only: the phone assignment is allowed for them (BO-07). */
export const APP_ONLY_REASONS = ["positionLost", "callOnly"] as const satisfies DriverReason[];

/** Information, never blocking (DispatchDriverReason). */
const INFO_RECORD: Record<DriverReason, boolean> = {
  onDuty: true,
  free: true,
  busy: true,
  // GES-06, provisional: warns, refuses nothing.
  onLeave: true,
  offDuty: false,
  notAvailable: false,
  positionLost: false,
  callOnly: false,
  zoneNotCovered: false,
  noVehicle: false,
  insuranceExpired: false,
  inspectionExpired: false,
  cashCeiling: false,
  cashNotRemitted: false,
};
/** Every code of the contract, in the order of the record above. A new code in the contract fails the typecheck. */
export const DRIVER_REASONS = Object.keys(INFO_RECORD) as DriverReason[];
export const isInformation = (reason: DriverReason): boolean => INFO_RECORD[reason];
/** BO-15: the two reasons only automatic dispatch gives. A new code in the contract fails the typecheck. */
const AUTO_REASON_RECORD: Record<AutoReason, true> = { alreadyAsked: true, offerPending: true };
export const AUTO_REASONS = Object.keys(AUTO_REASON_RECORD) as AutoReason[];
/** The badge of a reason: green for the good news, orange for a leave, plain for information, red for what refused the driver. */
export function reasonTone(
  reason: DriverReason | AutoReason,
): "success" | "warning" | "neutral" | "danger" {
  if (reason === "onDuty" || reason === "free") return "success";
  if (reason === "onLeave") return "warning";
  return reason in INFO_RECORD && isInformation(reason as DriverReason) ? "neutral" : "danger";
}

/** The reasons that refuse every assignment, whatever the way. Both the app and the phone. */
export function blocksPhone(driver: DispatchDriver): boolean {
  return driver.reasons.some(
    (r) => !INFO_RECORD[r] && !(APP_ONLY_REASONS as readonly string[]).includes(r),
  );
}

/** What a driver can be given by the dispatcher: an app offer, a phone assignment, or nothing (call is still shown for phone ones). */
export type DriverActions = { offer: boolean; call: boolean; phone: boolean };
export function actionsOf(driver: DispatchDriver): DriverActions {
  const phoneOk = !blocksPhone(driver);
  const appOnly = driver.reasons.some((r) => (APP_ONLY_REASONS as readonly string[]).includes(r));
  return {
    offer: driver.eligible,
    // "Call" replaces "Offer" when only the app cannot reach the driver; a driver blocked by another rule gets none.
    call: !driver.eligible && appOnly && phoneOk,
    phone: phoneOk,
  };
}

/**
 * R304 D8: what the role can do about a driver over the cash ceiling. Only when `cashCeiling` is the one rule that refuses (the app-only
 * reasons apart): `approve` for the logistics manager, with the figures the approval is given on; `managerOnly` for the other roles that
 * assign. `call`: only the phone can reach the driver.
 */
export type Approval =
  { kind: "approve"; offer: boolean; call: boolean; cash: DriverCash } | { kind: "managerOnly" };
export function approvalOf(driver: DispatchDriver, role: BackofficeRole | null): Approval | null {
  if (role === null || !hasAccess(role, ["DR08"])) return null;
  const appOnly = APP_ONLY_REASONS as readonly string[];
  const blocking = driver.reasons.filter((r) => !INFO_RECORD[r] && !appOnly.includes(r));
  if (blocking.length !== 1 || blocking[0] !== "cashCeiling") return null;
  if (role !== "logistics") return { kind: "managerOnly" };
  if (!driver.cash) return null;
  const callOnly = driver.reasons.some((r) => appOnly.includes(r));
  return { kind: "approve", offer: !callOnly, call: callOnly, cash: driver.cash };
}

/** The cash the driver would hold with this mission. */
export const cashTotal = (cash: DriverCash): number =>
  cash.held_millimes + cash.committed_millimes + cash.to_collect_millimes;

/** The refusals the screen shows as text, from the 409 and the 422 of POST /v1/dispatch/assignments. */
export type AssignRefusal =
  | "notAssignable"
  | "alreadyAssigned"
  | "notADriver"
  | "cashApprovalOutdated"
  | Exclude<DriverReason, "onDuty" | "free" | "busy" | "onLeave">;
export const ASSIGN_REFUSALS: readonly AssignRefusal[] = [
  "notAssignable",
  "alreadyAssigned",
  "notADriver",
  "cashApprovalOutdated",
  ...DRIVER_REASONS.filter(
    (r): r is Exclude<DriverReason, "onDuty" | "free" | "busy" | "onLeave"> => !isInformation(r),
  ),
];

export type AssignAnswer =
  | { status: "created"; assignment: Assignment }
  /** 409 with the field `request: busy`: nothing was written, ask again with the same request. */
  | { status: "busy" }
  | { status: "refused"; reason: AssignRefusal | "unknown" }
  /** The answer is lost (a cut, a timeout, a 5xx): the request may have been done, so the same key must be sent again. */
  | { status: "unavailable" }
  | { status: "unauthorized" | "forbidden" | "notFound" | "invalid" | "keyReused" };

/** Whether the answer ends the attempt on screen (the confirm step closes, the queue and the drivers are read again): `busy` and `unavailable` do not. */
export const isFinal = (answer: AssignAnswer): boolean =>
  answer.status !== "busy" && answer.status !== "unavailable";

/**
 * RV-39: the key is dropped only on an answer that proves what the server did with it: a created assignment or a refusal of the rules
 * (409, 422). A 400, 403 or 404 can be answered before the key is looked up, and KEY_REUSED says the key exists: each keeps the key, like
 * `busy` and a lost answer, so a retry of the same choice sends the same key and body.
 */
export const dropsKey = (answer: AssignAnswer): boolean =>
  answer.status === "created" || answer.status === "refused";

type Field = { name?: unknown; reason?: unknown };
const fieldsOf = (body: unknown): Field[] => {
  const fields = (body as { error?: { fields?: unknown } } | null)?.error?.fields;
  return Array.isArray(fields) ? (fields as Field[]) : [];
};
const codeOf = (body: unknown): string | null => {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === "string" ? code : null;
};
const refusalOf = (body: unknown): AssignRefusal | "unknown" => {
  for (const field of fieldsOf(body))
    if (
      typeof field.reason === "string" &&
      (ASSIGN_REFUSALS as readonly string[]).includes(field.reason)
    )
      return field.reason as AssignRefusal;
  return "unknown";
};

/** The mapping of the answer of POST /v1/dispatch/assignments, apart from the network so it is tested alone. */
export function mapAssignAnswer(status: number, body: unknown): AssignAnswer {
  if (status === 201) return { status: "created", assignment: body as Assignment };
  if (status === 401) return { status: "unauthorized" };
  if (status === 403) return { status: "forbidden" };
  if (status === 404) return { status: "notFound" };
  if (status === 400) return { status: "invalid" };
  if (status === 409) {
    if (codeOf(body) === "KEY_REUSED") return { status: "keyReused" };
    if (fieldsOf(body).some((f) => f.name === "request" && f.reason === "busy"))
      return { status: "busy" };
    return { status: "refused", reason: refusalOf(body) };
  }
  if (status === 422) return { status: "refused", reason: refusalOf(body) };
  return { status: "unavailable" };
}

/** POST /v1/dispatch/assignments with the key of the attempt. The same key and the same body on every retry (R202). */
export async function assign(
  client: ApiClient,
  key: string,
  body: AssignmentCreate,
): Promise<AssignAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/dispatch/assignments", {
      params: { header: { "Idempotency-Key": key } },
      body,
    });
    return mapAssignAnswer(response.status, data ?? error);
  } catch {
    return { status: "unavailable" };
  }
}

/** The longest reason of a phone assignment: `StaffReason.maxLength` in the contract (a test reads it there; RV-07). */
export const REASON_MAX = 500;

/**
 * The body of a request, from what the dispatcher chose. `via` is always written, `reason` only when typed (trimmed, never empty). With
 * an approval over the ceiling (R304 D8) its own reason and the total read go in `cash_approval`, and `reason` is not sent.
 */
export function assignBody(args: {
  orderId: string;
  driverId: string;
  via: Via;
  reason?: string;
  approval?: { reason: string; cash: DriverCash };
}): AssignmentCreate {
  const reason = args.reason?.trim();
  const { approval } = args;
  return {
    order_id: args.orderId,
    driver_id: args.driverId,
    via: args.via,
    ...(approval
      ? {
          cash_approval: {
            reason: approval.reason.trim().slice(0, REASON_MAX),
            total_millimes: cashTotal(approval.cash),
          },
        }
      : args.via === "phone" && reason
        ? { reason: reason.slice(0, REASON_MAX) }
        : {}),
  };
}

/** Whether an order of the queue is at the alert threshold of R303 (G-39). A null threshold flags nothing. */
export const atRefusalAlert = (refusals: number, threshold: number | null): boolean =>
  threshold !== null && refusals >= threshold;

/** The key under `backoffice.dispatch.refusals` that says an answer which is not a success. */
export type RefusalKey =
  | AssignRefusal
  | "unknown"
  | "busy"
  | "unavailable"
  | "forbidden"
  | "notFound"
  | "invalid"
  | "keyReused";
export function refusalKeyOf(answer: AssignAnswer): RefusalKey {
  switch (answer.status) {
    case "refused":
      return answer.reason;
    case "created":
      return "unknown";
    case "unauthorized":
    case "unavailable":
      return "unavailable";
    default:
      return answer.status;
  }
}

/** The délégation the driver must cover (R302): the pickup one, or the recipient's for a delivery. The zone filter is on it too. */
export const zoneOf = (item: Pick<QueueItem, "leg" | "departure" | "arrival">) =>
  item.leg === "delivery" ? item.arrival : item.departure;

/** The refusals whose sentence speaks of the pickup: a delivery has its own (R501, R503). */
const PICKUP_WORDED = ["notAssignable", "alreadyAssigned", "zoneNotCovered"] as const;
type PickupWorded = (typeof PICKUP_WORDED)[number];
const isPickupWorded = (key: RefusalKey): key is PickupWorded =>
  (PICKUP_WORDED as readonly RefusalKey[]).includes(key);

/** The catalog key under `backoffice.dispatch.refusals` for this answer on this leg. */
export const refusalMessageKey = (
  key: RefusalKey,
  leg: QueueItem["leg"],
): RefusalKey | `${PickupWorded}Delivery` =>
  leg === "delivery" && isPickupWorded(key) ? `${key}Delivery` : key;

// ---- BO-15 XA6: automatic dispatch --------------------------------------------------------------------------------------------

export type AutoState = components["schemas"]["AutoDispatchState"];
export type AutoReason = components["schemas"]["AutoDispatchReason"];
export type AutoChoice = components["schemas"]["AutoDispatchChoice"];
export type AutoCandidate = components["schemas"]["AutoDispatchCandidate"];

/** The badge of each state of a waiting order. */
export const AUTO_STATE_TONE: Record<AutoState, "info" | "warning" | "neutral"> = {
  searching: "info",
  nobody: "warning",
  later: "neutral",
  manual: "neutral",
  recurring: "neutral",
  slotOver: "warning",
  paused: "warning",
};

/** The line under the counts. Null or absent is off; 0 starts with the window. */
export type AutoLine = { key: "off" } | { key: "atSlot" } | { key: "before"; minutes: number };
export function autoLine(minutes: number | null | undefined): AutoLine {
  if (minutes === null || minutes === undefined) return { key: "off" };
  return minutes === 0 ? { key: "atSlot" } : { key: "before", minutes };
}

export function distanceOf(driver: {
  distance_m?: number | null;
  distance_precision?: "pin" | "zone" | null;
}): { precision: "pin" | "zone"; meters: number } | null {
  const { distance_m: meters, distance_precision: precision } = driver;
  return typeof meters === "number" && precision ? { precision, meters } : null;
}

/** Kilometres with at most one decimal (the API rounds to 100 m). Arabic keeps Latin digits, as the counts do. */
export const formatKm = (meters: number, locale: Locale): string =>
  new Intl.NumberFormat(locale === "ar" ? "en" : locale, { maximumFractionDigits: 1 }).format(
    meters / 1000,
  );

/** The name of the driver offered, read from the candidates. Null for `nobody` and for an erased identity (R105). */
export const chosenName = (choice: Pick<AutoChoice, "driver_id" | "candidates">): string | null =>
  choice.candidates.find((c) => c.driver_id === choice.driver_id)?.name ?? null;

export type ChoicesAnswer =
  { status: "ok"; choices: AutoChoice[] } | { status: "notFound" } | Failure;

/** GET /v1/dispatch/choices?order_id=, newest first. */
export async function fetchChoices(client: ApiClient, orderId: string): Promise<ChoicesAnswer> {
  if (!UUID.test(orderId)) return { status: "notFound" };
  try {
    const { data, response } = await client.GET("/v1/dispatch/choices", {
      params: { query: { order_id: orderId } },
    });
    if (response.ok && data) return { status: "ok", choices: data.items };
    if (response.status === 404) return { status: "notFound" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

// ---- BO-15 ZA6: staff pause automatic dispatch and resume it (DR08) ------------------------------------------------------------

export type AutoPause = components["schemas"]["AutoDispatchPause"];

/** `off` is the 409: automatic dispatch is switched off in the settings, so there is nothing to pause. */
export type PauseAnswer = { status: "paused"; pause: AutoPause } | { status: "off" } | Failure;
/** `gone` is the 404: this pause is not running any more. `unavailable`: no answer to read, so the call may have been done. */
export type ResumeAnswer = { status: "resumed" } | { status: "gone" } | Failure;

export function mapPauseAnswer(status: number, body: unknown): PauseAnswer {
  if (status === 200 && body) return { status: "paused", pause: body as AutoPause };
  if (
    status === 409 &&
    fieldsOf(body).some((f) => f.name === "auto_dispatch" && f.reason === "autoDispatchOff")
  )
    return { status: "off" };
  return { status: failure(status) };
}

export function mapResumeAnswer(status: number): ResumeAnswer {
  if (status === 204) return { status: "resumed" };
  if (status === 404) return { status: "gone" };
  return { status: failure(status) };
}

/** POST /v1/dispatch/pauses. */
export async function pauseAutoDispatch(client: ApiClient): Promise<PauseAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/dispatch/pauses");
    return mapPauseAnswer(response.status, data ?? error);
  } catch {
    return { status: "unavailable" };
  }
}

/** DELETE /v1/dispatch/pauses/{id}. */
export async function resumeAutoDispatch(client: ApiClient, id: string): Promise<ResumeAnswer> {
  try {
    const { response } = await client.DELETE("/v1/dispatch/pauses/{id}", {
      params: { path: { id } },
    });
    return mapResumeAnswer(response.status);
  } catch {
    return { status: "unavailable" };
  }
}
