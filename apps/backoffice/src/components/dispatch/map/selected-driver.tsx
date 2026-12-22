"use client";

import { useTranslations } from "next-intl";
import { Button, Icon, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { MapDriver, MapRide } from "@/lib/dispatch-map";
import { Name } from "../../format";
import { MarkerDot, lostOf, useDriverWords } from "./marker";
import type { MapData } from "./use-map-data";

/** The chosen driver, under the drawing: who, in what state, how old the position is, and the rides with their order pages. */
export function SelectedDriver({
  driver,
  rides,
  data,
  now,
  onClose,
}: {
  driver: MapDriver;
  rides: readonly MapRide[];
  data: NonNullable<MapData["data"]>;
  now: number;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.dispatch.map");
  const vehicles = useTranslations("backoffice.dispatch.drivers.vehicles");
  const drivers = useTranslations("backoffice.dispatch.drivers");
  const words = useDriverWords(data, now);
  return (
    <section aria-label={t("driver.label")} className="border-t border-line px-4 py-3">
      <div className="flex items-start gap-3">
        <MarkerDot
          state={driver.state}
          lost={lostOf(driver, data, now)}
          name={driver.name}
          className="mt-0.5"
        />
        <div className="min-w-0 flex-1 text-sm">
          <h3 className="text-h4">
            <Name>{words.name(driver)}</Name>
          </h3>
          <p>
            {t("driver.vehicleState", {
              vehicle: driver.vehicle_kind ? vehicles(driver.vehicle_kind) : drivers("vehicleNone"),
              state: words.state(driver),
            })}
          </p>
          <p className="text-muted">{words.age(driver)}</p>
        </div>
        <Button
          variant="ghost"
          className="size-11 px-0"
          aria-label={t("driver.close")}
          onClick={onClose}
        >
          <Icon name="x" />
        </Button>
      </div>
      {rides.length === 0 ? (
        <p className="mt-2 text-sm text-muted">{t("driver.noRide")}</p>
      ) : (
        <ul aria-label={t("driver.rides")} className="mt-2 flex flex-col">
          {rides.map((ride) => (
            <li
              key={ride.mission_id}
              className="flex flex-wrap items-center justify-between gap-x-3 border-t border-row-line py-1.5 text-sm"
            >
              <span className="flex flex-col">
                <span>
                  {t.rich(ride.kind === "pickup" ? "driver.pickupLine" : "driver.deliveryLine", {
                    code: () => <Ltr mono>{ride.tracking_number}</Ltr>,
                  })}
                </span>
                {/* The arrow follows the reading direction, as the catalog of the queue writes it. */}
                <RouteText from={ride.pickup.zone_name} to={ride.delivery.zone_name} />
              </span>
              <Link
                href={`/commandes/${ride.order_id}`}
                aria-label={t("driver.orderAria", { code: ride.tracking_number })}
                className="inline-flex min-h-11 items-center font-semibold text-orange-dark underline"
              >
                {t("driver.order")}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RouteText({ from, to }: { from: string | null; to: string | null }) {
  const t = useTranslations("backoffice.dispatch");
  const unknown = t("map.noZone");
  return (
    <span className="text-muted">
      {t("queue.route", { from: from ?? unknown, to: to ?? unknown })}
    </span>
  );
}
