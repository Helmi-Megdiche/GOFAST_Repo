"use client";

import { useTranslations } from "use-intl";

/** The credit under a map drawn from OpenStreetMap data (ODbL): ZoneMap and StreetMap. */
export function OsmCredit() {
  const t = useTranslations("zones.map");
  return (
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
  );
}
