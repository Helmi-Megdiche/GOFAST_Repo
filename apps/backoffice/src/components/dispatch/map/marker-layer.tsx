"use client";

import { useTranslations } from "next-intl";
import { Ltr, cn } from "@fastgo/ui";
import {
  layoutMarkers,
  project,
  targetOf,
  toPixel,
  type MapDriver,
  type MapRide,
  type Size,
  type View,
  type XY,
} from "@/lib/dispatch-map";
import { MarkerDot, lostOf, useDriverWords } from "./marker";
import type { MapData } from "./use-map-data";

/** The two ends of a route drawn in full: the selected driver's rides, or the selected waiting order. */
export type Route = { id: string; pickup: XY | null; delivery: XY | null };

const MARKER_GAP = 34;

const at = (p: XY) => ({ insetInlineStart: p.x, top: p.y });
const CENTERED = "absolute -translate-x-1/2 -translate-y-1/2";

function Stop({ kind, point, small }: { kind: "pickup" | "delivery"; point: XY; small?: boolean }) {
  return (
    <span
      data-stop={kind}
      data-small={small ? "" : undefined}
      className={cn(
        CENTERED,
        "rounded-full",
        kind === "pickup" ? "border-surface bg-ink" : "border-ink bg-surface",
        small
          ? "size-2.5 border"
          : kind === "pickup"
            ? "size-4 border-2"
            : "size-[18px] border-[3px]",
      )}
      style={at(point)}
    />
  );
}

export function MarkerLayer({
  data,
  now,
  view,
  size,
  routes,
  rides,
  selected,
  glide,
  onSelect,
  onCluster,
}: {
  data: NonNullable<MapData["data"]>;
  now: number;
  view: View;
  size: Size;
  routes: readonly Route[];
  /** The rides shown as a small dot only. */
  rides: readonly MapRide[];
  selected: string | null;
  /** A marker moved by new data slides to its place; a change of view is immediate. */
  glide: boolean;
  onSelect: (driverId: string) => void;
  onCluster: (driverIds: string[]) => void;
}) {
  const words = useDriverWords(data, now);
  const px = (p: XY) => toPixel(p, view, size);
  const located = data.map.drivers.flatMap((driver) =>
    driver.position ? [{ driver, id: driver.driver_id, ...px(project(driver.position)) }] : [],
  );
  const { places, clusters } = layoutMarkers(located, MARKER_GAP, size, selected);
  const t = useTranslations("backoffice.dispatch.map");
  // A cluster has more than four members: three are named, the others counted.
  const clusterLabel = (ids: readonly string[]) => {
    const [first, second, third] = located
      .filter((m) => ids.includes(m.id))
      .map((m) => words.name(m.driver));
    return t("cluster", {
      count: ids.length,
      first: first!,
      second: second!,
      third: third!,
      more: ids.length - 3,
    });
  };

  return (
    <>
      <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full">
        {routes.map(({ id, pickup, delivery }) => {
          if (!pickup || !delivery) return null;
          const a = px(pickup);
          const b = px(delivery);
          // A light bend, as in the mockup: it is a link between two points, not a road.
          const bend = {
            x: (a.x + b.x) / 2 + (b.y - a.y) / 8,
            y: (a.y + b.y) / 2 - (b.x - a.x) / 8,
          };
          return (
            <path
              key={id}
              data-testid="map-route"
              d={`M${a.x} ${a.y}Q${bend.x} ${bend.y} ${b.x} ${b.y}`}
              fill="none"
              strokeWidth="2.5"
              strokeDasharray="6 5"
              strokeLinecap="round"
              className="stroke-ink"
            />
          );
        })}
      </svg>
      <div aria-hidden="true" className="pointer-events-none absolute inset-0">
        {rides.map((ride) => {
          const point = targetOf(ride).point;
          return point ? (
            <Stop key={ride.mission_id} kind={ride.kind} point={px(project(point))} small />
          ) : null;
        })}
        {routes.map((route) => (
          <span key={route.id}>
            {route.pickup ? <Stop kind="pickup" point={px(route.pickup)} /> : null}
            {route.delivery ? <Stop kind="delivery" point={px(route.delivery)} /> : null}
          </span>
        ))}
      </div>
      {located.map(({ driver, id }: { driver: MapDriver; id: string }) => {
        const chosen = id === selected;
        const place = places.get(id);
        if (!place) return null;
        return (
          <button
            key={id}
            type="button"
            data-driver={id}
            aria-pressed={chosen}
            aria-label={words.label(driver)}
            title={words.name(driver)}
            onClick={() => onSelect(id)}
            className={cn(
              CENTERED,
              "flex size-11 cursor-pointer items-center justify-center rounded-full",
              chosen ? "z-20" : "z-10",
              glide && "motion-safe:transition-[inset-inline-start,top] motion-safe:duration-700",
            )}
            style={at(place)}
          >
            <MarkerDot
              state={driver.state}
              lost={lostOf(driver, data, now)}
              name={driver.name}
              className={cn(chosen && "scale-115 outline-3 outline-offset-2 outline-orange")}
            />
          </button>
        );
      })}
      {clusters.map((cluster) => (
        <button
          key={cluster.ids[0]}
          type="button"
          data-cluster={cluster.ids[0]}
          aria-label={clusterLabel(cluster.ids)}
          onClick={() => onCluster(cluster.ids)}
          className={cn(
            CENTERED,
            "z-10 flex size-11 cursor-pointer items-center justify-center rounded-full",
          )}
          style={at(cluster)}
        >
          <span
            aria-hidden="true"
            className="flex size-9 items-center justify-center rounded-full border-2 border-surface bg-inverse text-sm font-bold text-on-inverse outline-2 outline-ink"
          >
            <Ltr>{cluster.ids.length}</Ltr>
          </span>
        </button>
      ))}
    </>
  );
}
