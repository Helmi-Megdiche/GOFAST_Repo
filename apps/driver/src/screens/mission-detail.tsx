import { Link, Navigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Icon, Ltr } from "@fastgo/ui";
import { BackArrow, TitleBar, TitleNote } from "@/components/title-bar";
import { BigButton } from "@/components/big-button";
import { CallButton } from "@/components/call-button";
import { Directions } from "@/components/missions-list";
import { useMissions } from "@/components/missions-provider";
import {
  MissionGate,
  MissionWaiting,
  MoveProblems,
  RefusalAlert,
  useArrive,
  useBase,
  useRouteMission,
} from "@/components/pickup-parts";
import { CashTile, FootLink, STEP_BODY, StepFoot } from "@/components/step-foot";
import { apart } from "@/lib/apart";
import type { Mission } from "@/lib/data";
import { DeliveryDetail } from "@/screens/delivery-detail";
import { finishedPath } from "@/lib/parcel-state";

/** AL06 (LIV-05, pickup mission): where to go, what to collect, then "Je suis arrivé" and, once arrived, the scan or "Collecte impossible". */
export function PickupDetail({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.pickup");
  const locale = useLocale();
  const base = useBase();
  const to = useTranslations("driverApp.offline");
  const { delivery } = useMissions();
  const { busy, refusal, kept: arrivalKept, arrive } = useArrive(mission);
  const stop = mission.pickup;
  const arrived = mission.status === "arrived";
  // LIV-10: the pickup or its failure waits to be sent (or was just answered): no step is left to the driver but the cash.
  const over = mission.status === "finished";
  const cashDue = delivery.cashDue.some((c) => c.missionId === mission.id);
  const kept = delivery.items.filter((i) => i.missionId === mission.id);
  const waiting = [
    ...(arrivalKept ? [to("arrivalKept")] : []),
    ...(kept.some((i) => i.kind === "pickup") ? [to("pickupKept")] : []),
    ...(kept.some((i) => i.kind === "pickupFailure") ? [to("pickupFailureKept")] : []),
  ];

  return (
    <div className={STEP_BODY}>
      <TitleBar
        focusKey="step"
        back={<BackArrow to={base} label={t("back")} />}
        end={<TitleNote>{t("step")}</TitleNote>}
      >
        {t("title")}
      </TitleBar>

      <section
        aria-labelledby="pickup-stop"
        className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <h2 id="pickup-stop" className="text-sm font-semibold text-muted">
            {t("stop")}
          </h2>
          <Ltr mono className="text-sm">
            {mission.trackingCode}
          </Ltr>
        </div>
        {stop.name === null ? null : (
          <p className="font-display text-lg font-semibold">
            <bdi>{stop.name}</bdi>
          </p>
        )}
        <p className="text-lg font-semibold">{`${apart(stop.street)}, ${apart(stop.delegation)}`}</p>
        <CallButton mission={mission} />
        <p className="pt-1 text-sm font-semibold">{t("navigate")}</p>
        <Directions mission={mission} />
      </section>

      {mission.cashMillimes === null ? null : (
        <CashTile label={t("cashTitle")} millimes={mission.cashMillimes} />
      )}

      <dl className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
        <div className="flex items-center justify-between gap-3">
          <dt className="text-sm text-muted">{t("parcelsTitle")}</dt>
          <dd className="font-semibold">
            <Ltr>{mission.parcels.count}</Ltr>
          </dd>
        </div>
        {mission.cashMillimes !== null ? null : (
          <div className="flex items-center justify-between gap-3">
            <dt className="text-sm text-muted">{t("cashTitle")}</dt>
            <dd className="font-semibold">{t("noCash")}</dd>
          </div>
        )}
        {stop.note === null ? null : (
          <div className="flex items-center justify-between gap-3">
            <dt className="text-sm text-muted">{t("instruction")}</dt>
            <dd className="font-semibold">
              <bdi>{stop.note}</bdi>
            </dd>
          </div>
        )}
      </dl>

      <MoveProblems missionId={mission.id} />
      {waiting.length === 0 ? null : (
        <MissionWaiting>
          {waiting.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </MissionWaiting>
      )}

      <StepFoot>
        {refusal === null ? null : <RefusalAlert reason={refusal} />}
        {over ? (
          <>
            {cashDue ? (
              <BigButton as={Link} to={`/${locale}/missions/${mission.id}/especes`}>
                <Icon name="cash" />
                {to("cashDueOpen")}
              </BigButton>
            ) : null}
            <BigButton as={Link} to={base} variant="secondary">
              {t("back")}
            </BigButton>
          </>
        ) : arrived ? (
          <>
            <BigButton as={Link} to={`/${locale}/missions/${mission.id}/scan`}>
              <Icon name="scan" />
              {t("scan")}
            </BigButton>
            <FootLink danger to={`/${locale}/missions/${mission.id}/collecte-impossible`}>
              {t("fail")}
            </FootLink>
          </>
        ) : (
          <BigButton disabled={busy} onClick={arrive}>
            {t("arrive")}
          </BigButton>
        )}
      </StepFoot>
    </div>
  );
}

/** `missions/:id`: AL06 for a pickup mission; a delivery mission is AL09 (`delivery-detail.tsx`). */
export function MissionDetailScreen() {
  const { id, mission } = useRouteMission();
  const { delivery } = useMissions();
  const locale = useLocale();
  // The final check of the last parcel came back and the list no longer holds the mission: AL13, not "this mission no longer exists".
  const finished = delivery.finished(id);
  if (mission === null && finished !== null)
    return <Navigate to={finishedPath(locale, id, finished)} replace />;
  return (
    <MissionGate mission={mission}>
      {(m) => (m.kind === "pickup" ? <PickupDetail mission={m} /> : <DeliveryDetail mission={m} />)}
    </MissionGate>
  );
}
