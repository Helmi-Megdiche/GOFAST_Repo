import { recipientSlotOffer } from "@fastgo/domain";
import { MOCK_DELIVERY_ATTEMPTS_MAX } from "./mock-rules";

/**
 * R503 (D3) on the mock only: which windows a recipient may pick after a failed delivery. The rule is the domain's
 * `recipientSlotOffer` (the one the API uses); this file only holds the settings the mock passes it.
 * Values are PROVISIONAL (docs/spec/reponses-gofast.md: R503 answer delay 24 h and the five windows, D2 depot keeping 48 h).
 */
export const MOCK_R503 = {
  answerDelayHours: 24,
  depotKeepingHours: 48,
  attemptsMax: MOCK_DELIVERY_ATTEMPTS_MAX,
  windows: [
    { start: "08:00", end: "10:00" },
    { start: "10:00", end: "12:00" },
    { start: "12:00", end: "14:00" },
    { start: "14:00", end: "16:00" },
    { start: "16:00", end: "20:00" },
  ],
} as const;

export type SlotWindow = { startUtc: string; endUtc: string };
export type SlotOffer = { answerByUtc: string; windows: SlotWindow[] };

/**
 * `failuresAt`: epoch ms of the latest failure of each covered parcel (delivery_failed, attempts below the R501 limit).
 * Null when nothing is covered, when the answer time has passed, or when no window fits before the depot limit.
 */
export function computeSlotOffer(failuresAt: number[], now: number): SlotOffer | null {
  const offer = recipientSlotOffer(
    failuresAt.map((t) => ({ attempts: 0, lastFailureAt: new Date(t).toISOString() })),
    now,
    MOCK_R503,
  );
  return offer
    ? {
        answerByUtc: offer.answerBy,
        windows: offer.windows.map((w) => ({ startUtc: w.startAt, endUtc: w.endAt })),
      }
    : null;
}
