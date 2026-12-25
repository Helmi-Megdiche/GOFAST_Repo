"use client";

import { useTranslations } from "next-intl";
import { DateTime } from "@/components/money";
import { arrivalOf } from "@/lib/order/arrival";

/**
 * GH-617: the promised time of an order. Its places print it very large, made for "14 h 20": words,
 * or a date with a time, are smaller than that so they fit a phone.
 */
export function ArrivalTime({ value }: { value: string }) {
  const t = useTranslations("arrivalTime");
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
