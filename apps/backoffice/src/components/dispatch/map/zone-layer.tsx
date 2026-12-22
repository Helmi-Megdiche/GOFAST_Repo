"use client";

import { useMemo } from "react";
import { useLocale } from "next-intl";
import {
  boundsOf,
  isCovered,
  isInside,
  outlinePath,
  outlinePoints,
  placeLabels,
  project,
  toPixel,
  viewBoxOf,
  type DispatchZone,
  type Size,
  type View,
  type XY,
} from "@/lib/dispatch-map";

const NAME = { fr: "name", ar: "name_ar", en: "name_en" } as const;

/**
 * The background of the map, and nothing else: today our own délégations. A street background (#163, self-hosted tiles) can take this
 * place with the same props (the view, the size of the box, the points to keep readable).
 */
export function ZoneLayer({
  zones,
  view,
  size,
  avoid,
}: {
  zones: readonly DispatchZone[];
  view: View;
  size: Size;
  /** The points drawn over the background: a name under one of them is not drawn. */
  avoid: readonly XY[];
}) {
  const locale = useLocale() as keyof typeof NAME;
  const shapes = useMemo(
    () =>
      zones.map((zone) => ({
        zone,
        d: outlinePath(zone.outline),
        bounds: boundsOf(outlinePoints(zone.outline)),
        center: project(zone.center),
      })),
    [zones],
  );
  const scale = size.width / view.span;
  const labels = shapes.map(({ zone, bounds, center }) => ({
    id: zone.zone_id,
    text: zone[NAME[locale] ?? "name"] || zone.name,
    center: toPixel(center, view, size),
    width: bounds ? (bounds.maxX - bounds.minX) * scale : 0,
    height: bounds ? (bounds.maxY - bounds.minY) * scale : 0,
  }));
  const shown = placeLabels(labels);
  const over = avoid.map((point) => toPixel(point, view, size));

  return (
    <div
      aria-hidden="true"
      data-testid="map-zones"
      className="pointer-events-none absolute inset-0"
    >
      <svg viewBox={viewBoxOf(view, size)} className="size-full">
        {shapes.map(({ zone, d }) => (
          <path
            key={zone.zone_id}
            d={d}
            fillRule="evenodd"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
            className="fill-surface stroke-field-border"
          />
        ))}
      </svg>
      {labels
        // A name cut by the edge of the box is not drawn.
        .filter((l) => shown.has(l.id) && isInside(l.center, size, l.text.length * 3.25 + 4))
        .filter((l) => !isCovered(l, over))
        .map((label) => (
          // Placed by an element with no direction of its own: an Arabic name must not turn "start" into the right.
          <span
            key={label.id}
            className="absolute -translate-x-1/2 -translate-y-1/2 text-2xs whitespace-nowrap text-muted"
            style={{ insetInlineStart: label.center.x, top: label.center.y }}
          >
            <bdi>{label.text}</bdi>
          </span>
        ))}
    </div>
  );
}
