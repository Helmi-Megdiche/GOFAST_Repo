import { actionsOf, approvalOf, type DispatchDriver } from "./dispatch";
import type { BackofficeRole } from "@fastgo/domain";

// The pure rules of the three columns of A06: how long an order has waited, and the order of the suggestions.

/**
 * PROVISIONAL: the wait after which an order is shown late. No rule of the cahier gives it: the figure is the one of the mockup A06
 * ("plus de 10 min"), to confirm with GOFAST. It only colours and counts; it changes nothing for the order.
 */
export const LONG_WAIT_MINUTES = 10;
/** From here the wait is shown as near the limit (amber). */
const NEAR_SHARE = 0.7;

/** Whole minutes waited, as the row writes them. */
export const waitedMinutes = (since: string, now: number): number =>
  Math.max(0, Math.floor((now - new Date(since).getTime()) / 60_000));

export type WaitTone = "late" | "near" | "calm";
/** `late` is more than the limit: "more than 10 min" starts at the row that reads 11 min. */
export function waitTone(minutes: number): WaitTone {
  if (minutes > LONG_WAIT_MINUTES) return "late";
  return minutes >= LONG_WAIT_MINUTES * NEAR_SHARE ? "near" : "calm";
}
/** How much of the waiting bar is filled, 0 to 1. */
export const waitShare = (minutes: number): number => Math.min(1, minutes / LONG_WAIT_MINUTES);

export type Suggestion = { driver: DispatchDriver; kind: "offer" | "call" | "out" };
/**
 * The drivers of one order, as the column shows them: those who can be offered, then those only the phone reaches (with an approval over
 * the ceiling or without), then the refused ones. Inside each group the order of the API stands: free before busy, fewer missions,
 * nearer (`core.dispatch_ranked`), and a cash ceiling that blocks goes last (`core.dispatch_drivers`).
 */
export function suggestions(drivers: DispatchDriver[], role: BackofficeRole | null): Suggestion[] {
  const all = drivers.map((driver): Suggestion => {
    if (actionsOf(driver).offer) return { driver, kind: "offer" };
    const approval = approvalOf(driver, role);
    const call = actionsOf(driver).call || (approval?.kind === "approve" && approval.call);
    return { driver, kind: call ? "call" : "out" };
  });
  return (["offer", "call", "out"] as const).flatMap((kind) => all.filter((s) => s.kind === kind));
}
