"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Alert, Card } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import type { ApiClient } from "@/lib/api";
import { fetchCatalog } from "@/lib/phone-order";
import {
  GRID_SCOPES,
  GRID_VIEWS,
  fetchIdleContracts,
  fetchPriceLists,
  gridListQuery,
  gridsSearch,
  parseGridsFilters,
  refetchGrid,
  type GridsFilters,
  type IdleContracts,
  type PriceList,
} from "@/lib/price-grids";
import { ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { GridDetail } from "./grid-detail";
import { GridTable } from "./grid-list";
import { useForbidden } from "./use-forbidden";

const NO_CONTRACT: IdleContracts = new Map();
const failed = <S extends string>(status: S) => ({
  status: status === "rejected" ? ("unavailable" as const) : (status as Exclude<S, "rejected">),
});

async function load(client: ApiClient, filters: GridsFilters, picked: PriceList | null) {
  const [list, current, catalog, idle, again] = await Promise.all([
    fetchPriceLists(client, gridListQuery(filters)),
    filters.scope === "general"
      ? fetchPriceLists(client, { scope: "general", in_force: true })
      : null,
    fetchCatalog(client),
    filters.scope === "contract" ? fetchIdleContracts(client) : null,
    // The grid on screen may be on no page of the list any more (a cut approval under "À valider"): never show the old copy.
    picked ? refetchGrid(client, picked) : null,
  ]);
  if (list.status !== "ok") return failed(list.status);
  if (current && current.status !== "ok") return failed(current.status);
  if (idle && idle.status !== "ok") return failed(idle.status);
  if (again && again.status !== "ok") return failed(again.status);
  if (catalog.status !== "ok") return failed(catalog.status);
  return {
    status: "ok" as const,
    list,
    current: current?.items[0],
    catalog: catalog.catalog,
    idleContracts: idle?.idle ?? NO_CONTRACT,
    again: again?.items[0],
  };
}

/** A25 "Grilles tarifaires" (GES-01, DR14, DR17): the grid on screen, then every grid of the scope. */
export function GridsTab({
  contractsVersion,
  onForbidden,
}: {
  /** Moves when a contract changes in the next tab: it decides whether a grid prices. */
  contractsVersion: number;
  onForbidden: () => void;
}) {
  const t = useTranslations("backoffice.pricing");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const filters = parseGridsFilters(new URLSearchParams(params.toString()));
  const [version, setVersion] = useState(0);
  const [picked, setPicked] = useState<PriceList | null>(null);
  const { answer, reload } = useRead(
    (client) => load(client, filters, picked),
    `grids:${filters.scope}:${filters.view}:${version}:${contractsVersion}`,
  );
  useForbidden(answer, onForbidden);
  const [notice, setNotice] = useState<string | null>(params.get("nouvelle") ? t("created") : null);
  // "Voir" moves the focus to the grid it shows.
  const [viewed, setViewed] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (viewed > 0) heading.current?.focus();
  }, [viewed]);

  const go = (next: GridsFilters) => {
    setNotice(null);
    router.push(`${pathname}?${gridsSearch(next)}`, { scroll: false });
  };
  const ok = answer?.status === "ok" ? answer : null;
  const wanted = picked && (picked.contract_id === null) === (filters.scope === "general");
  const id = wanted ? picked.id : params.get("grille");
  const grid =
    ok?.list.items.find((g) => g.id === id) ??
    (ok?.again?.id === id ? ok?.again : undefined) ??
    (wanted ? picked : undefined) ??
    ok?.current;

  return (
    <div className="flex flex-col gap-4">
      <ViewChips
        label={t("scopeLabel")}
        views={GRID_SCOPES}
        current={filters.scope}
        text={(scope) => t(`scopes.${scope}`)}
        onPick={(scope) => {
          setPicked(null);
          go({ scope, view: filters.view });
        }}
      />
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : !ok ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : grid ? (
        <GridDetail
          key={grid.id}
          grid={grid}
          catalog={ok.catalog}
          idleContracts={ok.idleContracts}
          headingRef={heading}
          onApproved={(approved) => {
            setPicked(approved);
            setNotice(t("approve.done"));
            setVersion((n) => n + 1);
          }}
          onStale={() => setVersion((n) => n + 1)}
        />
      ) : (
        <Card>
          <p className="text-muted">{t(filters.scope === "general" ? "none" : "pick")}</p>
        </Card>
      )}
      {ok ? (
        <Card as="section" flush aria-labelledby="grids-title" className="flex min-w-0 flex-col">
          <div className="flex flex-col gap-3 px-5 pt-5 pb-3">
            <h2 id="grids-title" className="text-h4">
              {t("list.title")}
            </h2>
            <ViewChips
              label={t("list.viewsLabel")}
              views={GRID_VIEWS}
              current={filters.view}
              text={(view) => t(`list.views.${view}`)}
              onPick={(view) => go({ scope: filters.scope, view })}
            />
          </div>
          <GridTable
            answer={ok.list}
            query={gridListQuery(filters)}
            selected={grid?.id}
            idleContracts={ok.idleContracts}
            onView={(next) => {
              setNotice(null);
              setPicked(next);
              setViewed((n) => n + 1);
            }}
          />
        </Card>
      ) : null}
    </div>
  );
}
