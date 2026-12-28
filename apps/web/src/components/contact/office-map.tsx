"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { MapFrame, useStreetMap } from "@fastgo/ui/address/street-map-base";
import type { HeadOffice } from "@/lib/data/ports";

/** Streets and buildings, enough to find the door. */
const OFFICE_ZOOM = 15;

/**
 * FE-12: the head office on the street map, read only. The marker is a picture with a name; the address is written beside the map. Without
 * the tile file or WebGL, `onUnavailable`: the caller then draws nothing.
 */
export default function OfficeMap({
  point,
  onUnavailable,
}: {
  point: HeadOffice["point"];
  onUnavailable: () => void;
}) {
  const t = useTranslations("contact.office");
  const { lat, lng } = point;
  const at = useRef<[number, number]>([lng, lat]);
  const { box, state } = useStreetMap({
    label: t("mapLabel"),
    onUnavailable,
    view: () => ({ center: at.current, zoom: OFFICE_ZOOM }),
  });

  const label = t("mapLabel");
  useEffect(() => {
    if (!state) return;
    const element = document.createElement("div");
    element.dataset.testid = "office-marker";
    element.setAttribute("role", "img");
    element.setAttribute("aria-label", label);
    element.className =
      "size-5 rounded-full border-[3px] border-white bg-orange ring-1 ring-navy/40";
    const marker = new state.gl.Marker({ element }).setLngLat([lng, lat]).addTo(state.map);
    return () => void marker.remove();
  }, [state, lng, lat, label]);

  return <MapFrame testId="office-map" box={box} map={state?.map ?? null} />;
}
