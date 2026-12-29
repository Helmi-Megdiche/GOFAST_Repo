"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import type { Pin } from "@fastgo/domain";
import { Button } from "../components/button";
import type { Outline } from "./outline";
import { PinMapFrame } from "./pin-map-frame";
import { Icon } from "../components/icon";

/** A délégation's shape: what the map outlines and opens on. */
export type ZoneShape = { id: string; outline: Outline | null };

export type PinMapProps = {
  /** The name of the address field. */
  label: string;
  /** The street changed after the pin: say to look at the pin again. */
  toCheck: boolean;
  zoneId: string | undefined;
  pin: Pin | null;
  onPin: (pin: Pin | null) => void;
  /** The pin is a picked suggestion's: often the middle of the street. */
  suggested?: boolean;
  /** Whether the map is there, once known. */
  onMap?: (there: boolean) => void;
  /** The délégations' shapes, read once; null when they cannot be. */
  loadOutlines: () => Promise<ZoneShape[] | null>;
  /** A back-office screen: the texts do not speak to a customer. */
  staff?: boolean;
};

/** Whether something is being pressed: moved away now, a button would lose its click. */
function usePressed() {
  const [pressed, setPressed] = useState(() => document.querySelector(":active") !== null);
  useEffect(() => {
    if (!pressed) return;
    // After the click that follows.
    const release = () => window.setTimeout(() => setPressed(false));
    const events = ["pointerup", "pointercancel", "keyup"];
    events.forEach((name) => window.addEventListener(name, release));
    return () => events.forEach((name) => window.removeEventListener(name, release));
  }, [pressed]);
  return pressed;
}

/** One line in place of the map, not its empty room (O3): a pin placed before is still sent, so it is said and can be taken off. */
export function PinMapUnavailable({
  toCheck,
  pin,
  onPin,
  staff = false,
}: Pick<PinMapProps, "toCheck" | "pin" | "onPin" | "staff">) {
  const t = useTranslations("order.address.map");
  const address = useTranslations("order.address");
  const pressed = usePressed();
  const line = (
    <div
      data-testid="pin-map-none"
      className="flex min-h-14 items-center gap-3 rounded-lg border border-line px-3 py-1.5"
    >
      <Icon name="pin" className="flex-none text-muted" />
      <p className="min-w-0 flex-1 text-xs text-ink">
        {pin
          ? toCheck
            ? t("checkPin")
            : address("pinText")
          : t(staff ? "unavailableStaff" : "unavailable")}
      </p>
      {pin ? (
        <Button type="button" variant="secondary" size="sm" onClick={() => onPin(null)}>
          {t("remove")}
        </Button>
      ) : null}
    </div>
  );
  if (!pressed) return line;
  return (
    <PinMapFrame staff={staff}>
      <div className="absolute inset-x-0 top-0">{line}</div>
    </PinMapFrame>
  );
}

/** What stands in when the map's own code cannot be fetched: the form goes on without it. */
export function PinMapNotLoaded({
  onMap,
  ...props
}: Pick<PinMapProps, "toCheck" | "pin" | "onPin" | "staff" | "onMap">) {
  useEffect(() => {
    onMap?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- said once
  }, []);
  return <PinMapUnavailable {...props} />;
}
