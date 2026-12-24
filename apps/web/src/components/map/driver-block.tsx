"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@fastgo/ui";
import { DateTime } from "@/components/money";
import { isTunisToday } from "@/components/recipient/tunis-day";
import type { DeliveryDriverView } from "@/lib/data/delivery-driver";
import DriverMap, { DESTINATION_RING, DRIVER_DOT } from "./driver-map";
import { canDrawMap } from "./street-map-base";

type Position = NonNullable<DeliveryDriverView["position"]>;

/**
 * SUI-06: where the driver is, on C03 and D1. Nothing outside the delivery. Without a position a
 * line says so; without a tile file or WebGL nothing shows. `card` puts it in a card of its own.
 */
export function DriverBlock({
  driver,
  card = false,
}: {
  driver: DeliveryDriverView | null;
  card?: boolean;
}) {
  const t = useTranslations("driverTracking");
  if (driver?.state !== "onTheWay") return null;
  const wrap = (content: ReactNode) =>
    card ? <Card className="flex min-w-0 flex-col gap-2">{content}</Card> : content;
  if (!driver.position) return wrap(<p className="text-sm text-muted">{t("noPosition")}</p>);
  return <OnMap position={driver.position} destination={driver.destination} wrap={wrap} />;
}

function OnMap({
  position,
  destination,
  wrap,
}: {
  position: Position;
  destination: DeliveryDriverView["destination"];
  wrap: (content: ReactNode) => ReactNode;
}) {
  const t = useTranslations("driverTracking");
  const [drawable, setDrawable] = useState(false);
  useEffect(() => {
    let active = true;
    void canDrawMap().then((found) => {
      if (active) setDrawable(found);
    });
    return () => {
      active = false;
    };
  }, []);
  if (!drawable) return null;

  const today = isTunisToday(position.atUtc);
  return wrap(
    <div className="flex min-w-0 flex-col gap-1">
      <DriverMap
        position={position}
        destination={destination}
        onUnavailable={() => setDrawable(false)}
      />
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
    </div>,
  );
}
