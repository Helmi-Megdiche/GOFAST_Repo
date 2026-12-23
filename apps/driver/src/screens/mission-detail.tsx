import { useRef, useState } from "react";
import { Link, Navigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Button, Icon, Ltr } from "@fastgo/ui";
import { Money } from "@/components/format";
import { Directions } from "@/components/missions-list";
import { useMissions } from "@/components/missions-provider";
import {
  BackLink,
  MissionGate,
  RefusalAlert,
  StepHeading,
  useBase,
  useRouteMission,
  ProofFirstAlert,
} from "@/components/pickup-parts";
import { missionPort, type Mission, type MissionRefusal } from "@/lib/data";
import { DeliveryDetail } from "@/screens/delivery-detail";

type Pending = { eventId: string; occurredAt: string };

/** AL06 (LIV-05, pickup mission): where to go, what to collect, then "Je suis arrivé" and, once arrived, the scan or "Collecte impossible". */
export function PickupDetail({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.pickup");
  const locale = useLocale();
  const base = useBase();
  const { refresh, noteServerTime, delivery } = useMissions();
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<MissionRefusal | null>(null);
  const [held, setHeld] = useState(false);
  // The phone makes the event id and the time at the tap and keeps them for a retry: the server replays by event.
  const pending = useRef<Pending | null>(null);
  const stop = mission.pickup;
  const arrived = mission.status === "arrived";

  async function arrive() {
    pending.current ??= { eventId: crypto.randomUUID(), occurredAt: new Date().toISOString() };
    setBusy(true);
    setRefusal(null);
    setHeld(false);
    try {
      // LIV-10: nothing live overtakes a waiting proof. The event is kept for the next press.
      if (!(await delivery.mayAct())) return setHeld(true);
      const result = await missionPort().arrived(mission.id, pending.current);
      noteServerTime(result.serverNow);
      if (result.ok) {
        pending.current = null;
        await refresh();
      } else {
        // A lost answer keeps the same event; any other refusal is final for it.
        if (result.reason !== "unavailable") pending.current = null;
        setRefusal(result.reason);
      }
    } catch {
      setRefusal("unavailable");
    } finally {
      setBusy(false);
    }
  }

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
          <p className="font-display text-lg font-semibold">{stop.name}</p>
        )}
        <p>{`${stop.street}, ${stop.delegation}`}</p>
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
            <dd className="font-semibold">{stop.note}</dd>
          </div>
        )}
      </dl>

      {refusal === null ? null : <RefusalAlert reason={refusal} />}
      {held ? <ProofFirstAlert /> : null}

      <div className="flex flex-col gap-3">
        {arrived ? (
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
          <Button size="lg" fullWidth disabled={busy} onClick={() => void arrive()}>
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
    return (
      <Navigate
        to={`/${locale}/missions/${id}/${finished.cashMillimes !== null && !finished.cashEntered ? "especes" : "termine"}`}
        replace
      />
    );
  return (
    <MissionGate mission={mission}>
      {(m) => (m.kind === "pickup" ? <PickupDetail mission={m} /> : <DeliveryDetail mission={m} />)}
    </MissionGate>
  );
}
