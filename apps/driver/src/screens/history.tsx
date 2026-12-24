import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { floorPercent, floorStarsAverage } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Button, Icon, Ltr, Select } from "@fastgo/ui";
import { CARD, Loaded } from "@/components/activity-parts";
import {
  addDays,
  formatDay,
  formatMonth,
  formatOneDecimal,
  formatPercentText,
  isMonth,
  monthsBetween,
  tunisDay,
} from "@/lib/calendar";
import { activityPort, type DriverHistory } from "@/lib/data";
import { serverClock } from "@/lib/server-clock";
import { useActivity } from "@/lib/use-activity";

/**
 * AL18 (LIV-11) without money: the week (or the month) on the dark block, the note and the on-time rate of the month, then its days.
 * The pay rule is not decided (XA12): the big line of the block and the end of each day row are where amounts will go.
 */
export function HistoryScreen() {
  const t = useTranslations("driverApp.history");
  const locale = useLocale() as Locale;
  const [params, setParams] = useSearchParams();
  const asked = params.get("mois");
  const month = asked !== null && isMonth(asked) ? asked : undefined;
  const { load, reload } = useActivity(`history:${month ?? ""}`, async () => {
    const result = await activityPort().history(month);
    // A month out of the history (an old link): the current one instead.
    if (!result.ok && result.reason === "outOfRange" && month !== undefined)
      setParams({}, { replace: true });
    return result;
  });

  // The bounds of the month list are kept while another month is read, so the select stays (and keeps the focus).
  const [range, setRange] = useState<{ first: string; last: string } | null>(null);
  if (
    load.status === "ok" &&
    (range?.first !== load.value.firstMonth || range.last !== load.value.lastMonth)
  )
    setRange({ first: load.value.firstMonth, last: load.value.lastMonth });

  return (
    <div className="flex flex-1 flex-col">
      <header className="flex min-h-16 flex-wrap items-center justify-between gap-2 bg-surface px-4 py-2">
        <h1 className="text-xl font-semibold">{t("title")}</h1>
        {range === null ? null : (
          <div className="w-36 flex-none [&_select]:rounded-full [&_select]:text-sm">
            <Select
              aria-label={t("monthLabel")}
              value={month ?? range.last}
              onChange={(event) => {
                const value = event.target.value;
                setParams(value === range.last ? {} : { mois: value }, { replace: true });
              }}
            >
              {monthsBetween(range.first, range.last).map((value) => (
                <option key={value} value={value}>
                  {formatMonth(value, locale, "short")}
                </option>
              ))}
            </Select>
          </div>
        )}
      </header>
      <Loaded load={load} reload={reload}>
        {(history) => <Month history={history} />}
      </Loaded>
    </div>
  );
}

function Month({ history }: { history: DriverHistory }) {
  const t = useTranslations("driverApp.history");
  const locale = useLocale() as Locale;
  const { week } = history;
  const hero = week ?? history;
  const success = floorPercent(hero.succeeded, hero.missions);
  const average = floorStarsAverage(history.starsTotal, history.ratings);
  const onTime = floorPercent(history.deliveriesOnTime, history.deliveriesTimed);
  const today = tunisDay(serverClock.nowMs());
  const dayName = (day: string) =>
    day === today
      ? t("today")
      : day === addDays(today, -1)
        ? t("yesterday")
        : formatDay(day, locale);
  const number = (value: number) => () => <Ltr>{String(value)}</Ltr>;

  return (
    <div className="flex flex-col gap-3 px-4 py-4">
      <section className="flex flex-col gap-1 rounded-2xl border border-inverse-line bg-inverse p-4 text-on-inverse">
        <h2 className="text-sm text-on-inverse-muted">
          {week === null ? formatMonth(history.month, locale) : t("week")}
        </h2>
        <p className="font-display text-2xl font-bold">
          {t.rich("courses", { count: hero.missions, n: number(hero.missions) })}
        </p>
        {success === null ? null : (
          <p className="text-sm text-on-inverse-muted">
            {t.rich("success", {
              percent: () => <Ltr>{formatPercentText(success, locale)}</Ltr>,
            })}
          </p>
        )}
      </section>

      <h2 className="pt-1 text-sm font-semibold text-muted">
        {t("monthHeading", { month: formatMonth(history.month, locale) })}
      </h2>
      <dl className="grid grid-cols-2 gap-2">
        <Tile label={t("rating")} none={average === null ? t("noRating") : null}>
          {average === null
            ? null
            : t.rich("ratingValue", {
                value: () => <Ltr>{`${formatOneDecimal(average, locale)} / 5`}</Ltr>,
              })}
        </Tile>
        <Tile label={t("onTime")} none={onTime === null ? t("noTimed") : null}>
          {onTime === null ? null : <Ltr>{formatPercentText(onTime, locale)}</Ltr>}
        </Tile>
      </dl>

      {history.days.length === 0 ? (
        <p className={`${CARD} p-4 text-center text-muted`}>{t("empty")}</p>
      ) : (
        <ul aria-label={t("daysLabel")} className={`${CARD} divide-y divide-line overflow-hidden`}>
          {history.days.map((day) => {
            const failed = day.missions - day.succeeded;
            return (
              <li key={day.day}>
                <Link
                  to={`/${locale}/historique/${day.day}`}
                  className="flex min-h-16 items-center gap-3 px-4 py-2.5 text-ink no-underline"
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="font-medium">{dayName(day.day)}</span>
                    <span className="flex flex-wrap gap-x-3 text-xs text-muted">
                      <span>
                        {t.rich("courses", { count: day.missions, n: number(day.missions) })}
                      </span>
                      {failed > 0 ? (
                        <span>
                          {t.rich("daySucceeded", {
                            count: day.succeeded,
                            n: number(day.succeeded),
                          })}
                        </span>
                      ) : null}
                    </span>
                  </span>
                  <Icon name="cr" className="flex-none text-muted" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}

      <Button as={Link} to={`/${locale}/planning`} variant="secondary" size="lg" fullWidth>
        <Icon name="cal" />
        {t("planning")}
      </Button>
    </div>
  );
}

/** One figure of the month. Without one, a dash with a text that says why for a screen reader. */
function Tile({
  label,
  none,
  children,
}: {
  label: string;
  none: string | null;
  children: React.ReactNode;
}) {
  return (
    <div className={`${CARD} flex flex-col gap-1 p-4`}>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="text-xl font-bold">
        {none === null ? (
          children
        ) : (
          <>
            <span aria-hidden="true">–</span>
            <span className="sr-only">{none}</span>
          </>
        )}
      </dd>
    </div>
  );
}
