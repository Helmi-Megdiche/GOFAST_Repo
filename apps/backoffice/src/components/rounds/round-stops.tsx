"use client";

import { useTranslations } from "next-intl";
import { Badge, Ltr, Timeline, TimelineItem } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { currentStop, tunisDay, type Round, type RoundStop } from "@/lib/rounds";
import { DateTime } from "../format";

/** The stops of a round in order (A07): done, current, to come. What a state means is said in words, not by the colour of the dot. */
export function RoundStops({ round }: { round: Round }) {
  const current = currentStop(round.stops);
  const day = tunisDay(round.start_at);
  return (
    <Timeline>
      {round.stops.map((stop, index) => (
        <TimelineItem
          key={`${stop.order_id}:${stop.leg}`}
          state={
            index === current
              ? "current"
              : stop.state === "done" || stop.state === "failed" || stop.state === "gone"
                ? "done"
                : "todo"
          }
        >
          <Stop stop={stop} current={index === current} day={day} />
        </TimelineItem>
      ))}
    </Timeline>
  );
}

function Stop({ stop, current, day }: { stop: RoundStop; current: boolean; day: string }) {
  const t = useTranslations("backoffice.rounds.detail");
  // "Échec à 13 h 58" already says it; the badge is for a failure with no time.
  const failed = stop.state === "failed" && !stop.ended_at;
  return (
    <div className="flex flex-col items-start gap-1">
      <p className={current ? "font-semibold" : ""}>
        {stop.place.zone_name ? (
          t.rich("place", {
            zone: () => <bdi>{stop.place.zone_name}</bdi>,
            contact: () => <bdi>{stop.contact_name}</bdi>,
          })
        ) : (
          <bdi>{stop.contact_name}</bdi>
        )}
      </p>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted">
        <span>{t(stop.leg)}</span>
        <Link href={`/commandes/${stop.order_id}`} className="underline">
          <Ltr mono>{stop.tracking_number}</Ltr>
        </Link>
        <When stop={stop} day={day} />
      </p>
      {current || stop.state === "arrived" || failed || stop.state === "gone" ? (
        <p className="flex flex-wrap gap-2">
          {current ? <Badge tone="orange">{t("current")}</Badge> : null}
          {stop.state === "arrived" ? <Badge tone="info">{t("arrived")}</Badge> : null}
          {failed ? <Badge tone="danger">{t("failed")}</Badge> : null}
          {stop.state === "gone" ? (
            <Badge tone="neutral" className="whitespace-normal">
              {t("gone")}
            </Badge>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

/** When the stop ended, else its window. */
function When({ stop, day }: { stop: RoundStop; day: string }) {
  const t = useTranslations("backoffice.rounds.detail");
  if (stop.state === "done" || stop.state === "failed") {
    const failed = stop.state === "failed";
    if (!stop.ended_at) return failed ? null : <span>{t("done")}</span>;
    const ended = stop.ended_at;
    return (
      <span>
        {t.rich(failed ? "failedAt" : "doneAt", {
          time: () => <DateTime value={ended} style="time" />,
        })}
      </span>
    );
  }
  if (stop.state === "gone") return null;
  const slot = stop.window;
  if (!slot) return <span>{t("noWindow")}</span>;
  // A window of another day than the round shows its date.
  const style = tunisDay(slot.start_at) === day ? "time" : "dateTime";
  return (
    <span>
      {t.rich("window", {
        from: () => <DateTime value={slot.start_at} style={style} />,
        to: () => <DateTime value={slot.end_at} style={style} />,
      })}
    </span>
  );
}
