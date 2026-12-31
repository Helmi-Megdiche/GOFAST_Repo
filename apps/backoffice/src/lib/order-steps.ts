import { lateMinutes, type OrderStatus } from "./order-filters";
import type { OrderDetail } from "./orders";
import { FINAL_ORDER_STATES } from "@fastgo/domain";

// BO10 (A03): the five steps under the title of an order, from its own history (`events`), its state and its promised time. Nothing else.

/** `canceled` is its own end, after the last step really reached: the steps that never happened are not listed. */
export type StepKey =
  "created" | "confirmed" | "collected" | "delivering" | "delivered" | "canceled";
/** `late`: the step going on, past the promised time. `skipped`: a finished order never reached it. */
export type StepState = "done" | "current" | "late" | "failed" | "todo" | "skipped";
type StopKind = "pickupFailed" | "deliveryFailed" | "returned" | "lost" | "partial";
export type StepNote =
  { kind: StopKind } | { kind: "late"; minutes: number } | { kind: "promised"; at: string };
export type Step = { key: StepKey; state: StepState; at: string | null; notes: StepNote[] };

const REACHED: Record<Exclude<StepKey, "created" | "canceled">, OrderStatus[]> = {
  confirmed: ["confirmed"],
  collected: ["picked_up"],
  delivering: ["in_transit"],
  delivered: ["delivered", "partially_delivered"],
};

export function orderSteps(order: OrderDetail, now: Date): Step[] {
  const at = (statuses: OrderStatus[]) =>
    order.events.find((e) => statuses.includes(e.status))?.at ?? null;
  const steps: Step[] = (
    ["created", "confirmed", "collected", "delivering", "delivered"] as const
  ).map((key) => ({
    key,
    state: "todo",
    at: key === "created" ? order.created_at : at(REACHED[key]),
    notes: [],
  }));
  // A step with a later one in the history is done, even if its own event is not there.
  const last = steps.reduce((found, step, i) => (step.at ? i : found), 0);
  for (const step of steps.slice(0, last + 1)) step.state = "done";

  const final = FINAL_ORDER_STATES.includes(order.status);
  // In transit, the delivery is what is going on; in every other state, the step that has not happened yet.
  const next: Step | undefined = steps[order.status === "in_transit" ? 3 : last + 1];
  const delivered = steps[4]!;
  // Where the order stopped or went wrong, with the time of that event when the history has one.
  const stop = (step: Step, kind: StopKind, when: string | null) => {
    step.state = "failed";
    step.at = when;
    step.notes.push({ kind });
  };
  const latest = (status: OrderStatus) =>
    order.events.findLast((e) => e.status === status)?.at ?? null;

  if (order.status === "canceled")
    return [
      ...steps.slice(0, last + 1),
      { key: "canceled", state: "failed", at: order.cancel?.at ?? latest("canceled"), notes: [] },
    ];
  if (order.status === "lost" && next) stop(next, "lost", latest("lost"));
  else if (order.status === "returned") stop(delivered, "returned", latest("returned"));
  else if (order.status === "partially_delivered") stop(delivered, "partial", delivered.at);
  else if (!final && next) {
    next.state = "current";
    if (order.status === "pickup_failed") stop(steps[2]!, "pickupFailed", latest("pickup_failed"));
    else if (order.parcels.some((p) => p.status === "delivery_failed"))
      // The history has no time for the failure, and the step's own time is the departure: none is shown.
      stop(steps[3]!, "deliveryFailed", null);
    const minutes = lateMinutes(order, now);
    if (minutes !== null) {
      const failed = steps.find((s) => s.state === "failed");
      const where = failed ?? next;
      if (!failed) where.state = "late";
      where.notes.push({ kind: "late", minutes });
    }
  }
  if (final) for (const step of steps) if (step.state === "todo") step.state = "skipped";
  if (!final && order.eta_at && order.status !== "pickup_failed")
    delivered.notes.push({ kind: "promised", at: order.eta_at });
  return steps;
}
