"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Badge, Card, Input, Ltr, cn } from "@fastgo/ui";
import {
  ZONE_FILTERS,
  filterZones,
  zoneName,
  type Locale,
  type ZoneFilter,
  type ZoneOnMap,
} from "@/lib/zones";
import { ViewChips } from "../merchants/shared";
import { CapacityBadge } from "./capacity-badge";

export function ZoneStateBadge({ active }: { active: boolean }) {
  const t = useTranslations("backoffice.zones.state");
  return <Badge tone={active ? "success" : "neutral"}>{t(active ? "active" : "inactive")}</Badge>;
}

export function ZoneCounts({ zone }: { zone: ZoneOnMap }) {
  const t = useTranslations("backoffice.zones.counts");
  const n = (chunks: React.ReactNode) => <Ltr>{chunks}</Ltr>;
  return (
    <>
      {t.rich("both", {
        drivers: () => t.rich("drivers", { count: zone.drivers, n }),
        orders: () => t.rich("orders", { count: zone.orders_today, n }),
      })}
    </>
  );
}

/** The zones as cards (A17), with a search by name and a filter by state. */
export function ZoneList({
  zones,
  selected,
  onPick,
}: {
  zones: readonly ZoneOnMap[];
  selected: string | null;
  onPick: (id: string) => void;
}) {
  const t = useTranslations("backoffice.zones.list");
  const locale = useLocale() as Locale;
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<ZoneFilter>("all");
  const shown = filterZones(zones, search, filter);
  return (
    <section
      aria-labelledby="zones-list"
      data-focus-home="list"
      tabIndex={-1}
      className="flex min-h-0 flex-col gap-3"
    >
      <h2 id="zones-list" className="sr-only">
        {t("title")}
      </h2>
      <Input
        type="search"
        aria-label={t("search")}
        placeholder={t("search")}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <ViewChips
        label={t("filter")}
        views={ZONE_FILTERS}
        current={filter}
        text={(view) => t(view)}
        onPick={setFilter}
      />
      {shown.length === 0 ? (
        <p className="text-sm text-muted">{t(zones.length ? "empty" : "none")}</p>
      ) : (
        <ul
          className="flex flex-col gap-2 lg:max-h-[calc(100vh-16rem)] lg:min-h-64 lg:overflow-y-auto lg:p-0.5"
          aria-labelledby="zones-list"
        >
          {shown.map((zone) => (
            <li key={zone.id}>
              <button
                type="button"
                data-zone-card={zone.id}
                aria-pressed={selected === zone.id}
                onClick={() => onPick(zone.id)}
                className="w-full cursor-pointer rounded-xl text-start"
              >
                <Card
                  className={cn(
                    "flex flex-col gap-1.5",
                    selected === zone.id && "border-orange! bg-orange-tint!",
                  )}
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0 text-h4 break-words">
                      <bdi>{zoneName(zone, locale)}</bdi>
                    </span>
                    <span className="flex flex-wrap justify-end gap-1">
                      {zone.active ? <CapacityBadge load={zone.load} /> : null}
                      <ZoneStateBadge active={zone.active} />
                    </span>
                  </span>
                  <span className="text-sm text-muted">
                    <ZoneCounts zone={zone} />
                  </span>
                </Card>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
