"use client";

import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { Icon } from "../components/icon";
import { OsmCredit } from "./osm-credit";

/** Two lines below the wide layout, where "move the pin to the door" and "check the pin" wrap. */
export const PIN_STATUS_ROOM = "min-h-[2lh] text-xs lg:min-h-lh";

/**
 * The room the pin's map takes, kept while it loads and when there is no map: what is below, such
 * as a form's button, never moves under a click. Apart from `pin-map.tsx`, which loads MapLibre.
 */
export function PinMapFrame({
  children,
  staff = false,
}: {
  children?: ReactNode;
  /** A back-office screen: its own help line. */
  staff?: boolean;
}) {
  const t = useTranslations("order.address.map");
  return (
    <div className="relative" data-testid="pin-map-frame">
      {/* The same lines as the open map: help, map, credit, button, status. */}
      <div aria-hidden="true" className="invisible flex flex-col gap-2">
        <p className="text-2xs">{t(staff ? "helpStaff" : "help")}</p>
        <figure className="flex flex-col gap-1.5">
          <div className="h-55 sm:h-65" />
          <OsmCredit />
        </figure>
        <div className="h-9" />
        <p className={PIN_STATUS_ROOM} />
      </div>
      {children ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 rounded-lg border border-line bg-surface p-4 text-center">
          <span className="flex size-11 items-center justify-center rounded-full bg-fill text-muted">
            <Icon name="pin" />
          </span>
          {children}
        </div>
      ) : (
        <div className="absolute inset-0 animate-pulse rounded-lg bg-fill" />
      )}
    </div>
  );
}
