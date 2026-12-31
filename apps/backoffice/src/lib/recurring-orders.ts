import type { components } from "@fastgo/contract";
import { failureOf, type Failure } from "./answers";
import type { ApiClient } from "./api";

// CMD-11 BO-10 DR03: a customer's recurring orders, read by staff (A11). Staff change nothing.

export type RecurringOrder = components["schemas"]["RecurringOrder"];
export type RecurringPastDay = RecurringOrder["recent_days"][number];
export type RecurringAnswer = { status: "ok"; items: RecurringOrder[] } | Failure;

/** The most the list answers: at this length, older ones may be missing. */
export const RECURRING_LIMIT = 50;

export async function fetchRecurringOrders(
  client: ApiClient,
  customerRecordId: string,
): Promise<RecurringAnswer> {
  try {
    const { data, response } = await client.GET("/v1/recurring-orders", {
      params: { query: { customer_record_id: customerRecordId } },
    });
    if (response.ok && data) return { status: "ok", items: data.items };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export const RECURRING_VIEWS = ["all", "live", "waiting", "stopped"] as const;
export type RecurringViewName = (typeof RECURRING_VIEWS)[number];

/** `closed`: the customer is closed, so nothing more is placed although nobody stopped it. */
export const recurringState = (
  item: RecurringOrder,
  closed = false,
): "active" | "waiting" | "stopped" =>
  closed || item.stopped_at !== null ? "stopped" : item.waiting.length > 0 ? "waiting" : "active";

export const recurringView = (items: RecurringOrder[], view: RecurringViewName, closed = false) =>
  items.filter((item) => {
    const state = recurringState(item, closed);
    if (view === "all") return true;
    return view === "live" ? state !== "stopped" : state === view;
  });

/**
 * The newest day that placed an order (`recent_days` is newest first). Else "none", or "noneRecently" when the ten days kept are all
 * there: an older day may have placed one.
 */
export const lastOrdered = (item: RecurringOrder): RecurringPastDay | "none" | "noneRecently" =>
  item.recent_days.find((day) => day.state === "ordered") ??
  (item.recent_days.length < 10 ? "none" : "noneRecently");

/** The newest decided day when it placed no order in time: told until a later day is ordered or skipped. */
export const lastMissed = (item: RecurringOrder): RecurringPastDay | undefined => {
  const decided = item.recent_days.find((day) => day.state !== "waiting");
  return decided?.state === "missed" ? decided : undefined;
};

/** The reasons with a sentence for staff; any other code reads "unknown". */
const REASONS = [
  "priceChanged",
  "accountSuspended",
  "returnFeeDue",
  "invoiceOverdue",
  "creditLimitExceeded",
  "contractRequired",
  "tooManyUnconfirmed",
  "tooManyToRecipient",
  "outOfZone",
  "tooHeavy",
  "priceUnavailable",
  "phoneRequired",
  "holderGone",
  "unavailable",
  "paymentRefused",
  "late",
] as const;
export const reasonKey = (code: string): (typeof REASONS)[number] | "unknown" =>
  REASONS.find((reason) => reason === code) ?? "unknown";
