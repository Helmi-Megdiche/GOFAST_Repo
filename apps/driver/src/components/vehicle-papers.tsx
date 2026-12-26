import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Alert, Badge, Button, Icon, Ltr } from "@fastgo/ui";
import { useSession } from "@/components/require-session";
import { activityPort, type OwnPaper, type OwnVehicle } from "@/lib/data";
import { useActivity, type ActivityLoad } from "@/lib/use-activity";
import { useOnline } from "@/lib/use-online";

/**
 * ZC8 (GES-03, R302): the driver's vehicle and papers, on the profile (AL20) and as a warning off duty (AL03). Read from the server each
 * time, never kept on the phone. `until` is the last valid day.
 */
export function useOwnVehicle() {
  const { driverId } = useSession();
  // In the key: the network coming back reads again.
  const online = useOnline();
  return useActivity(`vehicle:${driverId}:${String(online)}`, () => activityPort().vehicle());
}

type Load = ActivityLoad<OwnVehicle>;

/** A calendar day ("14 mars 2029"), read at noon so that no time zone moves it. */
const useDay = () => {
  const locale = useLocale() as Locale;
  return (day: string) => formatDate(`${day}T12:00:00Z`, locale, "date");
};

const number = (value: number) => () => <Ltr>{String(value)}</Ltr>;

/** The line under the first name. Nothing until it is known. */
export function VehicleSummary({ load }: { load: Load }) {
  const t = useTranslations("driverApp.vehicle");
  if (load.status !== "ok") return null;
  const { vehicle } = load.value;
  const kind = vehicle?.kind ? t(`kinds.${vehicle.kind}`) : null;
  const plate = vehicle?.plate ?? null;
  return (
    <p className="text-sm text-muted">
      {vehicle === null ? (
        t("none")
      ) : kind !== null && plate !== null ? (
        t.rich("identity", { kind, plate: () => <Ltr>{plate}</Ltr> })
      ) : plate !== null ? (
        <Ltr>{plate}</Ltr>
      ) : (
        (kind ?? t("unnamed"))
      )}
    </p>
  );
}

const blocked = (own: OwnVehicle) =>
  own.vehicle === null || own.papers.some((p) => p.blocksMissions);

/** The three rows of the profile. While they load or fail, the rest of the profile stays usable. */
export function VehicleDetails({ load, reload }: { load: Load; reload: () => Promise<void> }) {
  const t = useTranslations("driverApp");
  if (load.status === "loading")
    return (
      <p role="status" className="px-4 py-3 text-sm text-muted">
        {t("loading")}
      </p>
    );
  if (load.status === "error") {
    const offline = load.reason === "offline";
    return (
      <div className="flex flex-col gap-3 px-4 py-3">
        <Alert tone={offline ? "warning" : "error"}>
          {offline ? t("vehicle.offline") : t("vehicle.loadError")}
        </Alert>
        {offline ? null : (
          <Button variant="secondary" onClick={() => void reload()}>
            {t("retry")}
          </Button>
        )}
      </div>
    );
  }
  return (
    <>
      <ul aria-label={t("vehicle.listLabel")} className="mt-2 flex flex-col">
        {load.value.papers.map((paper) => (
          <PaperRow key={paper.paper} paper={paper} />
        ))}
      </ul>
      {blocked(load.value) ? (
        <Alert tone="warning" className="mx-4 mt-3">
          {t("vehicle.blocked")}
        </Alert>
      ) : null}
    </>
  );
}

function PaperRow({ paper }: { paper: OwnPaper }) {
  const t = useTranslations("driverApp.vehicle");
  const day = useDay();
  const { state, until, daysLeft, toRenew } = paper;
  return (
    <li className="flex min-h-16 items-center gap-3 border-b border-row-line bg-surface px-4 py-2.5">
      <span className="flex size-10 flex-none items-center justify-center rounded-full bg-fill">
        <Icon name="shield" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-medium">{t(`papers.${paper.paper}`)}</span>
        <span className="text-xs text-muted">
          {state === "missing" || until === null
            ? t("missing")
            : state === "expired"
              ? t("expired", { date: day(until) })
              : toRenew && daysLeft !== null
                ? t.rich("renew", { count: daysLeft, n: number(daysLeft), date: day(until) })
                : t("valid", { paper: paper.paper, date: day(until) })}
        </span>
      </span>
      {state === "missing" ? null : state === "expired" ? (
        <Badge tone="danger">{t("badge.expired", { paper: paper.paper })}</Badge>
      ) : toRenew ? (
        <Badge tone="warning">{t("badge.renew")}</Badge>
      ) : (
        <Badge tone="success">{t("badge.valid", { paper: paper.paper })}</Badge>
      )}
    </li>
  );
}

/**
 * AL03, off duty: the papers to act on, and whether they block the missions. Nothing while loading, offline or on a failure: never an
 * alarm that is not sure.
 */
export function VehicleWarning() {
  const t = useTranslations("driverApp.vehicle");
  const locale = useLocale();
  const day = useDay();
  const { load } = useOwnVehicle();
  if (load.status !== "ok") return null;
  const own = load.value;
  const noVehicle = own.vehicle === null;
  const lines = own.papers.flatMap((paper) => {
    const name = t(`papers.${paper.paper}`);
    const { state, until, daysLeft } = paper;
    const line =
      state === "missing"
        ? !noVehicle && paper.blocksMissions && t("line.missing", { name })
        : state === "expired"
          ? until !== null && t("line.expired", { name, date: day(until) })
          : paper.toRenew &&
            daysLeft !== null &&
            t.rich("line.renew", { name, count: daysLeft, n: number(daysLeft) });
    return line ? [{ key: paper.paper, line }] : [];
  });
  if (lines.length === 0 && !blocked(own)) return null;
  return (
    <Alert tone="warning" className="w-full text-start">
      {noVehicle ? <p>{t("line.noVehicle")}</p> : null}
      {lines.map(({ key, line }) => (
        <p key={key}>{line}</p>
      ))}
      {blocked(own) ? <p className="mt-1 font-semibold">{t("blocked")}</p> : null}
      <Link to={`/${locale}/profil`} className="inline-flex min-h-11 items-center underline">
        {t("seeDocuments")}
      </Link>
    </Alert>
  );
}
