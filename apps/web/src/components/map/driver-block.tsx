"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@fastgo/ui";
import { DateTime } from "@/components/money";
import { isTunisToday } from "@/components/recipient/tunis-day";
import type { DeliveryDriverView } from "@/lib/data/delivery-driver";
import DriverMap, { DESTINATION_RING, DRIVER_DOT } from "./driver-map";
import { canDrawMap } from "@fastgo/ui/address";

type Position = NonNullable<DeliveryDriverView["position"]>;

/**
 * SUI-06: where the driver is, on C03 and D1. Nothing outside the delivery, nor where no map can be
 * drawn (no tile file, no WebGL). Without a position a line says so. `card` puts it in a card of its own.
 */
export function DriverBlock({
  driver,
  card = false,
  onMap,
}: {
  driver: DeliveryDriverView | null;
  card?: boolean;
  /** Android app: whether a map is drawn, to lay the screen over it. */
  onMap?: (shown: boolean) => void;
}) {
  const t = useTranslations("driverTracking");
  const onTheWay = driver?.state === "onTheWay";
  const [drawable, setDrawable] = useState(false);
  useEffect(() => {
    if (!onTheWay) return;
    let active = true;
    void canDrawMap().then((found) => {
      if (active) setDrawable(found);
    });
    return () => {
      active = false;
    };
  }, [onTheWay]);
  const mapShown = onTheWay && drawable && driver.position !== null;
  useEffect(() => onMap?.(mapShown), [mapShown, onMap]);
  if (!onTheWay || !drawable) return null;
  const content = driver.position ? (
    <OnMap
      position={driver.position}
      destination={driver.destination}
      onUnavailable={() => setDrawable(false)}
    />
  ) : (
    <p className="text-sm text-muted">{t("noPosition")}</p>
  );
  return card ? <Card className="flex min-w-0 flex-col gap-2">{content}</Card> : content;
}

function OnMap({
  position,
  destination,
  onUnavailable,
}: {
  position: Position;
  destination: DeliveryDriverView["destination"];
  onUnavailable: () => void;
}) {
  const t = useTranslations("driverTracking");
  const today = isTunisToday(position.atUtc);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <DriverMap position={position} destination={destination} onUnavailable={onUnavailable} />
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <li className="flex items-center gap-2">
          <span aria-hidden="true" className={`size-3.5 rounded-full ${DRIVER_DOT}`} />
          {t("driver")}
        </li>
        {destination ? (
          <li className="flex items-center gap-2">
            <span aria-hidden="true" className={`size-3.5 rounded-full ${DESTINATION_RING}`} />
            {t("destination")}
          </li>
        ) : null}
      </ul>
      <p className="text-sm text-muted">
        {t.rich(today ? "receivedAt" : "receivedOn", {
          time: () => <DateTime value={position.atUtc} style={today ? "time" : "dateTime"} />,
        })}
      </p>
    </div>
  );
}
