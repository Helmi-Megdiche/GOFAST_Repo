import { useEffect, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router";
import { useLocale } from "use-intl";
import { useMissions } from "@/components/missions-provider";
import { MissionGate, useRouteMission } from "@/components/pickup-parts";
import type { Mission } from "@/lib/data";
import { parcelStateOf } from "@/lib/parcel-state";

/**
 * The delivery screens below `missions/:id` need an `arrived` delivery mission (and, with `parcelId`, a parcel still to hand over).
 * Anything else goes back to the mission screen, which decides what comes next.
 */
export function DeliveryGate({
  withParcel,
  children,
}: {
  withParcel: boolean;
  children: (mission: Mission, parcelId: string) => ReactNode;
}) {
  const { id, mission } = useRouteMission();
  const { parcelId = "" } = useParams();
  const { delivery } = useMissions();
  const locale = useLocale();
  const navigate = useNavigate();
  const item = mission?.items.find((i) => i.parcelId === parcelId);
  // #490: the mission finished and already left the list while this screen waited: the mission screen sends on to AL12 or AL13.
  const gone = mission === null && delivery.finished(id) !== null;
  const notReady =
    gone ||
    (mission !== undefined &&
      mission !== null &&
      (mission.kind !== "delivery" ||
        mission.status !== "arrived" ||
        // A proof that just ended the mission goes to AL13: this screen must not pull the driver back to the mission.
        (withParcel &&
          delivery.finished(mission.id) === null &&
          (item === undefined || parcelStateOf(delivery, mission.id, item) !== "inTransit"))));
  useEffect(() => {
    if (notReady) void navigate(`/${locale}/missions/${id}`, { replace: true });
  }, [notReady, navigate, locale, id]);
  return (
    <MissionGate mission={notReady ? undefined : mission}>
      {(m) => children(m, parcelId)}
    </MissionGate>
  );
}
