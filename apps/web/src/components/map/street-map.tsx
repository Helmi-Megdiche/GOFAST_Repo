"use client";

import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type * as MapLibreModule from "maplibre-gl";
import type { GeoJSONSource, Map as GlMap, Marker } from "maplibre-gl";
import { useTheme } from "@fastgo/ui";
import { nameKeys, ROADS_LAYER, streetStyle } from "@/lib/map/style";
import { hasTiles } from "@/lib/map/tiles";
import { TUNISIA_BOUNDS, type Pin } from "@/lib/order/map-pin";
import { boundsOf, type Bounds, type Outline } from "@/lib/zones/outline-map";
import { OsmCredit } from "./osm-credit";

type MapLibre = typeof MapLibreModule;

/** The zoom of a placed pin: streets and buildings, enough to find a door. */
const PIN_ZOOM = 16;
/** Below this, a placed pin is zoomed to. */
const DOOR_ZOOM = 15;
/** One arrow key moves the marker this far on the screen; with Shift, further. */
const KEY_STEP_PX = 6;
const KEY_STEP_SHIFT_PX = 30;
/** A keyboard move is told this long after the last key. */
const KEY_DELAY_MS = 500;
/** The marker moved by keyboard is kept this far inside the map. */
const EDGE_PX = 32;
const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

export type StreetMapHandle = {
  centre(): Pin;
  /** The name of the street drawn nearest to a place, in the page's language, or null. */
  streetNear(position: Pin): Promise<string | null>;
};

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

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const inTunisia = ({ lng, lat }: { lng: number; lat: number }): Pin => ({
  x: clamp(lng, TUNISIA_BOUNDS.minLng, TUNISIA_BOUNDS.maxLng),
  y: clamp(lat, TUNISIA_BOUNDS.minLat, TUNISIA_BOUNDS.maxLat),
});
const corners = (box: Bounds): [[number, number], [number, number]] => [
  [box.minLng, box.minLat],
  [box.maxLng, box.maxLat],
];
const shape = (outline: Outline | null) => ({
  type: "Feature" as const,
  properties: {},
  geometry: { type: "MultiPolygon" as const, coordinates: outline ?? [] },
});
const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The distance from a point to a segment, in screen pixels. */
function distance(p: [number, number], a: [number, number], b: [number, number]): number {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const along = clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1), 0, 1);
  return Math.hypot(p[0] - a[0] - along * dx, p[1] - a[1] - along * dy);
}

async function streetNear(map: GlMap, position: Pin, locale: string): Promise<string | null> {
  // The tiles under the new place may still be drawing.
  await new Promise<void>((resolve) => {
    map.once("idle", () => resolve());
    map.triggerRepaint();
  });
  const at = map.project([position.x, position.y]);
  const found = map.queryRenderedFeatures(
    [
      [at.x - 24, at.y - 24],
      [at.x + 24, at.y + 24],
    ],
    { layers: [ROADS_LAYER] },
  );
  let best: { name: string; far: number } | null = null;
  for (const { geometry, properties } of found) {
    const name: unknown = nameKeys(locale)
      .map((key): unknown => properties[key])
      .find((value) => value != null);
    if (typeof name !== "string" || name === "") continue;
    const lines =
      geometry.type === "LineString"
        ? [geometry.coordinates]
        : geometry.type === "MultiLineString"
          ? geometry.coordinates
          : [];
    for (const line of lines) {
      const points = line.map((point: number[]): [number, number] => {
        const { x, y } = map.project([point[0]!, point[1]!]);
        return [x, y];
      });
      for (let i = 1; i < points.length; i += 1) {
        const far = distance([at.x, at.y], points[i - 1]!, points[i]!);
        if (!best || far < best.far) best = { name, far };
      }
    }
  }
  return best?.name ?? null;
}

/** The marker's button: a 44 px hit area around an orange dot with a white ring (W11). */
function markerButton(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.testid = "map-pin";
  button.className = "flex size-11 cursor-grab touch-none items-center justify-center rounded-full";
  const dot = document.createElement("span");
  dot.className = "size-5 rounded-full border-[3px] border-white bg-orange ring-1 ring-navy/40";
  button.append(dot);
  return button;
}

/** The colour of a token in the mode in force. */
const tokenColor = (token: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(token).trim();

const ZOOM_BUTTON =
  "flex size-10 items-center justify-center rounded-md border border-field-border bg-surface text-xl font-semibold text-ink hover:bg-fill-subtle";

/**
 * The street map of the address pin (CMD-02): our tile file, our worker, no outside host. No map at
 * all without the file or WebGL (`onUnavailable`): never a marker on an empty ground. It opens on the
 * marker, else on `outline`, else on `bounds`; a new `outline` moves the view while there is no
 * marker. A click, a drag or the arrow keys on the marker say where it goes (`onPin`).
 */
export default function StreetMap({
  label,
  outline,
  bounds,
  marker,
  onPin,
  onReady,
  onUnavailable,
}: {
  label: string;
  /** Drawn thin. */
  outline: Outline | null;
  bounds: Bounds | null;
  marker: { position: Pin; label: string } | null;
  onPin: (position: Pin) => void;
  onReady: (handle: StreetMapHandle) => void;
  onUnavailable: () => void;
}) {
  const t = useTranslations("order.address.map");
  const locale = useLocale();
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ gl: MapLibre; map: GlMap } | null>(null);
  const markerRef = useRef<Marker | null>(null);
  /** The outline the view last answered to. */
  const viewed = useRef<Outline | null>(null);
  // What the map's own listeners and the opening read, without creating the map again.
  const latest = useRef({ label, outline, bounds, marker, onPin, onReady, onUnavailable });
  useEffect(() => {
    latest.current = { label, outline, bounds, marker, onPin, onReady, onUnavailable };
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
      if (!hasWebGl() || !(await hasTiles())) return give();
      const gl = await loadMapLibre();
      if (!active || !box.current) return;
      const { marker: pin, outline: shown, bounds: all, label: name } = latest.current;
      const fit = boundsOf([shown]) ?? all ?? TUNISIA_BOUNDS;
      viewed.current = shown;
      const created = new gl.Map({
        container: box.current,
        style: streetStyle(tokenColor, locale, window.location.origin),
        ...(pin
          ? { center: [pin.position.x, pin.position.y], zoom: PIN_ZOOM }
          : { bounds: corners(fit), fitBoundsOptions: { padding: 16 } }),
        maxBounds: corners(TUNISIA_BOUNDS),
        attributionControl: false,
        cooperativeGestures: true,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        maxPitch: 0,
        locale: {
          "Map.Title": name,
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
      created.on("click", (event) => {
        // The second click of a double click: the view is already moving to the first one.
        if (event.originalEvent.detail > 1) return;
        const target = event.originalEvent.target as Element | null;
        if (target?.closest(".maplibregl-marker")) return;
        latest.current.onPin(inTunisia(event.lngLat));
      });
      created.once("load", () => {
        if (!active) return;
        open = true;
        created.addSource("outline", { type: "geojson", data: shape(latest.current.outline) });
        created.addLayer({
          id: "outline",
          type: "line",
          source: "outline",
          paint: {
            "line-color": tokenColor("--fg-orange"),
            "line-width": 1.5,
          },
        });
        setState({ gl, map: created });
        latest.current.onReady({
          centre: () => inTunisia(created.getCenter()),
          streetNear: (position) => streetNear(created, position, locale),
        });
      });
    })().catch(give);
    return () => {
      active = false;
      map?.remove();
      setState(null);
    };
  }, [locale, t]);

  // ESP-07: light or dark in place. The map keeps its view, its marker and its outline, whose orange is the same in both.
  const { mode } = useTheme();
  useEffect(() => {
    if (!state) return;
    for (const layer of streetStyle(tokenColor, locale, window.location.origin).layers)
      for (const [name, value] of Object.entries(layer.paint ?? {}))
        if (name.endsWith("-color"))
          state.map.setPaintProperty(layer.id, name as "line-color", value);
  }, [state, mode, locale]);

  const has = marker != null;
  const x = marker?.position.x;
  const y = marker?.position.y;
  const markerLabel = marker?.label;

  // The marker, its drag and its keys.
  useEffect(() => {
    if (!state || !has) return;
    const { gl, map } = state;
    const element = markerButton();
    const { position } = latest.current.marker!;
    const pin = new gl.Marker({ element, draggable: true })
      .setLngLat([position.x, position.y])
      .addTo(map);
    markerRef.current = pin;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const forget = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const tell = () => {
      forget();
      latest.current.onPin(inTunisia(pin.getLngLat()));
    };
    pin.on("dragstart", forget);
    pin.on("dragend", tell);
    element.addEventListener("keydown", (event) => {
      const arrow = ARROWS[event.key];
      if (!arrow || event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.shiftKey ? KEY_STEP_SHIFT_PX : KEY_STEP_PX;
      const from = map.project(pin.getLngLat());
      const to = inTunisia(map.unproject([from.x + arrow[0] * step, from.y + arrow[1] * step]));
      pin.setLngLat([to.x, to.y]);
      const at = map.project(pin.getLngLat());
      const { clientWidth, clientHeight } = map.getContainer();
      const over = (value: number, size: number) =>
        value < EDGE_PX ? value - EDGE_PX : value > size - EDGE_PX ? value - size + EDGE_PX : 0;
      const pan: [number, number] = [over(at.x, clientWidth), over(at.y, clientHeight)];
      if (pan[0] || pan[1]) map.panBy(pan, { duration: 0 });
      forget();
      timer = setTimeout(tell, KEY_DELAY_MS);
    });
    // Leaving the marker (Continue clicked right after a key) tells the move at once.
    element.addEventListener("blur", () => {
      if (timer) tell();
    });
    return () => {
      // First: removing a focused element blurs it, and a removed pin must not come back.
      forget();
      pin.remove();
      markerRef.current = null;
    };
  }, [state, has]);

  useEffect(() => {
    markerRef.current?.getElement().setAttribute("aria-label", markerLabel ?? "");
  }, [state, has, markerLabel]);

  // A placed or moved pin: the marker follows, and a far view comes to it.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!state) {
      shown.current = null;
      return;
    }
    const key = x === undefined || y === undefined ? "" : `${x},${y}`;
    const before = shown.current;
    shown.current = key;
    if (x === undefined || y === undefined) return;
    markerRef.current?.setLngLat([x, y]);
    if (before === null || before === key) return;
    // A pin set from outside (a suggestion, a saved address) may be out of the view.
    if (state.map.getZoom() >= DOOR_ZOOM && state.map.getBounds().contains([x, y])) return;
    state.map.easeTo({ center: [x, y], zoom: PIN_ZOOM, ...(still() ? { duration: 0 } : {}) });
  }, [state, x, y]);

  // A new délégation: drawn, and shown while no pin says where the address is. It may have been
  // picked while the map was still opening.
  useEffect(() => {
    if (!state) return;
    state.map.getSource<GeoJSONSource>("outline")?.setData(shape(outline));
    if (viewed.current === outline) return;
    viewed.current = outline;
    const fit = boundsOf([outline]);
    if (latest.current.marker || !fit) return;
    state.map.fitBounds(corners(fit), { padding: 16, ...(still() ? { duration: 0 } : {}) });
  }, [state, outline]);

  return (
    <figure className="flex flex-col gap-1.5">
      <div
        dir="ltr"
        data-testid="street-map"
        data-ready={state ? "" : undefined}
        className="relative h-55 w-full overflow-hidden rounded-lg border border-line bg-map sm:h-65"
      >
        <div ref={box} className="h-full w-full [&_canvas:focus-visible]:-outline-offset-3" />
        {state ? (
          <>
            {marker ? null : (
              <span
                aria-hidden="true"
                data-testid="map-crosshair"
                className="pointer-events-none absolute inset-0 flex items-center justify-center"
              >
                <span className="absolute h-0.5 w-6 bg-ink" />
                <span className="absolute h-6 w-0.5 bg-ink" />
              </span>
            )}
            {/* Not half under the open list of places (CMD-02). */}
            <div className="absolute end-2 top-2 flex flex-col gap-1 group-has-[[role=combobox][aria-expanded=true]]/address:invisible">
              <button
                type="button"
                aria-label={t("zoomIn")}
                className={ZOOM_BUTTON}
                onClick={() => state.map.zoomIn()}
              >
                <span aria-hidden="true">+</span>
              </button>
              <button
                type="button"
                aria-label={t("zoomOut")}
                className={ZOOM_BUTTON}
                onClick={() => state.map.zoomOut()}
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
