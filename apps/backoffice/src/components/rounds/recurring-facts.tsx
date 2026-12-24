"use client";

import { useTranslations } from "next-intl";
import { Ltr } from "@fastgo/ui";
import { useDaysText } from "./use-days";

/** "09:30, Tous les jours, 12 colis en moyenne". */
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
      {time}
      {separator}
      {days(weekdays)}
      {average === null ? null : (
        <>
          {separator}
          {t.rich("average", { count: average, n: (chunks) => <Ltr>{chunks}</Ltr> })}
        </>
      )}
    </p>
  );
}
