"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button, Card } from "@fastgo/ui";
import { useCatalog } from "@/components/order/use-catalog";
import { Link } from "@/i18n/navigation";
import { delegationGroups, zoneName } from "@/lib/order/funnel";
import { ApiZoneCheckForm } from "./api-zone-check-form";
import { ZoneMap } from "./zone-map";

/**
 * FE-10 (W05), API mode: the zone check, the map of the served délégations and their list, sharing
 * one picked zone. A click on the map or the list picks it; the check's button asks. The list is the
 * way for a keyboard or a screen reader, and it stays when the map cannot be shown.
 */
export function ZoneExplorer() {
  const t = useTranslations("zones.map");
  const a = useTranslations("order.address");
  const s = useTranslations("simulator");
  const locale = useLocale();
  const catalog = useCatalog();
  const [zoneId, setZoneId] = useState("");
  // Said by the status after a pick from the map or the list; the select says its own.
  const [said, setSaid] = useState("");
  const [marked, setMarked] = useState("");
  const zones = catalog.catalog?.zones ?? [];
  const groups = delegationGroups(zones, locale, (key) => a(`governorates.${key}`));

  function pick(next: string, name: string) {
    setZoneId(next);
    setSaid(t("picked", { name: zoneName(catalog.catalog, next, locale, name) }));
  }

  return (
    <div className="grid items-start gap-6 md:grid-cols-[320px_minmax(0,1fr)]">
      <div className="min-w-0 md:sticky md:top-4">
        <ApiZoneCheckForm
          {...catalog}
          zoneId={zoneId}
          onPick={(next) => {
            setZoneId(next);
            setSaid("");
          }}
        />
        <p role="status" className="mt-2 text-sm font-medium empty:mt-0">
          {said}
        </p>
        <Button
          as={Link}
          href="/services#simulateur"
          variant="secondary"
          fullWidth
          className="mt-4"
        >
          {s("title")}
        </Button>
      </div>
      <div className="flex min-w-0 flex-col gap-6">
        <ZoneMap
          count={catalog.catalog ? zones.length : null}
          failed={catalog.failed}
          picked={zoneId}
          marked={marked}
          onPick={pick}
        />
        {zones.length > 0 ? (
          <Card as="section" aria-labelledby="zones-list" className="flex flex-col gap-4">
            <h2 id="zones-list" className="text-h4">
              {t("listTitle")}
            </h2>
            {groups.map((group) => (
              <div key={group.label} role="group" aria-label={group.label}>
                <h3 className="mb-2 text-sm font-semibold text-muted">{group.label}</h3>
                <ul className="flex flex-wrap gap-2">
                  {group.zones.map((zone) => (
                    <li key={zone.id}>
                      <button
                        type="button"
                        aria-pressed={zone.id === zoneId}
                        onClick={() => pick(zone.id, zone.label)}
                        onPointerEnter={() => setMarked(zone.id)}
                        onPointerLeave={() => setMarked("")}
                        onFocus={() => setMarked(zone.id)}
                        onBlur={() => setMarked("")}
                        className="min-h-11 cursor-pointer rounded-md border border-line bg-surface px-3 text-sm text-ink hover:border-orange aria-pressed:border-orange aria-pressed:bg-orange aria-pressed:font-semibold aria-pressed:text-navy-deep"
                      >
                        {zone.label}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </Card>
        ) : null}
      </div>
    </div>
  );
}
