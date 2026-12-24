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

const tunisDay = (at: Date | number) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(at);

/**
 * AL04 groups: "En cours" is the first running mission, "Ensuite" the others. A mission already `arrived` goes first (the driver is
 * there). Then (BO-15) the rounds of today or before by planned start, each in the order the dispatcher set, then the missions in no
 * round in the order they were offered, then the rounds of a later day.
 */
export function groupMissions(
  missions: readonly Mission[],
  at: Date = new Date(),
): {
  current: Mission | null;
  next: Mission[];
} {
  const running = missions.filter(
    (m) => MISSION_PLACE[m.status] === "list" && MISSION_ACTIVE.includes(m.status),
  );
  // A row saved before the start was sent has none: its round counts as due, from its first offer.
  const roundStart = new Map<string, number>();
  for (const m of running)
    if (m.round)
      roundStart.set(
        m.round.roundId,
        Math.min(
          roundStart.get(m.round.roundId) ?? Infinity,
          Date.parse(m.round.startAt ?? m.offeredAt),
        ),
      );
  const today = tunisDay(at);
  const startOf = (m: Mission) => (m.round ? roundStart.get(m.round.roundId)! : 0);
  const rank = (m: Mission) => {
    if (m.status === "arrived") return 0;
    if (!m.round) return 2;
    return tunisDay(startOf(m)) > today ? 3 : 1;
  };
  const inRounds = (a: Mission, b: Mission) =>
    a.round && b.round
      ? startOf(a) - startOf(b) ||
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
