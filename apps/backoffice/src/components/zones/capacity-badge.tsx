"use client";

import { useTranslations } from "next-intl";
import { Badge } from "@fastgo/ui";
import type { ZoneLoad } from "@/lib/zones";

/** GES-09: "Capacité basse" (A17) or "Capacité atteinte"; nothing while there is room, or no capacity. */
export function CapacityBadge({ load }: { load: ZoneLoad["load"] }) {
  const t = useTranslations("backoffice.zones.load");
  if (load !== "low" && load !== "full") return null;
  return <Badge tone={load === "full" ? "danger" : "warning"}>{t(load)}</Badge>;
}
