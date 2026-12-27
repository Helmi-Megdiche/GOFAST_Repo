"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import type { Pin } from "@fastgo/domain";
import { Button } from "../components/button";
import { boundsOf } from "./outline";
import { PIN_STATUS_ROOM, PinMapFrame } from "./pin-map-frame";
import { PinMapUnavailable, type PinMapProps, type ZoneShape } from "./pin-map-unavailable";
import StreetMap, { type StreetMapHandle } from "./street-map";

/**
 * CMD-02 (GH-163): the pin of an address on the API. Optional; it decides the délégation (R201), so
 * the zone check is the caller's. Without a map only a line says so.
 */
export default function PinMap({
  label,
  toCheck,
  zoneId,
  pin,
  onPin,
  suggested,
  onMap,
  loadOutlines,
  staff = false,
}: PinMapProps) {
  const t = useTranslations("order.address.map");
  // undefined: being read; null: cannot be read, the map then opens on the country.
  const [outlines, setOutlines] = useState<ZoneShape[] | null | undefined>(undefined);
  const [handle, setHandle] = useState<StreetMapHandle | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [placed, setPlaced] = useState("");
  const moves = useRef(0);

  useEffect(() => {
    let active = true;
    void loadOutlines().then((found) => {
      if (active) setOutlines(found);
    });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once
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

  if (unavailable) return <PinMapUnavailable {...{ toCheck, pin, onPin, staff }} />;

  // The map's code or the zones are still on their way.
  if (outlines === undefined) return <PinMapFrame staff={staff} />;

  return (
    <div className="flex flex-col gap-2">
      <p className="text-2xs text-muted">{t(staff ? "helpStaff" : "help")}</p>
      <StreetMap
        label={t("label", { field: label })}
        outline={outline}
        bounds={bounds}
        marker={pin ? { position: pin, label: t("pin", { field: label }) } : null}
        onPin={move}
        onReady={(ready) => {
          setHandle(ready);
          onMap?.(true);
        }}
        onUnavailable={() => {
          setUnavailable(true);
          onMap?.(false);
        }}
      />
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
      ) : (
        <div className="h-9" />
      )}
      <p
        role="status"
        data-testid="pin-placed"
        className={`${PIN_STATUS_ROOM} ${toCheck || (pin && suggested) ? "font-medium text-ink" : "text-muted"}`}
      >
        {toCheck ? t("checkPin") : pin ? (suggested ? t("moveToDoor") : placed) : ""}
      </p>
    </div>
  );
}
