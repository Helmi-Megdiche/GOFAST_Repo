import { useTranslations } from "next-intl";
import { Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { chartMax, type Dashboard } from "@/lib/dashboard";

type Hours = NonNullable<Dashboard["by_hour"]>;

const W = 480;
const H = 160;
const SLOT = W / 24;
const hh = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

/**
 * Orders per Tunis hour, today against the same weekday last week. Bars use the tokens (fill classes); future hours (null) have no bar.
 * The chart is hidden from assistive technology: the table under "Voir les chiffres" carries the same numbers. Time runs left to right
 * in every language (a time axis), so the figure is `dir="ltr"`.
 */
export function HoursChart({ hours }: { hours: Hours }) {
  const t = useTranslations("backoffice.dashboard.hours");
  const max = chartMax(hours);
  const bar = (n: number) => (n / max) * H;
  return (
    <Card as="section" aria-labelledby="hours-title" className="flex flex-col gap-3">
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
            <span aria-hidden className="size-2.5 rounded-sm bg-line" />
            {t("lastWeek")}
          </span>
        </p>
      </div>
      <div dir="ltr">
        <svg
          viewBox={`0 0 ${W} ${H + 18}`}
          aria-hidden="true"
          focusable="false"
          className="h-auto w-full"
        >
          {hours.map((h) => {
            const x = h.hour * SLOT;
            return (
              <g key={h.hour}>
                {h.last_week !== null && (
                  <rect
                    x={x + 1}
                    y={H - bar(h.last_week)}
                    width={SLOT / 2 - 1}
                    height={bar(h.last_week)}
                    className="fill-line"
                  />
                )}
                {h.current !== null && (
                  <rect
                    x={x + SLOT / 2}
                    y={H - bar(h.current)}
                    width={SLOT / 2 - 1}
                    height={bar(h.current)}
                    className="fill-orange"
                  />
                )}
                {h.hour % 4 === 0 && (
                  <text x={x + 1} y={H + 13} className="fill-muted text-[9px]">
                    {hh(h.hour)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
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
                  </Td>
                  <Td alignEnd>{h.current === null ? "–" : <Ltr>{h.current}</Ltr>}</Td>
                  <Td alignEnd>{h.last_week === null ? "–" : <Ltr>{h.last_week}</Ltr>}</Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </div>
      </details>
    </Card>
  );
}
