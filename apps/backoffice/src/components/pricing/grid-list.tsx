"use client";

import { useTranslations } from "next-intl";
import { Button, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import type { ListAnswer } from "@/lib/answers";
import {
  fetchPriceLists,
  type IdleContracts,
  type PriceList,
  type PriceListQuery,
} from "@/lib/price-grids";
import { DateOnly, DateTime, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { GridStateBadge, useGridName } from "./shared";

export function GridTable({
  answer,
  query,
  selected,
  idleContracts,
  onView,
}: {
  answer: Extract<ListAnswer<PriceList>, { status: "ok" }>;
  query: PriceListQuery;
  selected: string | undefined;
  idleContracts: IdleContracts;
  onView: (grid: PriceList) => void;
}) {
  const t = useTranslations("backoffice.pricing");
  const l = useTranslations("backoffice.pricing.list");
  const name = useGridName();
  const paged = usePagedList(answer, (client, cursor) => fetchPriceLists(client, query, cursor));
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{l("empty")}</p>
      ) : (
        <Table label={l("title")} caption={l("title")} stacked>
          <THead>
            <Tr>
              <Th>{l("grid")}</Th>
              <Th>{l("start")}</Th>
              <Th>{l("state")}</Th>
              <Th>{l("preparedBy")}</Th>
              <Th>
                <span className="sr-only">{l("action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((grid) => (
              <Tr
                key={grid.id}
                data-price-list={grid.id}
                tone={grid.id === selected ? "highlight" : "default"}
              >
                <Td label={l("grid")}>
                  <bdi className="font-semibold">{name(grid)}</bdi>
                </Td>
                <Td label={l("start")}>
                  {grid.valid_from ? (
                    <DateTime value={grid.valid_from} style="date" />
                  ) : (
                    <DateOnly value={grid.effective_on} />
                  )}
                </Td>
                <Td label={l("state")}>
                  <GridStateBadge grid={grid} idleContracts={idleContracts} />
                </Td>
                <Td label={l("preparedBy")}>
                  {grid.created_by === null ? (
                    <span>{t("withPlatform")}</span>
                  ) : (
                    <Name>{grid.created_by_name ?? t("nameMissing")}</Name>
                  )}
                </Td>
                <Td label={l("action")}>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={l("viewOf", { grid: name(grid) })}
                    aria-current={grid.id === selected ? "true" : undefined}
                    onClick={() => onView(grid)}
                  >
                    {l("view")}
                  </Button>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
      <MoreFooter
        count={paged.items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
    </>
  );
}
