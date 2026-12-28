import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Badge, Button, Icon, Ltr } from "@fastgo/ui";
import { BackHeader, Loaded } from "@/components/activity-parts";
import { useSession } from "@/components/require-session";
import { Time } from "@/components/format";
import { apart } from "@/lib/apart";
import { formatDay, formatTimeOfDay } from "@/lib/calendar";
import { activityPort, type Planning, type PlanningDay } from "@/lib/data";
import { clearSaved, saveSettled, wasSaved } from "@/lib/planning-saved";
import { useActivity } from "@/lib/use-activity";
import { zoneName } from "./history-day";

/** AL19 (LIV-11): the next 14 days, today first. */
export function PlanningScreen() {
  const t = useTranslations("driverApp.planning");
  const locale = useLocale() as Locale;
  const { driverId } = useSession();
  const { load, reload } = useActivity("planning", () =>
    saveSettled().then(() => activityPort().planning()),
  );
  // Set by the unavailability screen just before it comes back here; shown once.
  const [saved] = useState(() => wasSaved(driverId));
  const confirmation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!saved) return;
    clearSaved();
    confirmation.current?.focus();
  }, [saved]);

  return (
    <div className="flex flex-1 flex-col">
      <BackHeader to={`/${locale}/historique`}>{t("title")}</BackHeader>
      {saved ? (
        <div ref={confirmation} tabIndex={-1} className="px-4 pt-4">
          <Alert tone="success" className="text-start">
            {t("saved")}
          </Alert>
        </div>
      ) : null}
      <Loaded load={load} reload={reload}>
        {(planning) => <Days planning={planning} />}
      </Loaded>
    </div>
  );
}

function Days({ planning }: { planning: Planning }) {
  const t = useTranslations("driverApp.planning");
  const locale = useLocale() as Locale;
  const today = planning.days[0]?.day;
  // Nothing written by staff: one message instead of 14 equal rows; a round or an unavailable day still shows.
  const unwritten = planning.days.every((d) => d.shift === null && d.state !== "leave");
  const rows = unwritten
    ? planning.days.filter((d) => d.unavailable || d.rounds.length > 0)
    : planning.days;
  return (
    <div className="flex flex-col gap-4 pb-4">
      {unwritten ? <p className="px-4 pt-4 text-center text-muted">{t("noHours")}</p> : null}
      {rows.length === 0 ? null : (
        <ul aria-label={t("daysLabel")} className="mt-2 divide-y divide-line bg-surface">
          {rows.map((day) => (
            <Row key={day.day} day={day} isToday={day.day === today} unwritten={unwritten} />
          ))}
        </ul>
      )}
      <div className="px-4">
        <Button
          as={Link}
          to={`/${locale}/planning/indisponibilite`}
          variant="secondary"
          size="lg"
          fullWidth
        >
          {t("declare")}
        </Button>
      </div>
    </div>
  );
}

function Row({
  day,
  isToday,
  unwritten,
}: {
  day: PlanningDay;
  isToday: boolean;
  unwritten: boolean;
}) {
  const t = useTranslations("driverApp.planning");
  const locale = useLocale() as Locale;
  return (
    <li className="flex items-center gap-3 px-4 py-3" data-day={day.day}>
      <span className="flex size-10 flex-none items-center justify-center rounded-full bg-fill">
        <Icon name="cal" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">{formatDay(day.day, locale)}</span>
        <State day={day} unwritten={unwritten} />
        {day.rounds.map((round) => (
          <span key={round.id} className="text-sm text-muted">
            {t.rich("round", {
              name: apart(round.name),
              count: round.stopCount,
              n: () => <Ltr>{String(round.stopCount)}</Ltr>,
              time: () => <Time value={round.startAt} />,
            })}
          </span>
        ))}
      </span>
      <span className="flex flex-none flex-col items-end gap-1">
        {isToday ? <Badge tone="info">{t("today")}</Badge> : null}
        {day.state === "unavailable" ? <Badge tone="warning">{t("unavailable")}</Badge> : null}
      </span>
    </li>
  );
}

function State({ day, unwritten }: { day: PlanningDay; unwritten: boolean }) {
  const t = useTranslations("driverApp.planning");
  const locale = useLocale() as Locale;
  // The badge says it.
  if (day.state === "unavailable") return null;
  if (day.state === "unplanned" && unwritten) return null;
  if (day.state !== "working" || day.shift === null)
    return (
      <span className="text-sm text-muted">
        {t(day.state === "off" ? "off" : day.state === "leave" ? "leave" : "unplanned")}
      </span>
    );
  const { startTime, endTime, zones } = day.shift;
  const tags = {
    from: () => <Ltr>{formatTimeOfDay(startTime, locale)}</Ltr>,
    to: () => <Ltr>{formatTimeOfDay(endTime, locale)}</Ltr>,
  };
  return (
    <span className="text-sm text-muted">
      {zones.length === 0
        ? t.rich("hours", tags)
        : t.rich("hoursZones", {
            ...tags,
            zones: new Intl.ListFormat(locale).format(zones.map((z) => zoneName(z, locale))),
          })}
    </span>
  );
}
