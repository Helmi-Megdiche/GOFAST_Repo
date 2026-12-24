import { Link, useParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Badge, Ltr } from "@fastgo/ui";
import { BackHeader, CARD, Loaded } from "@/components/activity-parts";
import { Time } from "@/components/format";
import { formatDay, isDay } from "@/lib/calendar";
import { activityPort, type HistoryDay, type PlanningZone } from "@/lib/data";
import { useActivity } from "@/lib/use-activity";

export const zoneName = (zone: PlanningZone, locale: Locale) =>
  locale === "ar" ? zone.nameAr : locale === "en" ? zone.nameEn : zone.name;

/** `historique/:day` (LIV-11): the finished missions of one day, newest first. No customer name, phone or street. */
export function HistoryDayScreen() {
  const t = useTranslations("driverApp.history");
  const locale = useLocale() as Locale;
  const { day = "" } = useParams();
  const valid = isDay(day);
  const { load, reload } = useActivity(`day:${day}`, async () =>
    valid ? activityPort().historyDay(day) : { ok: false, reason: "outOfRange" },
  );
  const back = valid ? `/${locale}/historique?mois=${day.slice(0, 7)}` : `/${locale}/historique`;

  return (
    <div className="flex flex-1 flex-col">
      <BackHeader to={back}>{valid ? formatDay(day, locale) : t("title")}</BackHeader>
      {load.status === "error" && load.reason === "outOfRange" ? (
        <div className="flex flex-col gap-4 px-4 py-6">
          <Alert tone="error" className="text-start">
            {t("dayUnknown")}
          </Alert>
          <Link
            to={`/${locale}/historique`}
            className="inline-flex min-h-11 items-center text-sm font-semibold text-ink underline"
          >
            {t("backToHistory")}
          </Link>
        </div>
      ) : (
        <Loaded load={load} reload={reload}>
          {(value) => <Missions day={value} />}
        </Loaded>
      )}
    </div>
  );
}

function Missions({ day }: { day: HistoryDay }) {
  const t = useTranslations("driverApp.history");
  const locale = useLocale() as Locale;
  if (day.items.length === 0)
    return <p className="px-4 py-8 text-center text-muted">{t("dayEmpty")}</p>;
  return (
    <ul aria-label={t("missionsLabel")} className={`${CARD} m-4 divide-y divide-line`}>
      {day.items.map((mission) => (
        <li key={mission.missionId} className="flex items-center gap-3 px-4 py-3">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <Ltr className="self-start font-mono text-sm font-medium">{mission.trackingCode}</Ltr>
            <span className="flex flex-wrap items-center gap-x-3 text-xs text-muted">
              <span>{t(mission.kind)}</span>
              {mission.zone === null ? null : <span>{zoneName(mission.zone, locale)}</span>}
              <Time value={mission.doneAt} />
            </span>
          </span>
          <Badge
            tone={mission.succeeded ? "success" : "danger"}
            icon={mission.succeeded ? "check" : "x"}
          >
            {t(mission.succeeded ? "succeeded" : "failed")}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
