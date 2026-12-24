import type { ServiceCode } from "./services";

/** Result of a zone check (R201): which services an address offers, or why none. */
export type ZoneResult =
  | { status: "in-zone"; services: ServiceCode[]; zone: string }
  | { status: "out-of-zone" }
  | { status: "unknown" };

/** GES-09: from this share of its capacity a zone is `low` ("Capacité basse", A17). PROVISIONAL. */
export const ZONE_LOW_PERCENT = 80;

export type ZoneLoadState = "none" | "ok" | "low" | "full";

/** GES-09: the stops planned in a zone on a day against its capacity; `none` without one. Whole numbers only. */
export function zoneLoadState(stops: number, capacity: number | null): ZoneLoadState {
  if (capacity === null) return "none";
  if (stops >= capacity) return "full";
  return stops * 100 >= capacity * ZONE_LOW_PERCENT ? "low" : "ok";
}
