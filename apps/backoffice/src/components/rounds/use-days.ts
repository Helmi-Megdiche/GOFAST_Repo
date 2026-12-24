"use client";

import { useTranslations } from "next-intl";
import { daysText } from "@/lib/recurring-rounds";

/** "Tous les jours", else the short names of the days. */
export function useDaysText() {
  const t = useTranslations("backoffice.rounds.recurring");
  return (weekdays: readonly number[]) =>
    daysText(weekdays, {
      every: t("everyDay"),
      day: (day) => t(`days.short.${day}` as "days.short.1"),
      separator: t("separator"),
    });
}
