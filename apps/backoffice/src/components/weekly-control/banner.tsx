"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  fetchWeeklyControl,
  lastEndedWeek,
  weeksToCheck,
  type WeeklyControlAnswer,
} from "@/lib/weekly-control";
import { ltrNumber } from "../format";
import { useRead } from "../orders/use-read";

const PAGE = "/direction/controle-hebdomadaire";

/**
 * T46, on A30, for management only: how Direction receives its control. It reads on its own, so the indicators never wait for it; while
 * it reads, or when it fails, the quiet link is there.
 */
export function WeeklyControlBanner() {
  const t = useTranslations("backoffice.weeklyControl.banner");
  const [week] = useState(() => lastEndedWeek());
  const { answer } = useRead<WeeklyControlAnswer>(
    (client) => fetchWeeklyControl(client, week),
    `weekly-control-banner:${week}`,
  );
  const control = answer?.status === "ok" ? answer.control : null;
  const waiting = control?.required ? weeksToCheck(control.recent_weeks) : null;
  if (waiting?.oldest)
    return (
      <Alert tone="warning">
        <span className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <span>{t("text")}</span>
          <Link href={`${PAGE}?week=${waiting.oldest}`} className="font-semibold underline">
            {t.rich("toCheck", { count: waiting.count, n: ltrNumber })}
          </Link>
        </span>
      </Alert>
    );
  return (
    <Link href={PAGE} className="self-start text-sm font-medium text-orange-dark underline">
      {t("link")}
    </Link>
  );
}
