import { useFormatter, useTranslations } from "next-intl";
import { Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { chartMax, tunisHour, type Dashboard } from "@/lib/dashboard";
import { DateTime } from "../format";

type Hours = NonNullable<Dashboard["by_hour"]>;

const hh = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

/**
 * Orders per Tunis hour, today against the same weekday last week. Bars use the tokens; future hours (null) have no bar.
 * The plot has a fixed height and real text, so neither changes with the width. It is hidden from assistive technology: the table
 * under "Voir les chiffres" carries the same numbers. Time runs left to right in every language (a time axis), so it is `dir="ltr"`.
 * The Tunis hour of the read (`at`) has its column marked, and is said in words above the plot, in each language's time format.
 */
export function HoursChart({ hours, at }: { hours: Hours; at: string }) {
  const now = tunisHour(at);
  // Tunis is a whole number of hours from UTC, so the start of the UTC hour is the start of its hour.
  const start = new Date(Math.floor(Date.parse(at) / 3_600_000) * 3_600_000).toISOString();
  const t = useTranslations("backoffice.dashboard.hours");
  const format = useFormatter();
  const max = chartMax(hours);
  const pct = (n: number) => `${(n / max) * 100}%`;
  return (
    <Card as="section" aria-labelledby="hours-title" className="flex grow flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="hours-title" className="text-h4">
          {t("title")}
        </h2>
        <p className="flex flex-wrap gap-4 text-xs text-muted">
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="size-2.5 rounded-sm bg-orange" />
            {t("today")}
          </span>
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="size-2.5 rounded-sm bg-bar-past" />
            {t("lastWeek")}
          </span>
        </p>
      </div>
      <p className="text-sm font-medium">
        {t.rich("now", { time: () => <DateTime value={start} style="time" /> })}
      </p>
      <div dir="ltr" aria-hidden="true" data-testid="hours-plot" className="flex flex-col gap-1">
        <div className="flex h-40 items-end gap-px">
          {hours.map((h) => (
            <div
              key={h.hour}
              data-now={h.hour === now || undefined}
              className={`flex h-full min-w-0 flex-1 items-end gap-px ${
                h.hour === now ? "bg-fill outline-1 outline-dashed outline-ink" : ""
              }`}
            >
              <div
                className="min-w-0 flex-1 bg-bar-past"
                style={{ height: h.last_week === null ? 0 : pct(h.last_week) }}
              />
              <div
                className="min-w-0 flex-1 bg-orange"
                style={{ height: h.current === null ? 0 : pct(h.current) }}
              />
            </div>
          ))}
        </div>
        <div className="flex gap-px text-xs text-muted">
          {hours.map((h) => (
            <div key={h.hour} className="relative h-4 min-w-0 flex-1">
              {h.hour % 4 === 0 ? (
                <span className="absolute start-0 whitespace-nowrap">{hh(h.hour)}</span>
              ) : null}
            </div>
          ))}
        </div>
      </div>
      <details>
        <summary className="cursor-pointer text-sm font-medium text-orange-dark underline">
          {t("table")}
        </summary>
        <div className="pt-3">
          <Table label={t("chart")} caption={t("chart")}>
            <THead>
              <Tr>
                <Th>{t("hour")}</Th>
                <Th alignEnd>{t("today")}</Th>
                <Th alignEnd>{t("lastWeek")}</Th>
              </Tr>
            </THead>
            <TBody>
              {hours.map((h) => (
                <Tr key={h.hour}>
                  <Td>
                    <Ltr>{hh(h.hour)}</Ltr>
                    {h.hour === now ? <span className="font-semibold"> {t("nowRow")}</span> : null}
                  </Td>
                  <Td alignEnd>
                    {h.current === null ? t("future") : <Ltr>{format.number(h.current)}</Ltr>}
                  </Td>
                  <Td alignEnd>
                    {h.last_week === null ? t("future") : <Ltr>{format.number(h.last_week)}</Ltr>}
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </div>
      </details>
    </Card>
  );
}
