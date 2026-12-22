"use client";

import { cn } from "@fastgo/ui";
import { useTranslations } from "next-intl";
import { ageSeconds, initialOf, isLost, type MapDriver } from "@/lib/dispatch-map";
import type { MapData } from "./use-map-data";

export type MarkerState = MapDriver["state"] | "lost";
export const MARKER_STATES: readonly MarkerState[] = ["onRun", "free", "offered", "lost"];

// Each state differs by its shape or ring as well as its colour: full disc (on a run), open ring (free), square (offer waiting). A lost
// position keeps the shape of the state, muted, with a dashed ring. No position at all: a plain grey disc, only in the list.
const LOOK: Record<MarkerState | "none", string> = {
  onRun: "rounded-full border-2 border-surface bg-inverse text-on-inverse",
  free: "rounded-full border-[3px] border-success bg-surface text-success",
  offered: "rounded-[5px] border-2 border-surface bg-warning text-surface",
  lost: "rounded-full border-2 border-dashed border-muted bg-fill text-ink",
  none: "rounded-full border-2 border-fill bg-fill text-ink",
};

const LOST_LOOK: Record<MapDriver["state"], string> = {
  onRun:
    "rounded-full border-2 border-dashed border-muted bg-muted bg-clip-content p-0.5 text-surface",
  free: "rounded-full border-[3px] border-dashed border-muted bg-surface text-muted",
  offered:
    "rounded-[5px] border-2 border-dashed border-muted bg-muted bg-clip-content p-0.5 text-surface",
};

export function MarkerDot({
  state,
  lost,
  name,
  small,
  className,
}: {
  state: MarkerState | "none";
  name?: string;
  /** The position is lost: the state stays readable. */
  lost?: boolean;
  /** The legend's size. */
  small?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-state={state}
      data-lost={lost ? "" : undefined}
      className={cn(
        "flex shrink-0 items-center justify-center text-xs leading-none font-bold",
        small ? "size-4" : "size-[30px]",
        lost && state !== "none" && state !== "lost" ? LOST_LOOK[state] : LOOK[state],
        className,
      )}
    >
      {name === undefined ? null : initialOf(name) || "?"}
    </span>
  );
}

export const lostOf = (driver: MapDriver, data: NonNullable<MapData["data"]>, now: number) =>
  driver.position !== null && isLost(driver.position, data.map, data.receivedAt, now);

/** The words of a driver on the map: the name, the state and the age of the position. */
export function useDriverWords(data: MapData["data"], now: number) {
  const t = useTranslations("backoffice.dispatch.map");
  /** The catalog key and the numbers of a position's age; null with no position. */
  const ageOf = (driver: MapDriver) => {
    if (!driver.position || !data) return null;
    const lost = isLost(driver.position, data.map, data.receivedAt, now);
    const total = Math.floor(
      ageSeconds(driver.position.at, data.map.at, data.receivedAt, now) / 60,
    );
    const key =
      total >= 60
        ? lost
          ? ("age.lostHours" as const)
          : ("age.hours" as const)
        : lost
          ? ("age.lostMinutes" as const)
          : total < 1
            ? ("age.now" as const)
            : ("age.minutes" as const);
    return { key, values: { minutes: total % 60, hours: Math.floor(total / 60) } };
  };
  const age = (driver: MapDriver) => {
    const a = ageOf(driver);
    if (!a) return t("age.none");
    return t.rich(a.key, { ...a.values, n: (chunks) => <bdi dir="ltr">{chunks}</bdi> });
  };
  // A label of a button takes a plain string: the tags of the catalog are dropped.
  const ageText = (driver: MapDriver) => {
    const a = ageOf(driver);
    return a ? t.markup(a.key, { ...a.values, n: (chunks) => chunks }) : t("age.none");
  };

  const name = (driver: MapDriver) => driver.name || t("noName");
  // A lost position is said by the age: the state stays the driver's own.
  const state = (driver: MapDriver) => t(`states.${driver.state}`);
  return {
    name,
    state,
    age,
    label: (driver: MapDriver) =>
      t("markerAria", { name: name(driver), state: state(driver), position: ageText(driver) }),
  };
}
