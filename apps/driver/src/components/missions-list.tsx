import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Badge, Icon, Ltr } from "@fastgo/ui";
import { Money, Time } from "@/components/format";
import { useMissions } from "@/components/missions-provider";
import { CashTile } from "@/components/step-foot";
import { apart } from "@/lib/apart";
import type { Mission } from "@/lib/data";
import { groupMissions, stepStop } from "@/lib/missions";
import { addDays, formatDay, tunisDay } from "@/lib/calendar";
import { MAP_APPS, chooseMapApp, useMapApp, type MapApp } from "@/lib/map-app";
import { googleMapsUrl, wazeUrl } from "@/lib/navigation";

/** "Naviguer" to the stop of a mission. Only coordinates go in the URLs. No coordinates, no button, and a line says so. */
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

const ROUTE =
  "inline-flex min-h-12 items-center justify-center gap-2 rounded-lg border border-solid bg-surface px-4 font-semibold text-ink";

/**
 * DR3 (LIV-04): one "Naviguer" to a point, the stop's pin or the position the recipient shared (SUI-03). The first tap asks for Google
 * Maps or Waze; the choice is kept (`map-app.ts`), so the next tap opens that app. The small button beside it changes the choice.
 */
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
  const app = useMapApp();
  const [choosing, setChoosing] = useState(false);
  const main = useRef<HTMLAnchorElement>(null);
  const chosen = useRef(false);
  // The link that was tapped goes away with the choice: the focus goes to the button that now opens the same app.
  useEffect(() => {
    if (choosing || !chosen.current) return;
    chosen.current = false;
    main.current?.focus({ preventScroll: true });
  }, [choosing]);

  const google = googleMapsUrl(point);
  const waze = wazeUrl(point);
  if (google === null || waze === null) return <p className="text-muted">{t("noCoords")}</p>;

  const apps = {
    google: { href: google, name: t("routeGoogle"), label: googleLabel },
    waze: { href: waze, name: t("routeWaze"), label: wazeLabel },
  };
  const outside = { target: "_blank", rel: "noopener noreferrer" };
  const choose = (event: MouseEvent, next: MapApp) => {
    // The second tap of a double tap would open the map twice.
    if (chosen.current) return event.preventDefault();
    chosen.current = true;
    // After the browser has followed the link, which goes away here; late enough that a double tap does not reach what moves up.
    window.setTimeout(() => {
      chooseMapApp(next);
      setChoosing(false);
    }, 400);
  };
  const toggle = {
    type: "button" as const,
    "aria-expanded": choosing,
    onClick: () => setChoosing(!choosing),
  };
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-2">
      {app === null ? (
        <button {...toggle} className={`${ROUTE} border-ink`}>
          <Icon name="nav" size="sm" />
          {t("navigate")}
        </button>
      ) : (
        <div className="flex gap-2">
          <a
            ref={main}
            href={apps[app].href}
            {...outside}
            aria-label={t("navigateLabel", { route: apps[app].label })}
            className={`${ROUTE} flex-1 border-ink`}
          >
            <Icon name="nav" size="sm" />
            {t("navigate")}
          </a>
          <button {...toggle} aria-label={t("chooseMap")} className={`${ROUTE} w-12 border-line`}>
            <Icon name="cd" size="sm" className={choosing ? "rotate-180" : undefined} />
          </button>
        </div>
      )}
      {choosing ? (
        <div className="grid grid-cols-2 gap-2">
          {MAP_APPS.map((key) => (
            <a
              key={key}
              href={apps[key].href}
              {...outside}
              aria-label={apps[key].label}
              onClick={(event) => choose(event, key)}
              className={`${ROUTE} border-line`}
            >
              {apps[key].name}
            </a>
          ))}
        </div>
      ) : null}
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

/** The link of a card: it covers the whole card, so a tap anywhere opens the mission. What else can be tapped goes above it (`z-10`). */
const CARD_LINK = "after:absolute after:inset-0 after:rounded-xl";

function CurrentCard({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.missions");
  const ta = useTranslations("driverApp.alert");
  const locale = useLocale();
  const stop = stepStop(mission);
  const address = t("address", { street: apart(stop.street), delegation: apart(stop.delegation) });
  return (
    <article
      aria-labelledby="current-mission"
      className="relative flex flex-col gap-3 rounded-xl border-2 border-orange bg-surface p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <Badge tone="orange">{t("current")}</Badge>
        <Ltr mono>{mission.trackingCode}</Ltr>
      </div>
      <RoundPlace mission={mission} />
      <div className="flex flex-col gap-1">
        <p className="text-muted">
          {mission.kind === "pickup" ? t("stepPickup") : t("stepDelivery")}
        </p>
        {/* No name on the order: the address is the title, so the card still opens. */}
        <h2 id="current-mission" className="font-display text-xl font-semibold">
          <Link to={`/${locale}/missions/${mission.id}`} className={CARD_LINK}>
            {stop.name === null ? address : <bdi>{stop.name}</bdi>}
          </Link>
        </h2>
        {stop.name === null ? null : <p className="text-lg font-semibold">{address}</p>}
        {stop.note === null ? null : (
          <p>
            <bdi>{stop.note}</bdi>
          </p>
        )}
        {stop.window === null ? null : (
          <p className="flex items-center gap-2 font-medium">
            <Icon name="clock" size="sm" />
            <span>
              <Before end={stop.window} />
            </span>
          </p>
        )}
      </div>
      {mission.cashMillimes === null ? null : (
        <CashTile label={ta("cash")} millimes={mission.cashMillimes} />
      )}
      <div className="relative z-10">
        <Directions mission={mission} />
      </div>
    </article>
  );
}

/** A mission after the current one: one row that opens it. The way there is on its own screen. */
function NextItem({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.missions");
  const locale = useLocale();
  const stop = stepStop(mission);
  return (
    <li className="relative flex min-h-16 items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <RoundPlace mission={mission} />
        <p className="font-semibold">
          <Link to={`/${locale}/missions/${mission.id}`} className={CARD_LINK}>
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
      </div>
      {/* Flipped in Arabic, it stands above the link of the row: the tap goes through it. */}
      <Icon name="cr" className="pointer-events-none flex-none text-muted" />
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
