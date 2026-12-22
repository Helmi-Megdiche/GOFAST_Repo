"use client";

import { useTranslations } from "next-intl";
import { Button, Icon, cn } from "@fastgo/ui";
import type { MapDriver } from "@/lib/dispatch-map";
import { Name } from "../../format";
import { MarkerDot, lostOf, useDriverWords } from "./marker";
import type { MapData } from "./use-map-data";

/** The members of the cluster opened on the map, each a button: drivers at one place can be chosen even at the closest zoom. */
export function ClusterList({
  drivers,
  data,
  now,
  selected,
  onSelect,
  onClose,
}: {
  drivers: readonly MapDriver[];
  data: NonNullable<MapData["data"]>;
  now: number;
  selected: string | null;
  onSelect: (driverId: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.dispatch.map");
  const words = useDriverWords(data, now);
  const title = t("clusterTitle", { count: drivers.length });
  return (
    <section aria-label={title} className="border-t border-line">
      <div className="flex items-center justify-between gap-3 px-4 py-1">
        <h3 className="text-h4">{title}</h3>
        <Button
          variant="ghost"
          className="size-11 px-0"
          aria-label={t("clusterClose")}
          onClick={onClose}
        >
          <Icon name="x" />
        </Button>
      </div>
      <ul className="max-h-64 overflow-y-auto">
        {drivers.map((driver) => (
          <li key={driver.driver_id} className="border-t border-row-line">
            <button
              type="button"
              data-cluster-member=""
              data-driver-row={driver.driver_id}
              aria-pressed={selected === driver.driver_id}
              onClick={() => onSelect(driver.driver_id)}
              className={cn(
                "flex min-h-14 w-full cursor-pointer items-center gap-3 px-4 py-2 text-start text-sm focus-visible:-outline-offset-2",
                selected === driver.driver_id && "bg-orange-light",
              )}
            >
              <MarkerDot state={driver.state} lost={lostOf(driver, data, now)} name={driver.name} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="font-semibold">
                  <Name>{words.name(driver)}</Name>
                </span>
                <span className="text-muted">{words.age(driver)}</span>
              </span>
              <span className="text-xs font-semibold">{words.state(driver)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
