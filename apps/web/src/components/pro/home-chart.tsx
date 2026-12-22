"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Ltr, cn } from "@fastgo/ui";
import { chartScale, dayInstant } from "@/lib/data/merchant-math";
import type { MerchantDashboard } from "@/lib/data/merchant-money";

/**
 * Deliveries of the last 14 days: plain boxes, no library. The row follows the page direction, so
 * the oldest day is at the start. The picture is hidden from assistive technology, which reads the
 * table below it.
 */
export function DeliveriesChart({ days }: { days: MerchantDashboard["deliveries_by_day"] }) {
  const t = useTranslations("merchantHome");
  const locale = useLocale() as Locale;
  const { top, best } = chartScale(days.map((day) => day.delivered));
  return (
    <>
      <div aria-hidden="true" data-chart className="flex gap-2 pt-4">
        <div className="relative h-36 w-7 shrink-0 text-2xs text-muted">
          {[top, top / 2, 0].map((tick) => (
            <span
              key={tick}
              className="absolute end-0 translate-y-1/2"
              style={{ bottom: `${(tick / top) * 100}%` }}
            >
              <Ltr>{tick}</Ltr>
            </span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative flex h-36 items-end gap-1 border-b border-line sm:gap-2">
            <span className="absolute inset-x-0 top-0 border-t border-row-line" />
            <span className="absolute inset-x-0 top-1/2 border-t border-row-line" />
            {days.map((day, index) => (
              <div
                key={day.date}
                className="relative flex h-full min-w-0 flex-1 items-end justify-center"
              >
                <div
                  className={cn(
                    "relative w-full max-w-7 rounded-t-sm",
                    index === best ? "bg-orange" : "bg-inverse",
                  )}
                  style={{ height: `${(day.delivered / top) * 100}%` }}
                >
                  {index === best ? (
                    <span className="absolute inset-x-0 bottom-full flex justify-center text-2xs font-semibold text-ink">
                      <Ltr>{day.delivered}</Ltr>
                    </span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
          <div className="flex gap-1 pt-1 text-2xs text-muted sm:gap-2">
            {days.map((day) => (
              <span key={day.date} className="flex min-w-0 flex-1 justify-center">
                <Ltr>{Number(day.date.slice(8))}</Ltr>
              </span>
            ))}
          </div>
        </div>
      </div>
      {/* A table ignores the width of sr-only, so the wrapper carries it. */}
      <div className="sr-only">
        <table>
          <caption>{t("chartTitle")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("chartDay")}</th>
              <th scope="col">{t("chartCount")}</th>
            </tr>
          </thead>
          <tbody>
            {days.map((day) => (
              <tr key={day.date}>
                <th scope="row">{formatDate(dayInstant(day.date), locale)}</th>
                <td>{day.delivered}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
