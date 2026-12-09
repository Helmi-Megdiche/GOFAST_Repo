import type { DriverEvent } from "./data";
import { now } from "./clock";

/** A driver event made on the phone at the click (R402). Make it once per action and keep it for the retries of that action. */
export function newDriverEvent(): DriverEvent {
  return { eventId: crypto.randomUUID(), occurredAt: new Date(now()).toISOString() };
}
