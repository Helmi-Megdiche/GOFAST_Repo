import { Link, Navigate, useLocation } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button, Icon } from "@fastgo/ui";
import { BigButton } from "@/components/big-button";
import { TitleBar } from "@/components/title-bar";
import { CashDueBanner } from "@/components/cash-due-banner";
import { EnableSound } from "@/components/enable-sound";
import { PendingBanner } from "@/components/pending-banner";
import { MissionsList } from "@/components/missions-list";
import { OfflineBand } from "@/components/offline-band";
import { useMissions } from "@/components/missions-provider";
import { usePosition } from "@/components/position-tracker";
import { useSession } from "@/components/require-session";
import { VehicleWarning } from "@/components/vehicle-papers";
import { needsPermissionsScreen } from "@/lib/permissions-seen";
import { useOnline } from "@/lib/use-online";

/**
 * The Missions tab. Off duty: AL03 (greeting, "hors service", the switch). On duty: AL04 (LIV-04), the missions list under the
 * "En service" header. The duty state and the missions come from the provider, so the alert (AL05) sees the same state.
 * The first time on the Android app or an iPhone, the permissions screen (AL02, IP03) comes first.
 */
export function HomeScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const { firstName } = useSession();
  const { duty, failed, dutyFailed, activeMission, busy, missions, setOnDuty, delivery } =
    useMissions();
  const online = useOnline();
  const { status, lostMinutes, iphone, resume } = usePosition();
  const onDuty = duty?.onDuty === true;
  // The pickup screens come back here with a line saying what was recorded (navigation state: gone on reload).
  const notice = (useLocation().state as { notice?: string } | null)?.notice;

  // #622: no network is calm, red is for a real failure.
  const offline = !online || failed === "offline";
  const problem =
    dutyFailed === "offline"
      ? t("home.dutyOffline")
      : dutyFailed === "error" || (failed === "error" && !offline)
        ? t("genericError")
        : null;

  if (needsPermissionsScreen()) return <Navigate replace to={`/${locale}/autorisations`} />;

  return (
    <div className="flex flex-1 flex-col">
      <TitleBar
        end={
          onDuty ? (
            <Button
              variant="inverse"
              className="h-auto! min-h-12 max-w-[60%] flex-none px-3! py-1 text-sm! whitespace-normal!"
              disabled={busy}
              onClick={() => void setOnDuty(false)}
            >
              {t("home.goOff")}
            </Button>
          ) : null
        }
      >
        {onDuty ? t("missions.header") : t("home.greeting", { name: firstName })}
      </TitleBar>
      <section
        aria-busy={duty === null && failed === null}
        className="flex flex-1 flex-col justify-start"
      >
        {/* On duty with actions waiting, the pending banner says it. */}
        {duty !== null && offline && (!onDuty || delivery.items.length === 0) ? (
          <OfflineBand role="status" title={t("offline.offlineTitle")} />
        ) : null}
        {duty === null ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-8 text-center">
            {offline ? (
              <Alert tone="warning" className="w-full text-start">
                {t("offline.noData")}
              </Alert>
            ) : problem !== null ? (
              <Alert tone="error" className="w-full text-start">
                {problem}
              </Alert>
            ) : (
              <p role="status" className="text-muted">
                {t("loading")}
              </p>
            )}
          </div>
        ) : onDuty ? (
          <>
            <CashDueBanner />
            <PendingBanner />
            {notice === "deliveryFailedKept" ||
            notice === "pickedUpKept" ||
            notice === "pickupFailedKept" ? (
              <Alert tone="warning" className="mx-4 mt-4 text-start">
                {notice === "pickedUpKept"
                  ? t("pickup.keptNotice")
                  : notice === "pickupFailedKept"
                    ? t("pickup.failedKeptNotice")
                    : t("deliveryFail.keptNotice")}
              </Alert>
            ) : null}
            {notice === "pickedUp" || notice === "pickupFailed" || notice === "deliveryFailed" ? (
              <Alert tone="success" className="mx-4 mt-4 text-start">
                {notice === "pickedUp"
                  ? t("pickup.doneNotice")
                  : notice === "pickupFailed"
                    ? t("pickup.failedNotice")
                    : t("deliveryFail.doneNotice")}
              </Alert>
            ) : null}
            {notice === "pickedUpKeep" ? (
              <Alert tone="warning" className="mx-4 mt-4 text-start">
                {t("pickup.keepNotice")}
              </Alert>
            ) : null}
            {problem !== null ? (
              <Alert tone="error" className="mx-4 mt-4 text-start">
                {problem}
              </Alert>
            ) : null}
            {lostMinutes !== null ? (
              <Alert tone="warning" className="mx-4 mt-4 text-start">
                <p className="font-semibold">{t("position.lostTitle")}</p>
                <p>{t("position.lostBody", { n: lostMinutes })}</p>
                <Button size="md" fullWidth className="mt-3" onClick={resume}>
                  {t("position.resume")}
                </Button>
              </Alert>
            ) : null}
            {status === "denied" || status === "approximate" || status === "unavailable" ? (
              <Alert tone="error" className="mx-4 mt-4 text-start">
                {t(`position.${status}`)}
                {status !== "unavailable" ? (
                  <Link
                    to={`/${locale}/autorisations`}
                    className="mt-1 block font-semibold underline"
                  >
                    {t("position.openPermissions")}
                  </Link>
                ) : null}
              </Alert>
            ) : null}
            {status === "sharing" && iphone && lostMinutes === null ? (
              <div className="mx-4 mt-4 text-start text-sm text-muted">
                <p className="font-semibold text-ink">{t("position.iphoneSharing")}</p>
                <p>{t("position.iphoneKeep")}</p>
              </div>
            ) : null}
            {activeMission ? (
              <Alert tone="error" className="mx-4 mt-4 text-start">
                {t("home.activeMission")}
              </Alert>
            ) : null}
            <MissionsList missions={missions} />
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-8 text-center">
            {/* Also off duty: the cash of a finished mission is still to be entered. */}
            <div className="flex w-full flex-col text-start">
              <CashDueBanner />
            </div>
            <span className="flex size-24 items-center justify-center rounded-full bg-fill">
              <Icon name="bike" size="xl" />
            </span>
            <h2 className="font-display text-xl font-semibold">{t("home.offTitle")}</h2>
            <p className="text-muted">{t("home.offBody")}</p>
            {offline ? null : <VehicleWarning />}
            {problem !== null ? (
              <Alert tone="error" className="w-full text-start">
                {problem}
              </Alert>
            ) : null}
          </div>
        )}
      </section>
      <div className="flex flex-none flex-col gap-2 border-t border-line bg-surface px-4 pt-3 pb-4 empty:hidden">
        <EnableSound />
        {onDuty ? null : (
          <BigButton disabled={duty === null || busy} onClick={() => void setOnDuty(true)}>
            {t("home.goOn")}
          </BigButton>
        )}
      </div>
    </div>
  );
}
