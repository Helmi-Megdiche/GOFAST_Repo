"use client";

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Card, cn } from "@fastgo/ui";
import {
  FIT_MIN_SPAN,
  ZOOM_STEP,
  boundsOf,
  clampView,
  fitBesideControls,
  fitView,
  isInside,
  outlinePath,
  outlinePoints,
  placeLabels,
  project,
  toPixel,
  viewBoxOf,
  zoomView,
  type Size,
  type View,
  type XY,
} from "@/lib/dispatch-map";
import { unproject, zoneName, type LngLat, type Locale, type ZoneOnMap } from "@/lib/zones";
import { MapControl, OsmCredit } from "../map/controls";
import { useBoxSize, usePanZoom } from "../map/use-pan-zoom";

export type Corner = LngLat & { id: number };

/** What the map needs while a zone is drawn. */
export type MapDrawing = {
  corners: readonly Corner[];
  /** The zone being redrawn: its old outline is replaced by the corners. */
  zoneId: string | null;
  /** The old outline is kept as a faint guide (a délégation outline cannot be edited corner by corner). */
  guide: boolean;
  crossing: readonly number[];
  onAdd: (point: LngLat) => void;
  onMove: (id: number, point: LngLat) => void;
  onRemove: (id: number) => void;
  /** A write is on its way: the corners stay as they are. */
  locked: boolean;
};

/** The Grand Tunis (D1): where the map stands with no zone yet, and how far it can be moved to draw a new one. */
const AREA: XY[] = [project({ lng: 9.9, lat: 36.6 }), project({ lng: 10.45, lat: 37 })];
const NUDGE = 4;
const BIG_NUDGE = 24;
const NUDGES: Record<string, XY> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

const fromPixel = (pixel: XY, view: View, size: Size): XY => {
  const unit = view.span / size.width;
  return {
    x: view.x + (pixel.x - size.width / 2) * unit,
    y: view.y + (pixel.y - size.height / 2) * unit,
  };
};

/**
 * BO-13 DR18 (A17): the zones on our own drawing (no tile provider, no library). The geometry never mirrors in Arabic (`dir="ltr"`). The
 * shapes are a picture for the eyes: the list beside it and the corner fields do the same by keyboard and screen reader.
 */
export function ZoneMapView({
  zones,
  selected,
  onSelect,
  drawing,
  centerRef,
}: {
  zones: readonly ZoneOnMap[];
  selected: string | null;
  onSelect: (id: string) => void;
  drawing: MapDrawing | null;
  /** Filled with a function giving the point at the middle of the map. */
  centerRef: RefObject<(() => LngLat) | null>;
}) {
  const t = useTranslations("backoffice.zones.map");
  const locale = useLocale() as Locale;
  const box = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const size = useBoxSize(box, true);
  const [view, setView] = useState<View | null>(null);

  const shapes = useMemo(
    () =>
      zones.flatMap((zone) => {
        if (!zone.outline) return [];
        const points = outlinePoints(zone.outline);
        const bounds = boundsOf(points);
        if (!bounds) return [];
        return [
          {
            zone,
            points,
            bounds,
            d: outlinePath(zone.outline),
            area: (bounds.maxX - bounds.minX) * (bounds.maxY - bounds.minY),
          },
        ];
      }),
    [zones],
  );
  // The smaller zone is drawn on top, so it can be clicked inside a larger one.
  const ordered = useMemo(() => [...shapes].sort((a, b) => b.area - a.area), [shapes]);
  const all = shapes.flatMap((s) => s.points);
  // The corners count: one typed far away can still be brought into view.
  const bounds = boundsOf([...all, ...AREA, ...(drawing?.corners.map(project) ?? [])]);
  const maxSpan = size
    ? (fitView([...all, ...AREA], size)?.span ?? FIT_MIN_SPAN) * 2
    : FIT_MIN_SPAN;
  const everything = (box: Size) => fitBesideControls(all.length ? all : AREA, box)!;

  const initial = view === null && size ? everything(size) : null;
  if (initial) setView(initial);
  const current = view ?? initial;

  // Once per choice: a zone chosen out of sight is brought into view, and a zone about to be redrawn fills the map.
  const [focused, setFocused] = useState("");
  const wanted = drawing?.zoneId ?? (drawing ? null : selected);
  const key = `${wanted}|${drawing ? "draw" : "see"}`;
  if (current && size && key !== focused) {
    const shape = shapes.find((s) => s.zone.id === wanted);
    if (shape || !wanted) setFocused(key);
    if (shape) {
      const corners = [
        { x: shape.bounds.minX, y: shape.bounds.minY },
        { x: shape.bounds.maxX, y: shape.bounds.maxY },
      ];
      if (drawing || corners.some((p) => !isInside(toPixel(p, current, size), size, 0))) {
        const next = fitBesideControls(shape.points, size);
        if (next) setView(next);
      }
    }
  }

  const move = (next: (from: View) => View) =>
    setView((from) => (from && size ? clampView(next(from), bounds, maxSpan) : from));
  const zoom = (factor: number, anchor?: XY) => {
    if (size) move((from) => zoomView(from, factor, size, anchor));
  };

  useEffect(() => {
    centerRef.current = current ? () => unproject({ x: current.x, y: current.y }) : null;
  });

  const { cardProps, boxProps, touchClass } = usePanZoom({
    box,
    card,
    shown: true,
    size,
    move,
    zoom,
    onTap: (pixel, client) => {
      if (drawing) {
        if (current && size) drawing.onAdd(unproject(fromPixel(pixel, current, size)));
        return;
      }
      // The press is captured by the box: the shape under the pointer is asked to the page.
      const id = document
        .elementFromPoint(client.x, client.y)
        ?.closest("[data-zone-shape]")
        ?.getAttribute("data-zone-shape");
      if (id) onSelect(id);
    },
  });

  const shownShapes = ordered.filter((s) => s.zone.id !== drawing?.zoneId);
  const guide = drawing?.guide ? shapes.find((s) => s.zone.id === drawing.zoneId) : undefined;
  const scale = current && size ? size.width / current.span : 1;
  const labels =
    current && size
      ? shownShapes.map(({ zone, bounds: b }) => ({
          id: zone.id,
          text: zoneName(zone, locale),
          center: toPixel(
            zone.center
              ? project(zone.center)
              : { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 },
            current,
            size,
          ),
          width: (b.maxX - b.minX) * scale,
          height: (b.maxY - b.minY) * scale,
        }))
      : [];
  const named = placeLabels(labels);

  const corners = drawing?.corners.map((c) => ({ ...c, at: project(c) })) ?? [];
  const line = corners.map((c, i) => `${i ? "L" : "M"}${c.at.x} ${c.at.y}`).join("");

  return (
    <Card as="section" flush aria-label={t("title")} className="min-w-0 overflow-hidden">
      <div ref={card} dir="ltr" className="relative" {...cardProps}>
        <div
          ref={box}
          role="group"
          tabIndex={0}
          aria-label={t("label")}
          aria-describedby="zones-map-help"
          data-testid="zones-map"
          data-view={
            current
              ? `${current.x.toFixed(1)} ${current.y.toFixed(1)} ${current.span.toFixed(1)}`
              : undefined
          }
          className={cn(
            "relative h-[340px] overflow-hidden bg-map select-none focus-visible:-outline-offset-2 sm:h-[460px] lg:h-[560px]",
            drawing ? "cursor-crosshair" : "cursor-grab active:cursor-grabbing",
            touchClass,
          )}
          {...boxProps}
          // Focus on a handle out of sight scrolls even a clipped box: the drawing is panned instead.
          onScroll={(e) => e.currentTarget.scrollTo(0, 0)}
        >
          <span id="zones-map-help" className="sr-only">
            {t("help")}
          </span>
          {current && size ? (
            <svg
              aria-hidden="true"
              viewBox={viewBoxOf(current, size)}
              className="absolute inset-0 size-full"
            >
              {shownShapes.map(({ zone, d }) => {
                const state =
                  !drawing && zone.id === selected
                    ? "selected"
                    : zone.active
                      ? "active"
                      : "inactive";
                return (
                  <path
                    key={zone.id}
                    d={d}
                    data-zone-shape={zone.id}
                    data-state={state}
                    fillRule="evenodd"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                    fillOpacity={state === "inactive" ? 0.12 : 0.2}
                    strokeDasharray={zone.active ? undefined : "6 4"}
                    className={cn(
                      state === "selected" && "fill-orange stroke-orange stroke-[3px]",
                      state === "active" && "fill-info stroke-info stroke-[1.5px]",
                      state === "inactive" && "fill-navy stroke-muted stroke-[1.5px]",
                    )}
                  />
                );
              })}
              {guide ? (
                <path
                  d={guide.d}
                  data-testid="zone-guide"
                  fill="none"
                  strokeDasharray="3 5"
                  vectorEffect="non-scaling-stroke"
                  className="stroke-muted stroke-2"
                />
              ) : null}
              {corners.length > 1 ? (
                <path
                  d={corners.length > 2 ? `${line}Z` : line}
                  data-testid="zone-drawing"
                  fillOpacity={0.2}
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                  className="fill-orange stroke-orange stroke-[2.5px]"
                />
              ) : null}
              {drawing?.crossing.map((i) => {
                const a = corners[i]!.at;
                const b = corners[(i + 1) % corners.length]!.at;
                return (
                  <line
                    key={i}
                    data-testid="zone-crossing"
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    vectorEffect="non-scaling-stroke"
                    strokeDasharray="7 4"
                    className="stroke-danger stroke-[4px]"
                  />
                );
              })}
            </svg>
          ) : null}
          <div aria-hidden="true" className="pointer-events-none absolute inset-0">
            {labels
              .filter((l) => (!drawing && l.id === selected) || named.has(l.id))
              .filter((l) => size && isInside(l.center, size, l.text.length * 3.25 + 4))
              .map((label) => (
                // Placed by an element with no direction of its own: an Arabic name must not turn "start" into the right.
                <span
                  key={label.id}
                  className={cn(
                    "absolute -translate-x-1/2 -translate-y-1/2 text-2xs font-semibold whitespace-nowrap",
                    !drawing && label.id === selected ? "text-ink" : "text-muted",
                  )}
                  style={{ insetInlineStart: label.center.x, top: label.center.y }}
                >
                  <bdi>{label.text}</bdi>
                </span>
              ))}
          </div>
          {drawing && current && size ? (
            <CornerHandles
              drawing={drawing}
              view={current}
              size={size}
              onReveal={(at) => move((from) => ({ ...from, x: at.x, y: at.y }))}
              mapRef={box}
            />
          ) : null}
        </div>
        <div className="absolute end-2 top-2 z-30 flex flex-col gap-1.5">
          <MapControl icon="plus" label={t("zoomIn")} onClick={() => zoom(ZOOM_STEP)} />
          <MapControl icon="minus" label={t("zoomOut")} onClick={() => zoom(1 / ZOOM_STEP)} />
          <MapControl
            icon="fit"
            label={t("fit")}
            onClick={() => size && setView(everything(size))}
          />
        </div>
        <OsmCredit />
      </div>
    </Card>
  );
}

/** One button per corner, over the drawing: drag it, or move it with the arrows (Shift for a bigger step); Delete removes it. */
function CornerHandles({
  drawing,
  view,
  size,
  onReveal,
  mapRef,
}: {
  drawing: MapDrawing;
  view: View;
  size: Size;
  onReveal: (at: XY) => void;
  mapRef: RefObject<HTMLDivElement | null>;
}) {
  const t = useTranslations("backoffice.zones.map");
  // The press: where the pointer is from the corner, so the corner does not jump under it.
  const drag = useRef<XY | null>(null);
  // Set when a corner is removed by key: the focus goes to the next one once the screen is drawn again.
  const refocus = useRef<number | null>(null);
  useEffect(() => {
    const index = refocus.current;
    if (index === null) return;
    refocus.current = null;
    const rest = mapRef.current?.querySelectorAll<HTMLElement>("[data-corner]");
    (rest?.[Math.min(index, rest.length - 1)] ?? mapRef.current)?.focus();
  }, [drawing.corners, mapRef]);
  // A focused corner that left the map (arrows) is brought back. Not while it is dragged, and not when the person pans away.
  useEffect(() => {
    const focused = document.activeElement;
    if (drag.current || !focused || !mapRef.current?.contains(focused)) return;
    const corner = drawing.corners[Number(focused.getAttribute("data-corner")) - 1];
    if (corner && !isInside(toPixel(project(corner), view, size), size)) onReveal(project(corner));
    // Only a change of the corners asks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawing.corners]);
  const pointerAt = (e: { clientX: number; clientY: number }): XY => {
    const r = mapRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  return (
    <>
      {drawing.corners.map((corner, index) => {
        const at = project(corner);
        const pixel = toPixel(at, view, size);
        const moveTo = (to: XY) => drawing.onMove(corner.id, unproject(fromPixel(to, view, size)));
        return (
          <button
            key={corner.id}
            type="button"
            data-corner={index + 1}
            aria-label={t("corner", { n: index + 1, count: drawing.corners.length })}
            aria-disabled={drawing.locked || undefined}
            className="group absolute z-20 flex size-11 -translate-x-1/2 -translate-y-1/2 cursor-move touch-none items-center justify-center rounded-full focus-visible:z-30 sm:size-7"
            style={{ insetInlineStart: pixel.x, top: pixel.y }}
            onClick={(e) => e.stopPropagation()}
            onFocus={() => {
              if (!isInside(pixel, size)) onReveal(at);
            }}
            onPointerDown={(e) => {
              e.stopPropagation();
              if (e.button !== 0 || drawing.locked) return;
              const pointer = pointerAt(e);
              drag.current = { x: pointer.x - pixel.x, y: pointer.y - pixel.y };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              e.stopPropagation();
              const offset = drag.current;
              if (!offset) return;
              const pointer = pointerAt(e);
              moveTo({ x: pointer.x - offset.x, y: pointer.y - offset.y });
            }}
            onPointerUp={() => (drag.current = null)}
            onPointerCancel={() => (drag.current = null)}
            onKeyDown={(e) => {
              if (drawing.locked) return;
              const nudge = NUDGES[e.key];
              if (nudge) {
                e.preventDefault();
                e.stopPropagation();
                const step = e.shiftKey ? BIG_NUDGE : NUDGE;
                moveTo({ x: pixel.x + nudge.x * step, y: pixel.y + nudge.y * step });
              } else if (e.key === "Delete" || e.key === "Backspace") {
                e.preventDefault();
                e.stopPropagation();
                refocus.current = index;
                drawing.onRemove(corner.id);
              }
            }}
          >
            <span
              aria-hidden="true"
              className="size-3.5 rounded-full border-[3px] border-orange bg-surface group-focus-visible:size-5"
            />
          </button>
        );
      })}
    </>
  );
}
