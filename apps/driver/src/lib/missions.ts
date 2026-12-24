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
 * AL04 groups: "En cours" is the first running mission, "Ensuite" the others. A mission already `arrived` goes first (the driver is
 * there). Then the missions of a round, in the order the dispatcher set (BO-15), then the others in the order they were offered.
 */
export function groupMissions(missions: readonly Mission[]): {
  current: Mission | null;
  next: Mission[];
} {
  const running = missions.filter(
    (m) => MISSION_PLACE[m.status] === "list" && MISSION_ACTIVE.includes(m.status),
  );
  // Several rounds: each stays together, the one whose work was offered first leads.
  const roundStart = new Map<string, number>();
  for (const m of running)
    if (m.round)
      roundStart.set(
        m.round.roundId,
        Math.min(roundStart.get(m.round.roundId) ?? Infinity, Date.parse(m.offeredAt)),
      );
  const rank = (m: Mission) => (m.status === "arrived" ? 0 : m.round ? 1 : 2);
  const inRounds = (a: Mission, b: Mission) =>
    a.round && b.round
      ? roundStart.get(a.round.roundId)! - roundStart.get(b.round.roundId)! ||
        a.round.roundId.localeCompare(b.round.roundId) ||
        a.round.position - b.round.position
      : 0;
  const sorted = [...running].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      inRounds(a, b) ||
      Date.parse(a.offeredAt) - Date.parse(b.offeredAt) ||
      a.id.localeCompare(b.id),
  );
  return { current: sorted[0] ?? null, next: sorted.slice(1) };
}

/** The stop a mission is about now: its pickup for a pickup mission, its delivery for a delivery mission. */
export function stepStop(mission: Mission) {
  return mission.kind === "pickup" ? mission.pickup : mission.delivery;
}
