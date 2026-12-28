import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Badge, Icon, Ltr } from "@fastgo/ui";
import { Money, Time } from "@/components/format";
import { useMissions } from "@/components/missions-provider";
import { apart } from "@/lib/apart";
import type { Mission } from "@/lib/data";
import { groupMissions, stepStop } from "@/lib/missions";
import { addDays, formatDay, tunisDay } from "@/lib/calendar";
import { googleMapsUrl, wazeUrl } from "@/lib/navigation";

/** The two navigation actions of a mission. Only coordinates go in the URLs. No coordinates, no button, and a line says so. */
export function Directions({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.missions");
  const stop = stepStop(mission);
  return (
    <PointDirections
      point={stop}
      label={t("route")}
      googleLabel={t("routeGoogleLabel", { street: stop.street })}
      wazeLabel={t("routeWazeLabel", { street: stop.street })}
    />
  );
}

/** Google Maps and Waze to one point (LIV-04): the stop's pin, or the position the recipient shared (SUI-03). */
export function PointDirections({
  point,
  label,
  googleLabel,
  wazeLabel,
}: {
  point: { latitude: number | null; longitude: number | null };
  label: string;
  googleLabel: string;
  wazeLabel: string;
}) {
  const t = useTranslations("driverApp.missions");
  const google = googleMapsUrl(point);
  const waze = wazeUrl(point);
  if (google === null || waze === null)
    return <p className="text-sm text-muted">{t("noCoords")}</p>;
  const link =
    "inline-flex h-11 items-center justify-center gap-2 rounded-lg border border-line bg-surface px-4 text-sm font-semibold text-ink";
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      <a
        href={google}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={googleLabel}
        className={link}
      >
        <Icon name="nav" size="sm" />
        {t("routeGoogle")}
      </a>
      <a
        href={waze}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={wazeLabel}
        className={link}
      >
        <Icon name="nav" size="sm" />
        {t("routeWaze")}
      </a>
    </div>
  );
}

/** BO-15: "Arrêt 3 sur 8, Lac", for a mission of a round. */
function RoundPlace({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.missions");
  if (!mission.round) return null;
  const { position, stopCount, name } = mission.round;
  return (
    <p className="text-sm font-semibold">
      {t.rich("roundStop", { position, total: stopCount, name: () => <bdi>{name}</bdi> })}
    </p>
  );
}

/** #623: the end of a slot. A day that is not today's in Tunis is said, by the server's clock. */
function Before({ end }: { end: string }) {
  const t = useTranslations("driverApp.missions");
  const locale = useLocale();
  const { serverNowMs } = useMissions();
  const today = tunisDay(serverNowMs());
  const day = tunisDay(Date.parse(end));
  const time = () => <Time value={end} />;
  if (day === today) return t.rich("before", { time });
  if (day === addDays(today, 1)) return t.rich("beforeTomorrow", { time });
  return t.rich("beforeDay", { day: formatDay(day, locale), time });
}

function CurrentCard({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.missions");
  const locale = useLocale();
  const stop = stepStop(mission);
  return (
    <article
      aria-labelledby={stop.name === null ? undefined : "current-mission"}
      aria-label={stop.name === null ? mission.trackingCode : undefined}
      className="flex flex-col gap-3 rounded-xl border-2 border-orange bg-surface p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <Badge tone="orange">{t("current")}</Badge>
        <Ltr mono>{mission.trackingCode}</Ltr>
      </div>
      <RoundPlace mission={mission} />
      <p className="text-sm text-muted">
        {mission.kind === "pickup" ? t("stepPickup") : t("stepDelivery")}
      </p>
      {stop.name === null ? null : (
        <h2 id="current-mission" className="font-display text-xl font-semibold">
          <Link to={`/${locale}/missions/${mission.id}`} className="underline">
            <bdi>{stop.name}</bdi>
          </Link>
        </h2>
      )}
      <p className="text-muted">
        {t("address", { street: apart(stop.street), delegation: apart(stop.delegation) })}
      </p>
      {stop.note === null ? null : (
        <p className="text-sm text-muted">
          <bdi>{stop.note}</bdi>
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm font-medium">
        {mission.cashMillimes === null ? null : (
          <span className="inline-flex items-center gap-2">
            <Icon name="cash" size="sm" />
            {t.rich("cash", { amount: () => <Money millimes={mission.cashMillimes ?? 0} /> })}
          </span>
        )}
        {stop.window === null ? null : (
          <span className="inline-flex items-center gap-2">
            <Icon name="clock" size="sm" />
            <Before end={stop.window} />
          </span>
        )}
      </div>
      <Directions mission={mission} />
    </article>
  );
}

function NextItem({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.missions");
  const locale = useLocale();
  const stop = stepStop(mission);
  return (
    <li className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4">
      <RoundPlace mission={mission} />
      <p className="font-semibold">
        <Link to={`/${locale}/missions/${mission.id}`} className="underline">
          {mission.kind === "pickup"
            ? t("itemPickup", { street: apart(stop.street) })
            : t("itemDelivery", { street: apart(stop.street) })}
        </Link>
      </p>
      <p className="text-sm text-muted">
        {mission.cashMillimes === null
          ? stop.name === null
            ? t("noCash")
            : t("itemNoCash", { name: apart(stop.name) })
          : stop.name === null
            ? t.rich("cash", { amount: () => <Money millimes={mission.cashMillimes ?? 0} /> })
            : t.rich("itemCash", {
                name: apart(stop.name),
                amount: () => <Money millimes={mission.cashMillimes ?? 0} />,
              })}
      </p>
      <Directions mission={mission} />
    </li>
  );
}

/** AL04 (LIV-04), on duty: "En cours" card, then "Ensuite (n)". Empty on duty: a clear empty state. */
export function MissionsList({ missions }: { missions: readonly Mission[] }) {
  const t = useTranslations("driverApp.missions");
  const { current, next } = groupMissions(missions);

  if (current === null) {
    return (
      <div className="flex flex-col items-center gap-3 px-4 py-12 text-center">
        <span className="flex size-20 items-center justify-center rounded-full bg-fill">
          <Icon name="list" size="xl" />
        </span>
        <h2 className="font-display text-xl font-semibold">{t("emptyTitle")}</h2>
        <p className="text-muted">{t("emptyBody")}</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-5 px-4 py-4">
      <CurrentCard mission={current} />
      {next.length === 0 ? null : (
        <section aria-labelledby="next-missions" className="flex flex-col gap-3">
          <h2 id="next-missions" className="text-sm font-semibold text-muted">
            {t.rich("nextTitle", { count: next.length, ltr: (chunks) => <Ltr>{chunks}</Ltr> })}
          </h2>
          <ul className="flex flex-col gap-3">
            {next.map((mission) => (
              <NextItem key={mission.id} mission={mission} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
