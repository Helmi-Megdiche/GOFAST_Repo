import type { Mission } from "@/lib/data";
import type { MissionEnd, ParcelState } from "./delivery-sender";
import type { StoredFinished } from "./offline-queue";

/**
 * LIV-06, #480: the state of a parcel of a mission. What the phone knows comes first (memory and queue); the server's `outcome` fills
 * in when the phone says `inTransit`, for example after it lost its memory.
 */
export function parcelStateOf(
  delivery: { parcelState(missionId: string, parcelId: string): ParcelState },
  missionId: string,
  item: Pick<Mission["items"][number], "parcelId" | "outcome">,
): ParcelState {
  const known = delivery.parcelState(missionId, item.parcelId);
  if (known !== "inTransit") return known;
  if (item.outcome === "delivered") return "handedOver";
  return item.outcome === "failed" ? "failed" : "inTransit";
}

/**
 * Where a finished mission leads: AL12 while its cash is to enter, else AL13. Not AL13 when the failure of the last parcel ended it:
 * it says the delivery was made.
 */
export function finishedPath(
  locale: string,
  missionId: string,
  finished: Pick<StoredFinished, "cashMillimes" | "cashEntered" | "failed">,
): string {
  const mission = `/${locale}/missions/${missionId}`;
  if (finished.cashMillimes !== null && !finished.cashEntered) return `${mission}/especes`;
  return finished.failed === "last" ? `/${locale}/missions` : `${mission}/termine`;
}

/** What the sender needs to tell the last parcel of a mission: a parcel the server already settled is not still to do. */
export function missionEndOf(mission: {
  items: Pick<Mission["items"][number], "parcelId" | "outcome">[];
  cashMillimes: number | null;
}): MissionEnd {
  return {
    parcelIds: mission.items.filter((i) => !i.outcome).map((i) => i.parcelId),
    cashMillimes: mission.cashMillimes,
    someFailed: mission.items.some((i) => i.outcome === "failed"),
  };
}
