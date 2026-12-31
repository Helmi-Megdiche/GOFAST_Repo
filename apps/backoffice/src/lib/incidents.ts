import { hasAccess, tunisTimeToUtc, type BackofficeRole, type ParcelStatus } from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import type { ApiClient } from "./api";

// 26c-5 BO-08 BO-09 DR09 DR10: A09, the failed pickups and the failed deliveries. The tab is in the address (`?tab=`).

/** The `from` of a retry or a return: the state the screen saw (the API answers 409 staleFrom when it moved). */
const FAILED_DELIVERY: ParcelStatus = "delivery_failed";

export type IncidentTab = "pickups" | "deliveries";

/** An unknown or missing `?tab=` opens the failed pickups. */
export function incidentTab(params: URLSearchParams): IncidentTab {
  return params.get("tab") === "deliveries" ? "deliveries" : "pickups";
}

/** DR10: the API's x-roles for POST /reschedule (agent, operations, logistics, admin). Only a failed pickup can be given a new window. */
export const canReschedule = (role: BackofficeRole, status: string): boolean =>
  status === "pickup_failed" && hasAccess(role, ["DR10"]);

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** A field of the typed window. */
export type WindowField = "date" | "start" | "end";

/** The fields of the window that are missing or not a real date or time (shape only). */
export function rescheduleProblems(date: string, start: string, end: string): WindowField[] {
  const bad: WindowField[] = [];
  const d = DATE.exec(date);
  const valid =
    d !== null &&
    (() => {
      const [year, month, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
      const noon = new Date(Date.UTC(year, month - 1, day, 12));
      return noon.getUTCMonth() === month - 1 && noon.getUTCDate() === day;
    })();
  if (!valid) bad.push("date");
  if (!TIME.test(start)) bad.push("start");
  if (!TIME.test(end)) bad.push("end");
  return bad;
}

/**
 * The window typed on the screen (a Tunis date and two Tunis times) as two UTC instants. The shape is checked here and the two
 * faults of `windowFault`; the rest (the delivery slot) is the server's rule, and its 422 is shown.
 */
export function rescheduleWindow(
  date: string,
  start: string,
  end: string,
): { start_at: string; end_at: string } | null {
  if (rescheduleProblems(date, start, end).length > 0) return null;
  const d = DATE.exec(date)!;
  const noon = new Date(Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), 12));
  const at = (time: string) => new Date(tunisTimeToUtc(noon.getTime(), 0, time)).toISOString();
  return { start_at: at(start), end_at: at(end) };
}

/** R505: why a window of the right shape cannot do, as the API would say; the delivery slot of the order is the server's to judge. */
export function windowFault(
  slot: { start_at: string; end_at: string },
  now: Date,
): "slotEndBeforeStart" | "slotPast" | null {
  if (slot.end_at <= slot.start_at) return "slotEndBeforeStart";
  return new Date(slot.end_at) <= now ? "slotPast" : null;
}

export type FailedParcel = components["schemas"]["ParcelQueueItem"];

type Failure = { status: "unauthorized" | "forbidden" | "unavailable" };
/** `rejected` is a 400: a stale or bad cursor, so a retry must not send the same cursor. */
export type ParcelsAnswer =
  | { status: "ok"; items: FailedParcel[]; nextCursor: string | null }
  | { status: "rejected" }
  | Failure;

/** GET /v1/parcels?status=delivery_failed (DR09). A cut or a timeout is `unavailable`. */
export async function fetchFailedDeliveries(
  client: ApiClient,
  cursor?: string,
): Promise<ParcelsAnswer> {
  try {
    const { data, response } = await client.GET("/v1/parcels", {
      params: { query: { status: ["delivery_failed"], ...(cursor ? { cursor } : {}) } },
      querySerializer: { array: { style: "form", explode: true } },
    });
    if (response.ok && data)
      return { status: "ok", items: data.items, nextCursor: data.next_cursor };
    if (response.status === 400) return { status: "rejected" };
    return {
      status:
        response.status === 401
          ? "unauthorized"
          : response.status === 403
            ? "forbidden"
            : "unavailable",
    };
  } catch {
    return { status: "unavailable" };
  }
}

/** DR10: the API's x-roles for POST /retry and /return (operations, agent, logistics, admin). */
export const canMoveParcel = (role: BackofficeRole): boolean => hasAccess(role, ["DR10"]);

/** R501: the parcel failed its last allowed try, so the return is proposed and a new try is not offered. */
export const returnProposed = ({
  attempts,
  attempts_max,
}: Pick<FailedParcel, "attempts" | "attempts_max">): boolean => attempts >= attempts_max;

export type ParcelRefusal =
  "staleFrom" | "notRetryable" | "notReturnable" | "attemptsExhausted" | "toRecover";
export type ParcelMoveAnswer =
  | { status: "ok" }
  | { status: "refused"; reason: ParcelRefusal }
  | { status: "notFound" | "rejected" | Failure["status"] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fieldsOf = (error: unknown): { name: string; reason: string }[] => {
  const fields = (error as { error?: { fields?: unknown } } | undefined)?.error?.fields;
  return Array.isArray(fields) ? (fields as { name: string; reason: string }[]) : [];
};

/** The return reason as sent: trimmed, 1 to 500 characters (StaffReason). Null when it is blank or too long. */
export function returnReason(text: string): string | null {
  const reason = text.trim();
  return reason.length >= 1 && reason.length <= 500 ? reason : null;
}

function moveAnswer(
  response: Response,
  error: unknown,
  notMovable: "notRetryable" | "notReturnable",
): ParcelMoveAnswer {
  if (response.ok) return { status: "ok" };
  const fields = fieldsOf(error);
  // #139: a busy database is a 409 with nothing written: retry like a 5xx.
  if (response.status === 409) {
    if (fields.some((f) => f.name === "request" && f.reason === "busy"))
      return { status: "unavailable" };
    return {
      status: "refused",
      reason: fields.some((f) => f.reason === "staleFrom")
        ? "staleFrom"
        : fields.some((f) => f.reason === "toRecover")
          ? "toRecover"
          : notMovable,
    };
  }
  if (response.status === 422)
    return fields.some((f) => f.reason === "attemptsExhausted")
      ? { status: "refused", reason: "attemptsExhausted" }
      : { status: "rejected" };
  if (response.status === 400) return { status: "rejected" };
  if (response.status === 401) return { status: "unauthorized" };
  if (response.status === 403) return { status: "forbidden" };
  if (response.status === 404) return { status: "notFound" };
  return { status: "unavailable" };
}

/** POST /v1/parcels/{id}/retry. Replay by state (a parcel already at the depot answers 200): a retry after a cut sends the same body. */
export async function retryParcel(client: ApiClient, id: string): Promise<ParcelMoveAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const { response, error } = await client.POST("/v1/parcels/{id}/retry", {
      params: { path: { id } },
      body: { from: FAILED_DELIVERY },
    });
    return moveAnswer(response, error, "notRetryable");
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * POST /v1/parcels/{id}/return with the typed reason (1 to 500 characters). Never refused for the number of attempts. `from` is the state the
 * screen saw: a failed delivery, or a parcel at the depot (BOR6).
 */
export async function returnParcel(
  client: ApiClient,
  id: string,
  reason: string,
  from: ParcelStatus = FAILED_DELIVERY,
): Promise<ParcelMoveAnswer> {
  const text = returnReason(reason);
  if (!UUID.test(id)) return { status: "notFound" };
  if (text === null) return { status: "rejected" };
  try {
    const { response, error } = await client.POST("/v1/parcels/{id}/return", {
      params: { path: { id } },
      body: { from, reason: text },
    });
    return moveAnswer(response, error, "notReturnable");
  } catch {
    return { status: "unavailable" };
  }
}

// BOR5 R505 T43: the travel fee of a pickup made impossible by the customer, decided on the same screen.

export type FailedPickup = components["schemas"]["FailedPickup"];
export type PickupFeeChoice = components["schemas"]["PickupFeeDecision"]["decision"];

export type FailedPickupsAnswer =
  | { status: "ok"; items: FailedPickup[]; nextCursor: string | null }
  | { status: "rejected" }
  | Failure;

/** GET /v1/failed-pickups?fee=pending (DR09): the failed pickups that wait for a decision. */
export async function fetchFailedPickups(
  client: ApiClient,
  cursor?: string,
): Promise<FailedPickupsAnswer> {
  try {
    const { data, response } = await client.GET("/v1/failed-pickups", {
      params: { query: { fee: "pending", ...(cursor ? { cursor } : {}) } },
    });
    if (response.ok && data)
      return { status: "ok", items: data.items, nextCursor: data.next_cursor };
    if (response.status === 400) return { status: "rejected" };
    return {
      status:
        response.status === 401
          ? "unauthorized"
          : response.status === 403
            ? "forbidden"
            : "unavailable",
    };
  } catch {
    return { status: "unavailable" };
  }
}

/** DR10: the API's x-roles for POST /failed-pickups/{id}/fee (operations, agent, logistics, admin). */
export const canDecidePickupFee = (role: BackofficeRole): boolean => hasAccess(role, ["DR10"]);

export type PickupFeeRefusal = "alreadyDecided" | "notBillable";
export type PickupFeeAnswer =
  | { status: "ok" }
  | { status: "refused"; reason: PickupFeeRefusal }
  | { status: "notFound" | "rejected" | Failure["status"] };

/**
 * POST /v1/failed-pickups/{id}/fee. Replay by state (the same decision again answers 200): a retry after a cut sends the same body and no
 * Idempotency-Key.
 */
export async function decidePickupFee(
  client: ApiClient,
  id: string,
  decision: PickupFeeChoice,
): Promise<PickupFeeAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const { response, error } = await client.POST("/v1/failed-pickups/{id}/fee", {
      params: { path: { id } },
      body: { decision },
    });
    if (response.ok) return { status: "ok" };
    if (response.status === 409) {
      const fields = fieldsOf(error);
      // #139: a busy database wrote nothing: retry like a 5xx.
      if (fields.some((f) => f.reason === "busy")) return { status: "unavailable" };
      return {
        status: "refused",
        reason: fields.some((f) => f.reason === "notBillable") ? "notBillable" : "alreadyDecided",
      };
    }
    if (response.status === 400) return { status: "rejected" };
    if (response.status === 401) return { status: "unauthorized" };
    if (response.status === 403) return { status: "forbidden" };
    if (response.status === 404) return { status: "notFound" };
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}
