import { hasAccess, inOwnWork, type BackofficeRole } from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import type { ApiClient } from "./api";
import type { Order, OrderDetail } from "./orders";

// 26c-2 BO-03 BO-04 DR05 DR06: confirm and cancel an order. Both routes replay by state (x-replay: state in the contract): an order that is
// already confirmed or canceled answers 200 again, so a retry after a cut or a timeout is safe and no Idempotency-Key is sent.

type CancelOption = OrderDetail["cancel_option"];
type CancelRequest = components["schemas"]["CancelRequest"];

/**
 * DR05: Ops, Agt and Adm manage the confirmation (the API's x-roles for POST /confirm are the same three). Only a `received` order
 * waits for it.
 */
export const canConfirm = (role: BackofficeRole, status: Order["status"]): boolean =>
  status === "received" && hasAccess(role, ["DR05"]);

/**
 * DR06: agent, operations, logistics and admin cancel; logistics only in its own work (`inOwnWork`, the API's rule). The option comes
 * from the order, never from the status: only a cancel the server would accept is offered.
 */
export const canCancel = (
  role: BackofficeRole,
  status: Order["status"],
  option: CancelOption["option"],
): boolean =>
  hasAccess(role, ["DR06"]) &&
  inOwnWork(role, status) &&
  (option === "free" || option === "withFee" || option === "mayHaveFee");

/** The fee a staff member records. The amount of `applies` is the order's own `cancel_option.fee_millimes`, never typed or computed. */
export type CancelChoice =
  { fee: "none" } | { fee: "applies"; millimes: number } | { fee: "backOfficeDecides" };

/**
 * What staff may record for this option (CancelRequest: `none`, the default and free, or the fee that applies now). `none` first.
 * A `withFee` with no amount offers no fee: the amount is not invented.
 */
export function cancelChoices(option: CancelOption): CancelChoice[] {
  switch (option.option) {
    case "free":
      return [{ fee: "none" }];
    case "withFee":
      return option.fee_millimes === null
        ? [{ fee: "none" }]
        : [{ fee: "none" }, { fee: "applies", millimes: option.fee_millimes }];
    case "mayHaveFee":
      return [{ fee: "none" }, { fee: "backOfficeDecides" }];
    default:
      return [];
  }
}

/**
 * R505, T43: the fee line of a canceled order. "Sans frais" only when no travel fee is left to pay either; a missing amount is unknown, so the
 * line then speaks of the cancellation fee alone.
 */
export function canceledFeeKey(
  order: Pick<OrderDetail, "cancel" | "cancel_option">,
): "none" | "applies" | "backOfficeDecides" | "noneApartFromTravel" {
  const fee = order.cancel?.fee ?? "none";
  const travel = order.cancel_option.travel_fees_millimes;
  if (fee === "applies") return "applies";
  if (travel === 0) return "none";
  return fee === "none" ? "noneApartFromTravel" : "backOfficeDecides";
}

export function cancelBody(choice: CancelChoice): CancelRequest {
  return choice.fee === "applies"
    ? { accepted_fee: "applies", accepted_fee_millimes: choice.millimes }
    : { accepted_fee: choice.fee };
}

/** Why a new pickup window is refused (R505); `slotInvalid` says no more. */
export const SLOT_REFUSALS = [
  "slotPast",
  "slotEndBeforeStart",
  "slotAfterDelivery",
  "slotInvalid",
] as const;
export type SlotRefusal = (typeof SLOT_REFUSALS)[number];

/** A refusal of the server: shown as text, then the order is read again. */
export type Refusal =
  | "notWaitingForConfirmation"
  | "claimOnly"
  | "notCancellable"
  | "feeRequired"
  | SlotRefusal
  | "deliverySlotOver"
  | "staleFrom";
/** `rejected` is a 400: the request itself was refused, so sending it again changes nothing (the screen says to reload). */
type Failure = { status: "unauthorized" | "forbidden" | "notFound" | "rejected" | "unavailable" };
export type ConfirmAnswer = { status: "ok" } | { status: "refused"; reason: Refusal } | Failure;
export type CancelAnswer =
  | { status: "ok"; fee: components["schemas"]["CancelFee"] }
  | { status: "refused"; reason: Refusal }
  | Failure;

const failure = (code: number): Failure["status"] =>
  code === 401
    ? "unauthorized"
    : code === 403
      ? "forbidden"
      : code === 404
        ? "notFound"
        : code === 400
          ? "rejected"
          : "unavailable";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** #139: 409 STATE_CONFLICT with `fields: [{ name: request, reason: busy }]`: the database was busy, nothing was written. Retry like a 5xx. */
const isBusy = (fields: { name: string; reason: string }[]) =>
  fields.some((f) => f.name === "request" && f.reason === "busy");

const fieldsOf = (error: unknown): { name: string; reason: string }[] => {
  const fields = (error as { error?: { fields?: unknown } } | undefined)?.error?.fields;
  return Array.isArray(fields) ? (fields as { name: string; reason: string }[]) : [];
};

/** POST /v1/orders/{id}/confirm. A 409 is the order no longer waiting for confirmation. */
export async function confirmOrder(client: ApiClient, id: string): Promise<ConfirmAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const { error, response } = await client.POST("/v1/orders/{id}/confirm", {
      params: { path: { id } },
    });
    if (response.ok) return { status: "ok" };
    if (response.status === 409)
      return isBusy(fieldsOf(error))
        ? { status: "unavailable" }
        : { status: "refused", reason: "notWaitingForConfirmation" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** POST /v1/orders/{id}/cancel. 409 `claimOnly` or `notCancellable`; 422 `feeRequired` when the fee or its amount is no longer the one that applies. */
export async function cancelOrder(
  client: ApiClient,
  id: string,
  choice: CancelChoice,
): Promise<CancelAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const { data, error, response } = await client.POST("/v1/orders/{id}/cancel", {
      params: { path: { id } },
      body: cancelBody(choice),
    });
    if (response.ok && data) return { status: "ok", fee: data.fee };
    const fields = fieldsOf(error);
    if (response.status === 409 && isBusy(fields)) return { status: "unavailable" };
    if (response.status === 409)
      return {
        status: "refused",
        reason: fields.some((f) => f.name === "status" && f.reason === "claimOnly")
          ? "claimOnly"
          : "notCancellable",
      };
    if (response.status === 422 && fields.some((f) => f.reason === "feeRequired"))
      return { status: "refused", reason: "feeRequired" };
    if (response.status === 422) return { status: "rejected" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

type Window = components["schemas"]["TimeWindow"];

/** POST /reschedule body: `from` is the state staff saw (RV-25), the reason is optional text and kept only when typed. */
export function rescheduleBody(
  slot: Window,
  reason: string,
): components["schemas"]["OrderReschedule"] {
  const text = reason.trim();
  return text ? { from: "pickup_failed", slot, reason: text } : { from: "pickup_failed", slot };
}

/**
 * POST /v1/orders/{id}/reschedule (26a, DR10). x-replay is `state`: an order already `confirmed` with this window answers 200 again, so a
 * retry after a cut sends the same body and no Idempotency-Key. 422 on `slot` names why the window is refused; `slotInvalid` on `service.slot` says the stored
 * delivery slot is over (cancel instead). 409 `staleFrom` is an order that is no longer a failed pickup. The window rules are the server's.
 */
export async function rescheduleOrder(
  client: ApiClient,
  id: string,
  slot: Window,
  reason: string,
): Promise<ConfirmAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const { response, error } = await client.POST("/v1/orders/{id}/reschedule", {
      params: { path: { id } },
      body: rescheduleBody(slot, reason),
    });
    if (response.ok) return { status: "ok" };
    const fields = fieldsOf(error);
    if (response.status === 409 && isBusy(fields)) return { status: "unavailable" };
    if (response.status === 409) return { status: "refused", reason: "staleFrom" };
    if (response.status === 422) {
      const slotReason = SLOT_REFUSALS.find((r) => fields.some((f) => f.reason === r));
      if (slotReason)
        return {
          status: "refused",
          reason: fields.some((f) => f.name === "service.slot") ? "deliverySlotOver" : slotReason,
        };
    }
    if (response.status === 422) return { status: "rejected" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}
