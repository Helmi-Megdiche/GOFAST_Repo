"use client";

import { useTranslations } from "next-intl";
import { Card, cn } from "@fastgo/ui";
import { Name } from "../../format";
import { Loading } from "../../orders/read-states";
import { MarkerDot, lostOf, useDriverWords } from "./marker";
import type { MapData } from "./use-map-data";

/** The drivers on duty, under the map: its text alternative, and the only place of a driver with no position yet. No phone (DR19). */
export function OnDutyList({
  map,
  selected,
  onSelect,
}: {
  map: MapData;
  selected: string | null;
  onSelect: (driverId: string) => void;
}) {
  const t = useTranslations("backoffice.dispatch.map");
  const vehicles = useTranslations("backoffice.dispatch.drivers.vehicles");
  const { data, now } = map;
  const words = useDriverWords(data, now);
  // The error and its retry are in the map card: nothing to repeat here.
  if (map.failed) return null;
  return (
    <>
      <h2 className="text-h4">{t("onDutyTitle")}</h2>
      {!data ? (
        <Loading>{t("loading")}</Loading>
      ) : data.map.drivers.length === 0 ? (
        <p className="text-muted">{t("onDutyEmpty")}</p>
      ) : (
        <Card flush>
          <ul aria-label={t("onDutyTitle")}>
            {data.map.drivers.map((driver) => {
              return (
                <li key={driver.driver_id} className="border-b border-row-line last:border-b-0">
                  <button
                    type="button"
                    data-driver-row={driver.driver_id}
                    aria-pressed={selected === driver.driver_id}
                    onClick={() => onSelect(driver.driver_id)}
                    className={cn(
                      "flex min-h-14 w-full cursor-pointer items-center gap-3 px-4 py-2 text-start text-sm focus-visible:-outline-offset-2",
                      selected === driver.driver_id && "bg-orange-light",
                    )}
                  >
                    <MarkerDot
                      state={driver.position ? driver.state : "none"}
                      lost={lostOf(driver, data, now)}
                      name={driver.name}
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="font-semibold">
                        {driver.vehicle_kind ? (
                          t.rich("nameVehicle", {
                            driver: () => <Name>{words.name(driver)}</Name>,
                            muted: (chunks) => (
                              <span className="font-normal text-muted">{chunks}</span>
                            ),
                            vehicle: vehicles(driver.vehicle_kind),
                          })
                        ) : (
                          <Name>{words.name(driver)}</Name>
                        )}
                      </span>
                      <span className="text-muted">{words.age(driver)}</span>
                    </span>
                    <span className="text-xs font-semibold">{words.state(driver)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </>
  );
}
