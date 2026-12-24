"use client";

import { useLocale, useTranslations } from "next-intl";
import { Card, Ltr, cn } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { fetchZoneLoads, followedLoads, zoneName, type Locale } from "@/lib/zones";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { CapacityBadge } from "../zones/capacity-badge";

/** GES-09 DR18: the stops planned on the day in each zone that has a capacity. A warning, nothing is refused. */
export function ZoneLoadPanel({
  day,
  version,
  live,
}: {
  day: string;
  version: number;
  live: readonly string[];
}) {
  const t = useTranslations("backoffice.rounds.load");
  const retry = useTranslations("backoffice.rounds");
  const locale = useLocale() as Locale;
  const { answer, reload } = useRead(
    (c) => fetchZoneLoads(c, day),
    `zone-load:${day}:${version}`,
    live,
  );
  if (answer?.status === "forbidden") return null;
  const rows = answer?.status === "ok" ? followedLoads(answer.items) : [];
  return (
    <Card as="section" aria-labelledby="zone-load" className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h2 id="zone-load" className="text-h4">
          {t("title")}
        </h2>
        <p className="text-sm text-muted">{t("warns")}</p>
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={retry("retry")} onRetry={reload} />
      ) : rows.length === 0 ? (
        <p className="text-sm">
          {t.rich("none", {
            zones: (chunks) => (
              <Link href="/zones" className="underline">
                {chunks}
              </Link>
            ),
          })}
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {rows.map((zone) => (
            <li key={zone.zone_id} className="flex flex-col gap-1.5">
              <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
                <p className="text-sm">
                  {t.rich("row", {
                    name: () => <bdi>{zoneName(zone, locale)}</bdi>,
                    count: zone.stops,
                    n: (chunks) => <Ltr>{chunks}</Ltr>,
                    total: () => <Ltr>{zone.daily_capacity}</Ltr>,
                  })}
                </p>
                <CapacityBadge load={zone.load} />
              </div>
              {/* The sentence says it all: the bar is decoration. */}
              <div
                aria-hidden="true"
                className="h-1.5 overflow-hidden rounded-full bg-neutral-light"
              >
                <div
                  className={cn(
                    "h-full rounded-full",
                    zone.load === "full" ? "bg-danger" : "bg-orange",
                  )}
                  style={{ width: `${Math.min(100, (100 * zone.stops) / zone.daily_capacity)}%` }}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
