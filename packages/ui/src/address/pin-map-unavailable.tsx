"use client";

import { useEffect } from "react";
import { useTranslations } from "use-intl";
import type { Pin } from "@fastgo/domain";
import { Button } from "../components/button";
import type { Outline } from "./outline";
import { PinMapFrame } from "./pin-map-frame";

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

/** In place of the map: a pin placed before is still sent, so it is said and can be taken off. */
export function PinMapUnavailable({
  toCheck,
  pin,
  onPin,
  staff = false,
}: Pick<PinMapProps, "toCheck" | "pin" | "onPin" | "staff">) {
  const t = useTranslations("order.address.map");
  const address = useTranslations("order.address");
  return (
    <PinMapFrame staff={staff}>
      <p className="text-xs text-ink">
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
