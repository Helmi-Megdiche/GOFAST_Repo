"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { KpiTile, Ltr } from "@fastgo/ui";
import {
  fetchDriverPerformance,
  floorPercent,
  formatPercent,
  formatStarsAverage,
  type DriverPerformance,
} from "@/lib/drivers";
import { formatNumber } from "@/lib/indicators";
import { DateOnly } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";

/** A13: what the driver did over the last 30 days (BO-11). Read on its own, with its own loading and error. The note is the average rating (ESP-07). */
export function ActivityTiles({ driverId }: { driverId: string }) {
  const t = useTranslations("backoffice.drivers.detail.activity");
  const { answer, reload } = useRead(
    (client) => fetchDriverPerformance(client, driverId),
    `performance:${driverId}`,
    ["mission.status"],
    (_name, data) => data.status === "finished",
  );
  // The API refuses: no tiles at all, rather than a retry that cannot work.
  if (answer?.status === "forbidden") return null;
  return (
    <div data-testid="driver-activity" className="@container flex flex-col gap-2">
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <Tiles figures={answer.data} />
      )}
    </div>
  );
}

function Tiles({ figures }: { figures: DriverPerformance }) {
  const t = useTranslations("backoffice.drivers.detail.activity");
  const locale = useLocale() as Locale;
  const count = (value: number) => <Ltr>{formatNumber(value, locale)}</Ltr>;
  const rate = (part: number, total: number) => {
    const percent = floorPercent(part, total);
    return percent === null ? "–" : <Ltr>{formatPercent(percent, locale)}</Ltr>;
  };
  const { ratings, stars_total: starsTotal } = figures;
  const average = formatStarsAverage(starsTotal, ratings, locale);
  const { missions, succeeded, deliveries_timed: timed, deliveries_on_time: onTime } = figures;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <KpiTile label={t("missions")} value={count(missions)} detail={t("missionsDetail")} />
        <KpiTile
          label={t("success")}
          value={rate(succeeded, missions)}
          detail={
            missions > 0
              ? t.rich("successDetail", {
                  count: succeeded,
                  succeeded: () => count(succeeded),
                  total: () => count(missions),
                })
              : t("noMission")
          }
        />
        <KpiTile
          label={t("onTime")}
          value={rate(onTime, timed)}
          detail={
            timed > 0
              ? t.rich("onTimeDetail", {
                  count: onTime,
                  onTime: () => count(onTime),
                  total: () => count(timed),
                })
              : t("noTimed")
          }
        />
        <KpiTile
          label={t("rating")}
          value={average === null ? "–" : <Ltr>{average} / 5</Ltr>}
          detail={
            average === null
              ? t("noRating")
              : t.rich("ratingDetail", { count: ratings, n: () => count(ratings) })
          }
        />
      </div>
      <p className="text-2xs text-muted">
        {t.rich("period", {
          from: () => <DateOnly value={figures.from} />,
          to: () => <DateOnly value={figures.to} />,
        })}
      </p>
    </>
  );
}
