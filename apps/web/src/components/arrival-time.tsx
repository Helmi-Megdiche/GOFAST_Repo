"use client";

import { useTranslations } from "next-intl";
import { DateTime } from "@/components/money";
import { isTunisToday, isTunisTomorrow } from "@/components/recipient/tunis-day";
import { arrivalOf } from "@/lib/order/arrival";

/**
 * GH-617: the promised time of an order. Its places print it very large, made for "14 h 20": words,
 * or a date with a time, are smaller than that so they fit a phone.
 * With `from`, the driver may come at any time of a window: all of it is said, never its end alone (R503).
 */
export function ArrivalTime({ value, from }: { value: string; from?: string | null }) {
  const t = useTranslations("arrivalTime");
  if (from) {
    return (
      <span className="block text-[max(0.6em,1.25rem)] leading-snug">
        <ArrivalWindow from={from} to={value} />
      </span>
    );
  }
  const arrival = arrivalOf(value);
  if (arrival.kind === "at" && arrival.style === "time") {
    return <DateTime value={value} style="time" />;
  }
  return (
    <span className="block text-[max(0.6em,1.25rem)] leading-snug">
      {arrival.kind === "endOfToday" ? (
        t("today")
      ) : arrival.kind === "endOfDay" ? (
        t.rich("day", { date: () => <DateTime value={arrival.day} style="date" /> })
      ) : (
        <DateTime value={value} style="dateTime" />
      )}
    </span>
  );
}

/** "Demain, de 16 h 00 à 20 h 00": the day of the window, then its two ends. */
function ArrivalWindow({ from, to }: { from: string; to: string }) {
  const t = useTranslations("arrivalTime");
  const day = windowDay(from);
  return t.rich(`window${day}`, windowParts(from, to));
}

/** The end of the message key of a window: today, tomorrow, or another day with its date. */
export const windowDay = (from: string) =>
  isTunisToday(from) ? "" : isTunisTomorrow(from) ? "Tomorrow" : "Day";

export const windowParts = (from: string, to: string) => ({
  date: () => <DateTime value={from} style="date" />,
  start: () => <DateTime value={from} style="time" />,
  end: () => <DateTime value={to} style="time" />,
});
