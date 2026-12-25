import type { Mission } from "@/lib/data";
import type { QueueItem } from "./offline-queue";

/**
 * LIV-10: the mission as the screens see it, ahead of the server. `kept`: the actions that wait to be sent and that no screen is still
 * waiting for. `moved`: what the server answered since the list was read. A kept or answered arrival makes an accepted mission
 * `arrived`; a pickup or a failed pickup makes it `finished`. A refused action is in neither: the server's status shows again.
 */
export function missionView(
  missions: Mission[],
  kept: QueueItem[],
  moved: Record<string, "arrived" | "ended">,
): Mission[] {
  return missions.map((mission) => {
    if (mission.status !== "accepted" && mission.status !== "arrived") return mission;
    const has = (...kinds: QueueItem["kind"][]) =>
      kept.some((i) => i.missionId === mission.id && kinds.includes(i.kind));
    const status =
      moved[mission.id] === "ended" || has("pickup", "pickupFailure")
        ? "finished"
        : moved[mission.id] === "arrived" || has("arrival")
          ? "arrived"
          : mission.status;
    return status === mission.status ? mission : { ...mission, status };
  });
}
