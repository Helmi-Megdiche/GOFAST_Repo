/**
 * R503 (D3) on the mock only: which windows a recipient may pick after a failed delivery. The API owns the rule
 * (apps/api, packages/domain); this copy exists so the mock answers like the contract describes in `RecipientSlotOffer`.
 * Values are PROVISIONAL (docs/spec/reponses-gofast.md: R503 answer delay 24 h and the five windows, D2 depot keeping 48 h).
 */
export const MOCK_R503 = {
  answerDelayMs: 24 * 3_600_000,
  depotKeepMs: 48 * 3_600_000,
  /** Tunis hours [start, end] of each day's windows. Tunisia is UTC+1 all year. */
  windows: [
    [8, 10],
    [10, 12],
    [12, 14],
    [14, 16],
    [16, 20],
  ] as const,
} as const;

const TUNIS_OFFSET_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type SlotWindow = { startUtc: string; endUtc: string };
export type SlotOffer = { answerByUtc: string; windows: SlotWindow[] };

/**
 * `failuresAt`: epoch ms of the latest failure of each covered parcel (delivery_failed, attempts below the R501 limit).
 * Null when nothing is covered, when the answer time has passed, or when no window fits before the depot limit.
 */
export function computeSlotOffer(failuresAt: number[], now: number): SlotOffer | null {
  if (failuresAt.length === 0) return null;
  const answerBy = Math.max(...failuresAt) + MOCK_R503.answerDelayMs;
  if (answerBy <= now) return null;
  const limit = Math.min(...failuresAt) + MOCK_R503.depotKeepMs;
  const firstTunisDay = Math.floor((now + TUNIS_OFFSET_MS) / DAY_MS) * DAY_MS - TUNIS_OFFSET_MS;
  const windows: SlotWindow[] = [];
  for (let day = firstTunisDay; day < limit; day += DAY_MS) {
    for (const [from, to] of MOCK_R503.windows) {
      const start = day + from * 3_600_000;
      const end = day + to * 3_600_000;
      if (start > now && end <= limit)
        windows.push({
          startUtc: new Date(start).toISOString(),
          endUtc: new Date(end).toISOString(),
        });
    }
  }
  return windows.length === 0 ? null : { answerByUtc: new Date(answerBy).toISOString(), windows };
}
