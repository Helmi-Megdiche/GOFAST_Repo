import { DELIVERY_ATTEMPTS_MAX } from "./constants";
import { tunisTimeToUtc } from "./slots";

/** A failed parcel as the offer reads it: the parcel's failed attempts (R501) and the time of its latest failure. */
export type RecipientFailedParcel = { attempts: number; lastFailureAt: string };

/** An R503 window of the day, in Tunis wall-clock time ("08:00" to "10:00"). The caller passes the table. */
export type RecipientSlotWindow = { start: string; end: string };

/** The settings the rule needs, passed in (PROVISIONAL values: apps/api/src/provisional.ts, reponses-gofast.md R503 and D2). */
export type RecipientSlotSettings = {
  /** R503: hours the recipient has to answer after a failure. */
  answerDelayHours: number;
  /** D2: hours the parcel stays at the depot after its failure. */
  depotKeepingHours: number;
  windows: readonly RecipientSlotWindow[];
  /** R501: a parcel with this many failed attempts has no new try left. Defaults to DELIVERY_ATTEMPTS_MAX. */
  attemptsMax?: number;
};

export type RecipientSlotOfferValue = {
  answerBy: string;
  windows: { startAt: string; endAt: string }[];
};

/**
 * SUI-03, R503 (D3). The offer covers every failed parcel that has a try left. It is open while the LATEST of their failures + the
 * answer delay is ahead of `at`; the windows are those of each Tunis day that start after `at` and end by the EARLIEST failure + the
 * keeping time, earliest first. No covered parcel, a closed offer or no window that fits: null. Pure: no clock, no storage.
 */
export function recipientSlotOffer(
  failed: readonly RecipientFailedParcel[],
  at: number,
  settings: RecipientSlotSettings,
): RecipientSlotOfferValue | null {
  const max = settings.attemptsMax ?? DELIVERY_ATTEMPTS_MAX;
  const times = failed.filter((p) => p.attempts < max).map((p) => Date.parse(p.lastFailureAt));
  if (times.length === 0 || times.some((t) => !Number.isFinite(t))) return null;
  const answerBy = Math.max(...times) + settings.answerDelayHours * 3_600_000;
  if (answerBy <= at) return null;
  const leaves = Math.min(...times) + settings.depotKeepingHours * 3_600_000;
  const days = Math.ceil(settings.depotKeepingHours / 24) + 2;
  const windows: { startAt: string; endAt: string }[] = [];
  for (let d = 0; d <= days; d += 1) {
    for (const w of settings.windows) {
      const start = tunisTimeToUtc(at, d, w.start);
      const end = tunisTimeToUtc(at, d, w.end);
      if (start > at && end <= leaves)
        windows.push({
          startAt: new Date(start).toISOString(),
          endAt: new Date(end).toISOString(),
        });
    }
  }
  windows.sort((a, b) => a.startAt.localeCompare(b.startAt));
  if (windows.length === 0) return null;
  return { answerBy: new Date(answerBy).toISOString(), windows };
}
