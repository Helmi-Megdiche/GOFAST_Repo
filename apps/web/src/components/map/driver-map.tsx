"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import type { Map as GlMap, Marker } from "maplibre-gl";
import type { DriverPoint } from "@/lib/data/delivery-driver";
import { corners, MapFrame, still, useStreetMap } from "@fastgo/ui/address/street-map-base";

/** Without a destination the view opens on the driver, at street level. */
const STREET_ZOOM = 15;
/** The driver counts as out of the view this close to its edge. */
const EDGE_PX = 12;

const inView = (map: GlMap, at: [number, number]) => {
  const { x, y } = map.project(at);
  const { clientWidth, clientHeight } = map.getContainer();
  return x >= EDGE_PX && x <= clientWidth - EDGE_PX && y >= EDGE_PX && y <= clientHeight - EDGE_PX;
};

/** A marker that is only a picture: named for a screen reader, never a button. */
function dot(testId: string, label: string, className: string): HTMLDivElement {
  const element = document.createElement("div");
  element.dataset.testid = testId;
  element.setAttribute("role", "img");
  element.setAttribute("aria-label", label);
  element.className = `rounded-full ${className}`;
  return element;
}

/** The orange dot of the driver and the ink ring of the destination (mockup C03), as in the legend. */
export const DRIVER_DOT = "border-[3px] border-white bg-orange ring-1 ring-navy/40";
export const DESTINATION_RING = "border-[3px] border-ink bg-surface";

/**
 * SUI-06: the driver and the delivery address on the street map, read only. It opens on both; the
 * driver's dot moves with each position, and the view follows only when the driver leaves it, so a
 * person's pan or zoom stays.
 */
export default function DriverMap({
  position,
  destination,
  onUnavailable,
}: {
  position: DriverPoint;
  destination: DriverPoint | null;
  onUnavailable: () => void;
}) {
  const t = useTranslations("driverTracking");
  const latest = useRef({ position, destination });
  useEffect(() => {
    latest.current = { position, destination };
  });
  const driver = useRef<Marker | null>(null);

  const { box, state } = useStreetMap({
    label: t("mapLabel"),
    onUnavailable,
    view: () => {
      const { position: from, destination: to } = latest.current;
      if (!to) return { center: [from.lng, from.lat], zoom: STREET_ZOOM };
      return {
        bounds: corners({
          minLng: Math.min(from.lng, to.lng),
          minLat: Math.min(from.lat, to.lat),
          maxLng: Math.max(from.lng, to.lng),
          maxLat: Math.max(from.lat, to.lat),
        }),
        // Wider at the sides: the zoom buttons, and the app's back button, stand there.
        fitBoundsOptions: {
          padding: { top: 48, bottom: 48, left: 72, right: 72 },
          maxZoom: 16,
        },
      };
    },
  });

  const toLng = destination?.lng;
  const toLat = destination?.lat;
  const destinationLabel = t("destination");
  useEffect(() => {
    if (!state || toLng === undefined || toLat === undefined) return;
    const element = dot("destination-marker", destinationLabel, `size-4 ${DESTINATION_RING}`);
    const marker = new state.gl.Marker({ element }).setLngLat([toLng, toLat]).addTo(state.map);
    return () => void marker.remove();
  }, [state, toLng, toLat, destinationLabel]);

  // After the destination's, so the driver is drawn over it.
  const driverLabel = t("driverPosition");
  useEffect(() => {
    if (!state) return;
    const element = dot("driver-marker", driverLabel, `z-10 size-6 ${DRIVER_DOT}`);
    const { lng, lat } = latest.current.position;
    const marker = new state.gl.Marker({ element }).setLngLat([lng, lat]).addTo(state.map);
    driver.current = marker;
    return () => {
      marker.remove();
      driver.current = null;
    };
  }, [state, driverLabel]);

  const { lng, lat } = position;
  useEffect(() => {
    const marker = driver.current;
    if (!state || !marker) return;
    const from = marker.getLngLat();
    const was = inView(state.map, [from.lng, from.lat]);
    marker.setLngLat([lng, lat]);
    if (was && !inView(state.map, [lng, lat]))
      state.map.easeTo({ center: [lng, lat], ...(still() ? { duration: 0 } : {}) });
  }, [state, lng, lat]);

  return <MapFrame testId="driver-map" box={box} map={state?.map ?? null} />;
}
