"use client";

import { useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Card } from "@fastgo/ui";
import { pricingPort } from "@/lib/data";
import type { ZoneOutline } from "@/lib/data/ports";
import { areaOf, boundsOf, centroidOf, mapFrame, pathOf } from "@/lib/zones/outline-map";

/** Width over height of the drawing and of its box, so the skeleton and the map take the same room. */
const RATIO = 1.2;
const BOX = "relative w-full aspect-[6/5]";

const nameIn = (zone: ZoneOutline, locale: string) =>
  locale === "ar" ? zone.nameAr : locale === "en" ? zone.nameEn : zone.name;
const governorateIn = (zone: ZoneOutline, locale: string) =>
  locale === "ar" ? zone.governorateAr : locale === "en" ? zone.governorateEn : zone.governorate;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** The drawing of the outlines, with where each label goes (in % of the box). */
function draw(zones: ZoneOutline[]) {
  const bounds = boundsOf(zones.map((zone) => zone.outline));
  if (!bounds) return null;
  const frame = mapFrame(bounds, RATIO, 16);
  const place = ([lng, lat]: [number, number]) => {
    const [x, y] = frame.point([lng, lat]);
    return { x: (x / frame.width) * 100, y: (y / frame.height) * 100 };
  };
  const shapes = zones.flatMap((zone) => {
    const centre = centroidOf(zone.outline);
    return centre ? [{ zone, d: pathOf(zone.outline, frame), at: place(centre), centre }] : [];
  });
  // A governorate's name sits at the middle of its zones, each weighted by its area.
  const sums = new Map<string, { zone: ZoneOutline; area: number; lng: number; lat: number }>();
  for (const { zone, centre } of shapes) {
    const area = areaOf(zone.outline);
    const sum = sums.get(zone.governorate) ?? { zone, area: 0, lng: 0, lat: 0 };
    sum.area += area;
    sum.lng += centre[0] * area;
    sum.lat += centre[1] * area;
    sums.set(zone.governorate, sum);
  }
  const governorates = [...sums.values()]
    .filter((sum) => sum.area > 0)
    .map((sum) => ({ zone: sum.zone, at: place([sum.lng / sum.area, sum.lat / sum.area]) }));
  return { viewBox: `0 0 ${frame.width} ${frame.height}`, shapes, governorates };
}

/**
 * FE-10: our outlines only, no tiles and no external call, for display (R201: only a zone check says
 * whether an address is served). One image for a screen reader; the list under it does the same as a
 * click here. The box is LTR so that positions are geographic in Arabic too.
 */
export function ZoneMap({
  count,
  failed,
  picked,
  marked,
  onPick,
}: {
  /** The served délégations, as the list counts them; null until the catalog is read. */
  count: number | null;
  /** The catalog cannot be read: no list and nothing to pick into, so no map either. */
  failed: boolean;
  picked: string;
  marked: string;
  onPick: (zoneId: string, name: string) => void;
}) {
  const t = useTranslations("zones.map");
  const common = useTranslations("common");
  const locale = useLocale();
  // undefined: being read; null: cannot be read.
  const [zones, setZones] = useState<ZoneOutline[] | null | undefined>(undefined);
  // Read again once a catalog that failed is back: the retry of the list is the retry of the map.
  useEffect(() => {
    if (failed) return;
    let active = true;
    void pricingPort()
      .loadOutlines()
      .then((found) => {
        if (active) setZones(found);
      });
    return () => {
      active = false;
    };
  }, [failed]);
  const drawing = useMemo(() => (zones && count !== null ? draw(zones) : null), [zones, count]);

  if (failed || zones === null || (zones && count !== null && !drawing)) {
    return (
      <Card>
        <p role="status" className="text-sm text-muted">
          {t("unavailable")}
        </p>
      </Card>
    );
  }

  const chosen = drawing?.shapes.find((shape) => shape.zone.id === picked);
  const arabic = locale === "ar";

  return (
    <figure className="flex flex-col gap-1.5">
      <Card flush>
        <div dir="ltr" className={`${BOX} bg-fill-subtle`}>
          {drawing ? (
            <>
              <svg
                role="img"
                aria-label={t("label", { count: count ?? 0 })}
                viewBox={drawing.viewBox}
                className="absolute inset-0 size-full"
              >
                {drawing.shapes.map(({ zone, d }) => (
                  <path
                    key={zone.id}
                    d={d}
                    data-zone={zone.id}
                    data-state={
                      zone.id === picked ? "picked" : zone.id === marked ? "marked" : undefined
                    }
                    vectorEffect="non-scaling-stroke"
                    onClick={() => onPick(zone.id, nameIn(zone, locale))}
                    className="cursor-pointer fill-orange-light stroke-orange stroke-[0.75px] hover:fill-orange-border data-[state=marked]:fill-orange-border data-[state=picked]:fill-orange data-[state=picked]:stroke-orange-dark"
                  />
                ))}
              </svg>
              {drawing.governorates.map(({ zone, at }) => (
                // The placed span stays LTR (positions are geographic); only the name takes its direction.
                <span
                  key={zone.governorate}
                  aria-hidden="true"
                  style={{ insetInlineStart: `${at.x}%`, top: `${at.y}%` }}
                  className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-sm bg-surface/80 px-1.5 text-2xs font-semibold whitespace-nowrap text-muted ${
                    arabic ? "" : "tracking-wider uppercase"
                  }`}
                >
                  <bdi>{governorateIn(zone, locale)}</bdi>
                </span>
              ))}
              {chosen ? (
                <span
                  aria-hidden="true"
                  data-testid="picked-label"
                  style={{
                    insetInlineStart: `${clamp(chosen.at.x, 16, 84)}%`,
                    top: `${chosen.at.y}%`,
                  }}
                  // Over the zone, so the picked shape stays seen; under it at the top edge.
                  className={`pointer-events-none absolute -translate-x-1/2 rounded-md border border-ink bg-surface px-2 py-1 text-sm font-bold whitespace-nowrap text-ink ${
                    chosen.at.y < 16 ? "translate-y-3" : "-translate-y-[calc(100%+0.5rem)]"
                  }`}
                >
                  <bdi>{nameIn(chosen.zone, locale)}</bdi>
                </span>
              ) : null}
            </>
          ) : (
            <div role="status" className="absolute inset-0 animate-pulse bg-fill">
              <span className="sr-only">{common("loading")}</span>
            </div>
          )}
        </div>
      </Card>
      <figcaption className="text-end text-2xs text-muted">
        <a
          href="https://www.openstreetmap.org/copyright"
          target="_blank"
          rel="noreferrer"
          className="inline-block py-1 underline underline-offset-2"
        >
          <bdi dir="ltr">{t("credit")}</bdi>
        </a>
      </figcaption>
    </figure>
  );
}
