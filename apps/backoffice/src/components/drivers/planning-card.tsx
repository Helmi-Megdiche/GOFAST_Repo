"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Badge, Button, Card, Icon, Ltr } from "@fastgo/ui";
import { fetchDriverPlanning, zoneParts, type Zone } from "@/lib/drivers";
import { sameId } from "@/lib/live";
import {
  notableDays,
  weekOf,
  weekdayOf,
  type DriverPlanning,
  type PlanningDay,
  timeOfDay,
} from "@/lib/planning";
import { DateOnly, DateTime, Name, Names } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { HoursDialog } from "./hours-dialog";

/**
 * A13 (LIV-11, DR19): the weekly hours of a driver and, of the next 14 days, those the driver cannot work or has a round. Read on its own,
 * with its own loading, error and retry. A new alert that this driver cannot work (R302) reads it again. `zones` is null until the page has
 * read them: the hours then show without zone names and cannot be edited.
 */
export function PlanningCard({
  driverId,
  profileZones,
  zones,
  canEdit,
  onAccessClosed,
}: {
  driverId: string;
  profileZones: string[];
  zones: Zone[] | null;
  canEdit: boolean;
  onAccessClosed: () => void;
}) {
  const t = useTranslations("backoffice.drivers.detail.planning");
  const { answer, reload, refresh } = useRead(
    (client) => fetchDriverPlanning(client, driverId),
    `planning:${driverId}`,
    ["alert.created"],
    (_name, data) => data.kind === "driverUnavailable" && sameId(data.driver_id, driverId),
  );
  // What a save answered, shown until a later read replaces the answer it was written over.
  const [written, setWritten] = useState<{ over: object; data: DriverPlanning } | null>(null);
  const [editing, setEditing] = useState(false);
  if (answer?.status === "forbidden") return null;
  const planning =
    answer?.status === "ok" ? (written?.over === answer ? written.data : answer.data) : null;
  return (
    <Card as="section" aria-labelledby="planning-title" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="planning-title" className="text-h4">
          {t("title")}
        </h2>
        {canEdit && planning && zones ? (
          <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
            <Icon name="edit" size="sm" />
            {t("edit")}
          </Button>
        ) : null}
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : planning === null ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <>
          <Week planning={planning} zones={zones} />
          <Coming days={notableDays(planning.days)} />
        </>
      )}
      {editing && planning && zones ? (
        <HoursDialog
          driverId={driverId}
          shifts={planning.shifts}
          profileZones={profileZones}
          zones={zones}
          onSaved={(data) => {
            if (answer) setWritten({ over: answer, data });
            setEditing(false);
            refresh();
          }}
          onAccessClosed={onAccessClosed}
          onClose={(stale) => {
            setEditing(false);
            if (stale) refresh();
          }}
        />
      ) : null}
    </Card>
  );
}

function Week({ planning, zones }: { planning: DriverPlanning; zones: Zone[] | null }) {
  const t = useTranslations("backoffice.drivers.detail.planning");
  const weekdays = useTranslations("backoffice.rounds.recurring.days.long");
  const zoneText = useTranslations("backoffice.drivers.zone");
  const list = useTranslations("backoffice.drivers.list");
  const locale = useLocale() as Locale;
  if (planning.shifts.length === 0) return <p className="text-muted">{t("none")}</p>;
  const byId = new Map((zones ?? []).map((z) => [z.id, z]));
  const names = (ids: string[]) =>
    ids.map((id) => {
      const zone = byId.get(id);
      return zone ? zoneParts(zone, locale).name : zoneText("unknown");
    });
  return (
    <ul className="flex flex-col divide-y divide-row-line">
      {weekOf(planning.shifts).map(({ weekday, shift }) => (
        <li
          key={weekday}
          data-weekday={weekday}
          className="grid gap-x-4 gap-y-0.5 py-2 text-sm first:pt-0 last:pb-0 sm:grid-cols-[7rem_9rem_1fr]"
        >
          <span className="font-medium">{weekdays(String(weekday) as "1")}</span>
          {shift ? (
            <>
              <span>
                {t.rich("hours", {
                  start: () => <Ltr>{timeOfDay(shift.start_time, locale)}</Ltr>,
                  end: () => <Ltr>{timeOfDay(shift.end_time, locale)}</Ltr>,
                })}
              </span>
              <span className="text-muted">
                {shift.zone_ids.length === 0 ? (
                  t("noZone")
                ) : zones === null ? (
                  list("zonesCount", { count: shift.zone_ids.length })
                ) : (
                  <Names names={names(shift.zone_ids)} separator={t("separator")} />
                )}
              </span>
            </>
          ) : (
            <span className="text-muted">{t("off")}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function Coming({ days }: { days: PlanningDay[] }) {
  const t = useTranslations("backoffice.drivers.detail.planning");
  const weekdays = useTranslations("backoffice.rounds.recurring.days.long");
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-3">
      <h3 className="text-h5">{t("coming")}</h3>
      {days.length === 0 ? (
        <p className="text-muted">{t("comingNone")}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-row-line">
          {days.map((day) => (
            <li
              key={day.day}
              data-day={day.day}
              className="flex flex-col items-start gap-1 py-2 text-sm first:pt-0 last:pb-0"
            >
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-medium">
                  {t.rich("day", {
                    weekday: weekdays(String(weekdayOf(day.day)) as "1"),
                    date: () => <DateOnly value={day.day} />,
                  })}
                </span>
                {day.unavailable ? <Badge tone="warning">{t("unavailable")}</Badge> : null}
              </span>
              {day.rounds.map((round) => (
                <span key={round.id} className="text-muted break-words">
                  {t.rich("round", {
                    name: () => <Name>{round.name}</Name>,
                    time: () => <DateTime value={round.start_at} style="time" />,
                    count: round.stop_count,
                  })}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
