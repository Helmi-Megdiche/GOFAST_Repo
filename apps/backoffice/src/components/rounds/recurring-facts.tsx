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
  const separator = t("separator");
  return (
    <p className="text-sm text-muted">
      {days(weekdays)}
      {separator}
      {time}
      {average === null ? null : (
        <>
          {separator}
          {t.rich("average", { count: average, n: (chunks) => <Ltr>{chunks}</Ltr> })}
        </>
      )}
    </p>
  );
}
