"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Field, PageHeader, Select } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import { todayTunis } from "@/lib/dates";
import { fetchIndicators, monthChoices, monthFault, type IndicatorsAnswer } from "@/lib/indicators";
import { useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { WeeklyControlBanner } from "../weekly-control/banner";
import { IndicatorsView } from "./indicators-view";
import { monthName, monthTitle } from "./month-name";

/** A30 (GES-04, DR02, R708): the indicators of the month named in the address. */
export function IndicatorsScreen() {
  const t = useTranslations("backoffice.indicators");
  const nav = useTranslations("backoffice.nav.items");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const role = useRole();
  const [today] = useState(() => todayTunis());
  const current = today.slice(0, 7);
  const month = params.get("month") ?? current;
  const urlFault = monthFault(month, current);
  const { answer, reload } = useRead<IndicatorsAnswer>(
    (client) =>
      urlFault
        ? Promise.resolve({ status: "badMonth", fault: urlFault })
        : fetchIndicators(client, month),
    `indicators:${month}`,
  );
  const fault = urlFault ?? (answer?.status === "badMonth" ? answer.fault : null);

  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (fault) select.current?.focus();
  }, [month, fault]);

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader
        title={nav("direction")}
        subtitle={
          fault
            ? undefined
            : t(month === current ? "subtitleRunning" : "subtitle", {
                month: monthName(month, locale),
              })
        }
        actions={
          <Field
            label={t("month")}
            error={fault ? t(`errors.${fault}`) : undefined}
            className="w-56"
          >
            <Select
              ref={select}
              value={fault ? "" : month}
              onChange={(e) =>
                router.push(`${pathname}?${new URLSearchParams({ month: e.target.value })}`, {
                  scroll: false,
                })
              }
            >
              {fault ? (
                <option value="" disabled>
                  {t("chooseMonth")}
                </option>
              ) : null}
              {monthChoices(current, month).map((choice) => (
                <option key={choice} value={choice}>
                  {monthTitle(choice, locale)}
                </option>
              ))}
            </Select>
          </Field>
        }
      />
      {role === "management" ? <WeeklyControlBanner /> : null}
      {fault ? null : answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <IndicatorsView indicators={answer.indicators} today={today} />
      )}
    </>
  );
}
