import { CLAIM_REPORT_DELAY_HOURS } from "../order/constants";
import { tunisTimeToUtc } from "../order/slots";

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** R801 is about a damage or a loss: only these two claims state when it was found and have a delay to report. */
export const hasReportDelay = (category: string): boolean =>
  category === "damage" || category === "loss";

/**
 * The finding ("la constatation", R801) as the person who reports it states it, in Tunis time. The hour may be unknown.
 * PROVISIONAL (the cahier does not say how exact it must be): the day is enough.
 */
export type Finding = { foundOn: string; foundTime: string | null };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** An instant of that Tunis day, or null when the text is not a real date. */
function instantOf(date: string, time: string, dayOffset = 0): number | null {
  const [, year, month, day] = (DATE.exec(date) ?? []).map(Number);
  if (year === undefined || month === undefined || day === undefined || !TIME.test(time)) {
    return null;
  }
  const noon = Date.UTC(year, month - 1, day, 12);
  if (new Date(noon).toISOString().slice(0, 10) !== date) return null;
  return tunisTimeToUtc(noon, dayOffset, time);
}

/** Earliest and latest instant the statement can mean; null when it is not a real date or time. */
function rangeOf({ foundOn, foundTime }: Finding): { from: number; to: number } | null {
  const from = instantOf(foundOn, foundTime ?? "00:00");
  const to = foundTime === null ? instantOf(foundOn, "00:00", 1) : from;
  return from === null || to === null ? null : { from, to };
}

export type FindingProblem = "invalid" | "inFuture" | "beforePickup";

/**
 * What is wrong with a stated finding. `earliestMs` is the pickup, or the creation of the order when no pickup is recorded: GOFAST did
 * not have the parcel before. A day with no hour is refused only when the whole day is out of range; a pickup counts from its minute.
 */
export function findingProblem(
  finding: Finding,
  { atMs, earliestMs }: { atMs: number; earliestMs: number },
): FindingProblem | null {
  const range = rangeOf(finding);
  if (range === null) return "invalid";
  if (range.from > atMs) return "inFuture";
  const earliest = Math.floor(earliestMs / MINUTE) * MINUTE;
  // The end of a day is the next midnight, which is not in that day.
  const before = finding.foundTime === null ? range.to <= earliest : range.to < earliest;
  return before ? "beforePickup" : null;
}

export type ReportFacts = {
  category: string;
  /** Null for a claim opened before the date was asked, or moved to this category by staff. */
  finding: Finding | null;
  deliveredAtMs: number | null;
  /** When GOFAST validated the loss of a parcel of the order (R801's finding on our side). Read for a loss only. */
  lossValidatedAtMs: number | null;
};

/**
 * R801: until when a damage or a loss can be reported (epoch ms, included): 48 h "après la livraison ou la constatation". The cahier
 * allows both, so the LATEST of the dates we have counts, for the customer. A day with no hour counts to its end. Null: no such delay
 * (another category), or nothing to count from.
 */
export function claimReportDeadlineMs(facts: ReportFacts): number | null {
  if (!hasReportDelay(facts.category)) return null;
  const starts = [
    facts.finding && (rangeOf(facts.finding)?.to ?? null),
    facts.deliveredAtMs,
    facts.category === "loss" ? facts.lossValidatedAtMs : null,
  ].filter((start) => start !== null);
  return starts.length === 0 ? null : Math.max(...starts) + CLAIM_REPORT_DELAY_HOURS * HOUR;
}
