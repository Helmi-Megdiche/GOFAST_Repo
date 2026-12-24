"use client";

import { useTranslations } from "next-intl";
import { Ltr } from "@fastgo/ui";
import { useDaysText } from "./use-days";

/** "Tous les jours, 9 h 30, 12 colis en moyenne". */
export function RecurringFacts({
  time,
  weekdays,
  average,
}: {
  time: React.ReactNode;
  weekdays: readonly number[];
  average: number | null;
}) {
  const t = useTranslations("backoffice.rounds.recurring");
  const days = useDaysText();
  return (
    <p className="text-sm text-muted">
      {t.rich(average === null ? "facts" : "factsAverage", {
        days: days(weekdays),
        time: () => time,
        count: average ?? 0,
        n: (chunks) => <Ltr>{chunks}</Ltr>,
      })}
    </p>
  );
}
