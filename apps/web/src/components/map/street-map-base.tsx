"use client";

import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useLocale, useTranslations } from "next-intl";
import type * as MapLibreModule from "maplibre-gl";
import type { Map as GlMap, MapOptions } from "maplibre-gl";
import { useTheme } from "@fastgo/ui";
import { streetStyle } from "@/lib/map/style";
import { hasTiles } from "@/lib/map/tiles";
import { TUNISIA_BOUNDS } from "@/lib/order/map-pin";
import type { Bounds } from "@/lib/zones/outline-map";
import { OsmCredit } from "./osm-credit";

/** What the street maps share (the address pin, the driver): loading, creation, theme and frame. */

type MapLibre = typeof MapLibreModule;

let loaded: Promise<MapLibre> | null = null;

/** MapLibre, fetched only once the tile file is known to be there; its worker is ours (CSP). */
function loadMapLibre(): Promise<MapLibre> {
  loaded ??= Promise.all([import("maplibre-gl"), import("pmtiles")])
    .then(([gl, { Protocol }]) => {
      gl.setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url).href);
      gl.addProtocol("pmtiles", new Protocol().tile);
      return gl;
    })
    .catch((error: unknown) => {
      loaded = null;
      throw error;
    });
  return loaded;
}

const hasWebGl = () => Boolean(document.createElement("canvas").getContext("webgl2"));

/** Whether a street map can be drawn here: WebGL and the tile file. MapLibre is not loaded. */
export const canDrawMap = async (): Promise<boolean> => hasWebGl() && (await hasTiles());

export const corners = (box: Bounds): [[number, number], [number, number]] => [
  [box.minLng, box.minLat],
  [box.maxLng, box.maxLat],
];

/** Reduced motion: the view jumps. */
export const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The colour of a token in the mode in force. */
export const tokenColor = (token: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(token).trim();

/**
 * Creates the map in `box`: our tile file, our worker, no outside host, no rotation, gestures that
 * leave the page's scroll alone. No map at all without the file or WebGL (`onUnavailable`). Light or
 * dark follows the theme in place. `view` says where it opens, `setup` adds what is its own.
 */
export function useStreetMap(options: {
  label: string;
  view: () => Pick<MapOptions, "center" | "zoom" | "bounds" | "fitBoundsOptions">;
  setup?: (map: GlMap) => void;
  onUnavailable: () => void;
}): { box: RefObject<HTMLDivElement | null>; state: { gl: MapLibre; map: GlMap } | null } {
  const t = useTranslations("order.address.map");
  const locale = useLocale();
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ gl: MapLibre; map: GlMap } | null>(null);
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  useEffect(() => {
    let active = true;
    let map: GlMap | null = null;
    const give = () => {
      if (!active) return;
      active = false;
      map?.remove();
      map = null;
      latest.current.onUnavailable();
    };
    void (async () => {
      if (!(await canDrawMap())) return give();
      const gl = await loadMapLibre();
      if (!active || !box.current) return;
      const created = new gl.Map({
        container: box.current,
        style: streetStyle(tokenColor, locale, window.location.origin),
        ...latest.current.view(),
        maxBounds: corners(TUNISIA_BOUNDS),
        attributionControl: false,
        cooperativeGestures: true,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        maxPitch: 0,
        locale: {
          "Map.Title": latest.current.label,
          "CooperativeGesturesHandler.WindowsHelpText": t("gestureWindows"),
          "CooperativeGesturesHandler.MacHelpText": t("gestureMac"),
          "CooperativeGesturesHandler.MobileHelpText": t("gestureTouch"),
        },
      });
      map = created;
      created.touchZoomRotate.disableRotation();
      created.keyboard.disableRotation();
      let open = false;
      // Before the first drawing an error means no map; after it, a tile that fails is left blank.
      created.on("error", () => {
        if (!open) give();
      });
      created.once("load", () => {
        if (!active) return;
        open = true;
        setState({ gl, map: created });
      });
      latest.current.setup?.(created);
    })().catch(give);
    return () => {
      active = false;
      map?.remove();
      setState(null);
    };
  }, [locale, t]);

  // ESP-07: light or dark in place. The map keeps its view, its markers and its outline, whose orange is the same in both.
  const { mode } = useTheme();
  useEffect(() => {
    if (!state) return;
    for (const layer of streetStyle(tokenColor, locale, window.location.origin).layers)
      for (const [name, value] of Object.entries(layer.paint ?? {}))
        if (name.endsWith("-color"))
          state.map.setPaintProperty(layer.id, name as "line-color", value);
  }, [state, mode, locale]);

  return { box, state };
}

const ZOOM_BUTTON =
  "flex size-10 items-center justify-center rounded-md border border-field-border bg-surface text-xl font-semibold text-ink hover:bg-fill-subtle";

/** The frame of a street map: its zoom buttons, what is drawn over it, and the OSM credit. */
export function MapFrame({
  testId,
  box,
  map,
  children,
}: {
  testId: string;
  box: RefObject<HTMLDivElement | null>;
  /** Null while it opens. */
  map: GlMap | null;
  children?: ReactNode;
}) {
  const t = useTranslations("order.address.map");
  return (
    <figure className="flex flex-col gap-1.5">
      <div
        dir="ltr"
        data-testid={testId}
        data-ready={map ? "" : undefined}
        className="relative h-55 w-full overflow-hidden rounded-lg border border-line bg-map sm:h-65"
      >
        <div ref={box} className="h-full w-full [&_canvas:focus-visible]:-outline-offset-3" />
        {map ? (
          <>
            {children}
            {/* Not half under the open list of places (CMD-02). */}
            <div className="absolute end-2 top-2 flex flex-col gap-1 group-has-[[role=combobox][aria-expanded=true]]/address:invisible">
              <button
                type="button"
                aria-label={t("zoomIn")}
                className={ZOOM_BUTTON}
                onClick={() => map.zoomIn()}
              >
                <span aria-hidden="true">+</span>
              </button>
              <button
                type="button"
                aria-label={t("zoomOut")}
                className={ZOOM_BUTTON}
                onClick={() => map.zoomOut()}
              >
                <span aria-hidden="true">−</span>
              </button>
            </div>
          </>
        ) : (
          <div aria-hidden="true" className="absolute inset-0 animate-pulse bg-fill" />
        )}
      </div>
      <OsmCredit />
    </figure>
  );
}
