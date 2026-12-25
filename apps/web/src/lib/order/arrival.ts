import { formatDate } from "@fastgo/i18n";
import { isTunisToday, whenStyle } from "@/components/recipient/tunis-day";

export type Arrival =
  | { kind: "endOfToday" }
  | { kind: "endOfDay"; day: string }
  | { kind: "at"; style: "time" | "dateTime" };

/**
 * GH-617: how to say a promised time. Exactly midnight in Tunis is Standard's "by the end of the
 * day before" (`day` is that day's last instant), never "00 h 00". Any other instant is a time.
 */
export function arrivalOf(iso: string, now: number = Date.now()): Arrival {
  const at = Date.parse(iso);
  if (at % 60_000 !== 0 || formatDate(at, "en", "time") !== "00:00") {
    return { kind: "at", style: whenStyle(iso, now) };
  }
  const day = new Date(at - 1).toISOString();
  return isTunisToday(day, now) ? { kind: "endOfToday" } : { kind: "endOfDay", day };
}
