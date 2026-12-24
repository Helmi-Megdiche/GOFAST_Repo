"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@fastgo/ui";
import { pricingPort } from "@/lib/data";
import type { ZoneOutline } from "@/lib/data/ports";
import type { Pin } from "@/lib/order/map-pin";
import { boundsOf } from "@/lib/zones/outline-map";
import StreetMap, { type StreetMapHandle } from "../map/street-map";

/**
 * CMD-02 (GH-163): the pin of an address on the API. Optional; it decides the délégation (R201), so
 * the zone check is the caller's. Without a map only a line says an agent confirms the address.
 */
export default function PinMap({
  label,
  text,
  zoneId,
  pin,
  onPin,
}: {
  /** The name of the address field. */
  label: string;
  /** The typed address: when it changes after the pin, the pin has to be looked at again. */
  text: string;
  zoneId: string | undefined;
  pin: Pin | null;
  onPin: (pin: Pin | null) => void;
}) {
  const t = useTranslations("order.address.map");
  const address = useTranslations("order.address");
  // undefined: being read; null: cannot be read, the map then opens on the country.
  const [outlines, setOutlines] = useState<ZoneOutline[] | null | undefined>(undefined);
  const [handle, setHandle] = useState<StreetMapHandle | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [placed, setPlaced] = useState("");
  const moves = useRef(0);
  /** The address the pin was placed for (the saved draft's own at the opening). */
  const [placedFor, setPlacedFor] = useState(text);
  // An address typed after its pin (an empty field when it was placed) is not another address.
  const textChanged = pin !== null && placedFor.trim() !== "" && text.trim() !== placedFor.trim();

  useEffect(() => {
    let active = true;
    void pricingPort()
      .loadOutlines()
      .then((found) => {
        if (active) setOutlines(found);
      });
    return () => {
      active = false;
    };
  }, []);

  const outline = useMemo(
    () => outlines?.find((zone) => zone.id === zoneId)?.outline ?? null,
    [outlines, zoneId],
  );
  const bounds = useMemo(
    () => (outlines ? boundsOf(outlines.map((zone) => zone.outline)) : null),
    [outlines],
  );

  function move(next: Pin | null) {
    const run = ++moves.current;
    setPlaced("");
    setPlacedFor(text);
    onPin(next);
    if (!next || !handle) return;
    // After the map has moved to the pin, if it has to.
    requestAnimationFrame(() => {
      void handle.streetNear(next).then((street) => {
        if (run !== moves.current) return;
        setPlaced(street ? t("placedNear", { street }) : t("placed"));
      });
    });
  }

  if (unavailable) {
    // A pin placed before is still sent: said, and it can be taken off without the map.
    return pin ? (
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-xs text-muted">{textChanged ? t("checkPin") : address("pinText")}</p>
        <Button type="button" variant="secondary" size="sm" onClick={() => onPin(null)}>
          {t("remove")}
        </Button>
      </div>
    ) : (
      <p className="text-xs text-muted">{t("unavailable")}</p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-2xs text-muted">{t("help")}</p>
      {outlines === undefined ? (
        <div className="h-55 w-full animate-pulse rounded-lg bg-fill sm:h-65" />
      ) : (
        <StreetMap
          label={t("label", { field: label })}
          outline={outline}
          bounds={bounds}
          marker={pin ? { position: pin, label: t("pin", { field: label }) } : null}
          onPin={move}
          onReady={setHandle}
          onUnavailable={() => setUnavailable(true)}
        />
      )}
      {handle ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="self-start"
          onClick={() => move(pin ? null : handle.centre())}
        >
          {pin ? t("remove") : t("placeAtCentre")}
        </Button>
      ) : null}
      <p
        role="status"
        data-testid="pin-placed"
        className={`text-xs ${textChanged ? "font-medium text-ink" : "text-muted"}`}
      >
        {textChanged ? t("checkPin") : pin ? placed : ""}
      </p>
    </div>
  );
}
