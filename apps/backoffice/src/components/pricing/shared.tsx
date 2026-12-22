"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Badge } from "@fastgo/ui";
import { zoneOptions, type fetchCatalog } from "@/lib/phone-order";
import {
  gridState,
  type GridState,
  type IdleContracts,
  type PriceList,
  type PriceListRefusal,
} from "@/lib/price-grids";
import { useStepWith } from "../use-step";

export type Catalog = Extract<
  Awaited<ReturnType<typeof fetchCatalog>>,
  { status: "ok" }
>["catalog"];

export function usePriceStep<T>() {
  const t = useTranslations("backoffice.pricing.errors");
  return useStepWith<T, PriceListRefusal>((refusal) => t(refusal));
}

/** The arrival zones of the catalog, named in the language of the page. */
export function useZones(zones: Catalog["zones"]) {
  const locale = useLocale() as Locale;
  const t = useTranslations("backoffice.orders.phoneOrder");
  return zoneOptions(zones, locale, (name, governorate) => t("zoneLabel", { name, governorate }));
}

const TONES: Record<GridState, "warning" | "success" | "info" | "neutral"> = {
  pending: "warning",
  inForce: "success",
  upcoming: "info",
  waitingContract: "warning",
  past: "neutral",
};
export function GridStateBadge({
  grid,
  idleContracts,
}: {
  grid: PriceList;
  idleContracts: IdleContracts;
}) {
  const t = useTranslations("backoffice.pricing.state");
  const state = gridState(grid, new Date(), idleContracts);
  return <Badge tone={TONES[state]}>{t(state)}</Badge>;
}

/** "Grille générale v4" or "<company> v2", as plain text for a button name or a table cell. */
export function useGridName() {
  const t = useTranslations("backoffice.pricing.list");
  return (grid: PriceList): string =>
    grid.contract_id === null
      ? t("generalName", { version: String(grid.version) })
      : t("companyName", { company: grid.company_name ?? "", version: String(grid.version) });
}
