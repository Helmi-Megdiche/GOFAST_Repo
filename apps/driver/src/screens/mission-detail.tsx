import { Link, Navigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Button, Icon, Ltr } from "@fastgo/ui";
import { CallButton } from "@/components/call-button";
import { Money } from "@/components/format";
import { Directions } from "@/components/missions-list";
import { useMissions } from "@/components/missions-provider";
import {
  BackLink,
  MissionGate,
  MissionWaiting,
  MoveProblems,
  RefusalAlert,
  StepHeading,
  useArrive,
  useBase,
  useRouteMission,
} from "@/components/pickup-parts";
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
    <div className="flex flex-col gap-5 px-4 py-4">
      <BackLink to={base}>{t("back")}</BackLink>
      <div className="flex flex-col gap-1">
        <p className="text-sm text-muted">{t("step")}</p>
        <StepHeading>{t("title")}</StepHeading>
        <Ltr mono>{mission.trackingCode}</Ltr>
      </div>

      <section
        aria-labelledby="pickup-stop"
        className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4"
      >
        <h2 id="pickup-stop" className="text-sm font-semibold text-muted">
          {t("stop")}
        </h2>
        {stop.name === null ? null : (
          <p className="font-display text-lg font-semibold">
            <bdi>{stop.name}</bdi>
          </p>
        )}
        <p>{`${apart(stop.street)}, ${apart(stop.delegation)}`}</p>
        <CallButton mission={mission} />
        <p className="pt-1 text-sm font-semibold">{t("navigate")}</p>
        <Directions mission={mission} />
      </section>

      <dl className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
        <div className="flex items-center justify-between gap-3">
          <dt className="text-sm text-muted">{t("parcelsTitle")}</dt>
          <dd className="font-semibold">
            <Ltr>{mission.parcels.count}</Ltr>
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt className="text-sm text-muted">{t("cashTitle")}</dt>
          <dd className="font-semibold">
            {mission.cashMillimes === null ? (
              t("noCash")
            ) : (
              <Money millimes={mission.cashMillimes} />
            )}
          </dd>
        </div>
        {stop.note === null ? null : (
          <div className="flex items-center justify-between gap-3">
            <dt className="text-sm text-muted">{t("instruction")}</dt>
            <dd className="font-semibold">
              <bdi>{stop.note}</bdi>
            </dd>
          </div>
        )}
      </dl>

      {refusal === null ? null : <RefusalAlert reason={refusal} />}
      <MoveProblems missionId={mission.id} />
      {waiting.length === 0 ? null : (
        <MissionWaiting>
          {waiting.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </MissionWaiting>
      )}

      <div className="flex flex-col gap-3">
        {over ? (
          <>
            {cashDue ? (
              <Button
                as={Link}
                to={`/${locale}/missions/${mission.id}/especes`}
                size="lg"
                fullWidth
              >
                <Icon name="cash" />
                {to("cashDueOpen")}
              </Button>
            ) : null}
            <Button as={Link} to={base} size="lg" fullWidth variant="secondary">
              {t("back")}
            </Button>
          </>
        ) : arrived ? (
          <>
            <Button as={Link} to={`/${locale}/missions/${mission.id}/scan`} size="lg" fullWidth>
              <Icon name="scan" />
              {t("scan")}
            </Button>
            <Button
              as={Link}
              to={`/${locale}/missions/${mission.id}/collecte-impossible`}
              size="lg"
              fullWidth
              variant="danger"
            >
              {t("fail")}
            </Button>
          </>
        ) : (
          <Button size="lg" fullWidth disabled={busy} onClick={arrive}>
            {t("arrive")}
          </Button>
        )}
      </div>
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
