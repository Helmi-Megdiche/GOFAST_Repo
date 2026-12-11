import { MISSION_ACTIVE, type MissionStatus } from "@fastgo/domain";
import type { Mission } from "./data";

/**
 * Where each mission state lands on AL04 (RV-14). `accepted` and `arrived` are the driver's work (the list); `proposed` is the
 * alert (AL05), not the list; `refused`, `expired` and `finished` are not shown: the port no longer lists them (contract: live
 * missions only, no history route in L1). Every state has one place.
 */
export const MISSION_PLACE: Readonly<Record<MissionStatus, "list" | "alert" | "none">> = {
  proposed: "alert",
  accepted: "list",
  arrived: "list",
  refused: "none",
  expired: "none",
  finished: "none",
};

/**
 * AL04 groups: "En cours" is the first running mission, "Ensuite" the others in the order they were offered.
 * A mission already `arrived` goes first (the driver is there), then `accepted` ones by offer time.
 */
export function groupMissions(missions: readonly Mission[]): {
  current: Mission | null;
  next: Mission[];
} {
  const running = missions.filter(
    (m) => MISSION_PLACE[m.status] === "list" && MISSION_ACTIVE.includes(m.status),
  );
  const rank = (m: Mission) => (m.status === "arrived" ? 0 : 1);
  const sorted = [...running].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      Date.parse(a.offeredAt) - Date.parse(b.offeredAt) ||
      a.id.localeCompare(b.id),
  );
  return { current: sorted[0] ?? null, next: sorted.slice(1) };
}

/** The stop a mission is about now: its pickup for a pickup mission, its delivery for a delivery mission. */
export function stepStop(mission: Mission) {
  return mission.kind === "pickup" ? mission.pickup : mission.delivery;
}
