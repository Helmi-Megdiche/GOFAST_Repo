"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Field, PageHeader, Select } from "@fastgo/ui";
import { Link, usePathname, useRouter } from "@/i18n/navigation";
import {
  fetchWeeklyControl,
  lastEndedWeek,
  runningWeek,
  weekChoices,
  weekFault,
  type WeeklyControlAnswer,
} from "@/lib/weekly-control";
import { useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { weekDates, weekRange } from "./week-dates";
import { WeeklyControlView } from "./weekly-control-view";

/** R706, T46: management only. No row of the matrix is this narrow, so the role is named; any other role asks the API nothing. */
export function WeeklyControlScreen() {
  return useRole() === "management" ? <WeeklyControl /> : <ForbiddenPage />;
}

function WeeklyControl() {
  const t = useTranslations("backoffice.weeklyControl");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [now] = useState(() => new Date());
  const running = runningWeek(now);
  const week = params.get("week") ?? lastEndedWeek(now);
  const urlFault = weekFault(week, running);
  const { answer, reload } = useRead<WeeklyControlAnswer>(
    (client) =>
      urlFault
        ? Promise.resolve({ status: "badWeek", fault: urlFault })
        : fetchWeeklyControl(client, week),
    `weekly-control:${week}`,
  );
  const fault = urlFault ?? (answer?.status === "badWeek" ? answer.fault : null);
  const control = answer?.status === "ok" ? answer.control : null;

  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (fault) select.current?.focus();
  }, [week, fault]);

  // The week that was just marked: its status card takes the focus and says so once the answer of the re-read is on screen.
  const [marked, setMarked] = useState<string | null>(null);

  // The week whose mark was refused because the page was out of date: read again, the status card takes the focus.
  const [stale, setStale] = useState<string | null>(null);

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const choices = weekChoices(
    running,
    control?.recent_weeks ?? [],
    week,
    control?.required ?? false,
  );
  return (
    <>
      <div className="flex flex-col gap-2">
        <Link
          href="/direction"
          className="self-start text-sm font-medium text-orange-dark underline"
        >
          {t("back")}
        </Link>
        <PageHeader
          title={t("title")}
          subtitle={fault ? undefined : t("subtitle", weekDates(week, locale))}
          actions={
            <Field
              label={t("week")}
              error={fault ? t(`errors.${fault}`) : undefined}
              className="w-[min(32rem,calc(100vw-2rem))]"
            >
              <Select
                ref={select}
                value={fault ? "" : week}
                onChange={(e) => {
                  setMarked(null);
                  setStale(null);
                  router.push(`${pathname}?${new URLSearchParams({ week: e.target.value })}`, {
                    scroll: false,
                  });
                }}
              >
                {fault ? (
                  <option value="" disabled>
                    {t("chooseWeek")}
                  </option>
                ) : null}
                {choices.map((choice) => (
                  <option key={choice.week} value={choice.week}>
                    {t(`options.${choice.state}`, {
                      week: weekRange(choice.week, locale),
                    })}
                  </option>
                ))}
              </Select>
            </Field>
          }
        />
      </div>
      {fault ? null : answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : !control ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <WeeklyControlView
          control={control}
          justMarked={marked === control.week_start}
          stale={stale === control.week_start}
          onStale={() => {
            setStale(control.week_start);
            reload();
          }}
          onMarked={() => {
            setMarked(control.week_start);
            reload();
          }}
        />
      )}
    </>
  );
}
