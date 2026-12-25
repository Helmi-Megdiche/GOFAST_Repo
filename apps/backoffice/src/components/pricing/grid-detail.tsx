"use client";

import { useState, type Ref } from "react";
import { useLocale, useTranslations } from "next-intl";
import { millimesInputText } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Badge, Button, Card, KeyValue, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";
import { canSimulateGrid } from "@/lib/price-simulation";
import {
  FEE_KEYS,
  approvePriceList,
  canApproveGrid,
  compareGrids,
  fetchPriceLists,
  gridState,
  startsAtApproval,
  type FeeKey,
  type IdleContracts,
  type PriceList,
} from "@/lib/price-grids";
import { ConfirmDialog } from "../confirm-dialog";
import { DateOnly, DateTime, Money, Name } from "../format";
import { useRole } from "../merchants/shared";
import { useRead } from "../orders/use-read";
import { PriceSimulation } from "./price-simulation";
import { useSession } from "../session";
import { GridStateBadge, usePriceStep, useZones, type Catalog } from "./shared";

type Diff = ReturnType<typeof compareGrids>;

/** The grid on screen (GES-01): its prices and fees, who made it, and for a draft or a future one what changes. */
export function GridDetail({
  grid,
  catalog,
  idleContracts,
  headingRef,
  onApproved,
  onStale,
}: {
  grid: PriceList;
  idleContracts: IdleContracts;
  catalog: Catalog;
  headingRef: Ref<HTMLHeadingElement>;
  onApproved: (grid: PriceList) => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.pricing");
  const role = useRole();
  const state = gridState(grid, new Date(), idleContracts);
  const compared = state === "pending" || state === "upcoming";
  const { answer } = useRead(
    async (client) =>
      compared
        ? fetchPriceLists(client, {
            in_force: true,
            ...(grid.contract_id ? { contract_id: grid.contract_id } : { scope: "general" }),
          })
        : ({ status: "none" } as const),
    `in-force:${grid.contract_id ?? "general"}:${grid.id}:${compared}`,
  );
  const before = answer?.status === "ok" ? answer.items.find((g) => g.id !== grid.id) : undefined;
  const diff = before ? compareGrids(grid, before) : null;
  return (
    <Card
      as="section"
      flush
      aria-labelledby="grid-title"
      data-grid={grid.id}
      className="flex min-w-0 flex-col"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-5 pb-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="grid-title" ref={headingRef} tabIndex={-1} className="text-h4">
            {grid.contract_id === null
              ? t.rich("general", { v: () => <Ltr>v{grid.version}</Ltr> })
              : t.rich("ofCompany", {
                  name: () => <Name>{grid.company_name}</Name>,
                  v: () => <Ltr>v{grid.version}</Ltr>,
                })}
          </h2>
          <p className="text-sm text-muted">
            {state === "past"
              ? t("since.past")
              : t.rich(`since.${state}`, {
                  date: () =>
                    state === "pending" || !grid.valid_from ? (
                      <DateOnly value={grid.effective_on} />
                    ) : (
                      <DateTime value={grid.valid_from} style="date" />
                    ),
                })}
          </p>
        </div>
        <GridStateBadge grid={grid} idleContracts={idleContracts} />
      </div>
      <Prices grid={grid} catalog={catalog} diff={diff} />
      <div className="flex flex-col gap-4 border-t border-line p-5">
        {compared && answer && answer.status !== "ok" ? (
          <p className="text-sm text-danger">{t("prices.compareError")}</p>
        ) : null}
        {diff && diff.removed.length > 0 ? <Removed diff={diff} catalog={catalog} /> : null}
        <div className="grid gap-5 md:grid-cols-2">
          <Fees grid={grid} diff={diff} />
          <People grid={grid} />
        </div>
        {/* BO-14: the effect is read before the approval. */}
        {grid.status === "draft" && role && canSimulateGrid(role) ? (
          <PriceSimulation
            headingAs="h3"
            content={{ contract_id: grid.contract_id, prices: grid.prices, fees: grid.fees }}
          />
        ) : null}
        <Approval
          grid={grid}
          contractWaits={
            grid.contract_id !== null && idleContracts.get(grid.contract_id) === "draft"
          }
          onApproved={onApproved}
          onStale={onStale}
        />
      </div>
    </Card>
  );
}

function useZoneName(catalog: Catalog) {
  const t = useTranslations("backoffice.pricing.prices");
  const zones = useZones(catalog.zones);
  return (id: string | null): string =>
    id === null ? t("allZones") : (zones.find((z) => z.id === id)?.label ?? t("zoneInactive"));
}

/** A price without its unit: the column says TND. */
function Price({ millimes }: { millimes: number | null }) {
  const locale = useLocale() as Locale;
  return millimes === null ? <span>—</span> : <Ltr>{millimesInputText(millimes, locale)}</Ltr>;
}

/** The value before, under the new one. */
function Before({ children }: { children: React.ReactNode }) {
  const t = useTranslations("backoffice.pricing.prices");
  return <span className="text-2xs text-muted">{t.rich("before", { v: () => children })}</span>;
}

export function Prices({
  grid,
  catalog,
  diff,
}: {
  grid: Pick<PriceList, "prices">;
  catalog: Catalog;
  diff: Diff | null;
}) {
  const t = useTranslations("backoffice.pricing.prices");
  const offers = useTranslations("offers");
  const zoneName = useZoneName(catalog);
  return (
    <Table label={t("caption")} caption={t("caption")} stacked>
      <THead>
        <Tr>
          <Th>{t("offer")}</Th>
          <Th>{t("zone")}</Th>
          <Th alignEnd>{t("base")}</Th>
          <Th alignEnd>{t("packaging")}</Th>
        </Tr>
      </THead>
      <TBody>
        {grid.prices.map((line, index) => {
          const change = diff?.lines[index];
          return (
            <Tr key={`${line.service}|${line.zone_id}`}>
              <Td label={t("offer")}>
                <span className="inline-flex flex-wrap items-center gap-2 font-semibold">
                  {offers(`${line.service}.name`)}
                  {change?.isNew ? <Badge tone="info">{t("new")}</Badge> : null}
                </span>
              </Td>
              <Td label={t("zone")}>{zoneName(line.zone_id)}</Td>
              <Td label={t("base")} alignEnd>
                <span className="flex flex-col items-end">
                  <Price millimes={line.base_millimes} />
                  {change && !change.isNew && change.base !== undefined ? (
                    <Before>
                      <Price millimes={change.base} />
                    </Before>
                  ) : null}
                </span>
              </Td>
              <Td label={t("packaging")} alignEnd>
                <span className="flex flex-col items-end">
                  <Price millimes={line.packaging_millimes} />
                  {change && !change.isNew && change.packaging !== undefined ? (
                    <Before>
                      <Price millimes={change.packaging} />
                    </Before>
                  ) : null}
                </span>
              </Td>
            </Tr>
          );
        })}
      </TBody>
    </Table>
  );
}

function Removed({ diff, catalog }: { diff: Diff; catalog: Catalog }) {
  const t = useTranslations("backoffice.pricing.prices");
  const offers = useTranslations("offers");
  const zoneName = useZoneName(catalog);
  const lines = diff.removed.map((line) =>
    t("removedLine", { service: offers(`${line.service}.name`), zone: zoneName(line.zone_id) }),
  );
  return (
    <p className="text-sm text-ink">
      {t.rich("removed", { list: () => <bdi>{lines.join(t("separator"))}</bdi> })}
    </p>
  );
}

export function Fees({ grid, diff }: { grid: Pick<PriceList, "fees">; diff: Diff | null }) {
  const t = useTranslations("backoffice.pricing.fees");
  const value = (key: FeeKey, v: number | null) => {
    if (v === null) return <span>{t("platform")}</span>;
    if (key === "weight_included_g")
      return <span>{t.rich("kg", { n: () => <Ltr>{v / 1000}</Ltr> })}</span>;
    return <Money millimes={v} />;
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-semibold text-ink">{t("title")}</h3>
      <KeyValue
        items={FEE_KEYS.map((key) => ({
          term: t(key),
          value: (
            <span className="flex flex-col items-end">
              {value(key, grid.fees[key])}
              {diff && diff.fees[key] !== undefined ? (
                <Before>{value(key, diff.fees[key]!)}</Before>
              ) : null}
            </span>
          ),
        }))}
      />
    </div>
  );
}

/** Who prepared and who approved (CC4). */
function People({ grid }: { grid: PriceList }) {
  const t = useTranslations("backoffice.pricing");
  const person = (id: string | null, name: string | null | undefined, at: string | null) =>
    id === null ? (
      <span>{t("withPlatform")}</span>
    ) : (
      <span>
        {t.rich("byOn", {
          name: () => <Name>{name ?? t("nameMissing")}</Name>,
          date: () => (at ? <DateTime value={at} style="date" /> : null),
        })}
      </span>
    );
  return (
    <dl className="flex min-w-0 flex-col gap-3 text-sm">
      <div>
        <dt className="text-muted">{t("preparedBy")}</dt>
        <dd className="font-medium">
          {person(grid.created_by, grid.created_by_name, grid.created_at)}
        </dd>
      </div>
      {grid.status === "approved" ? (
        <div>
          <dt className="text-muted">{t("approvedBy")}</dt>
          <dd className="font-medium">
            {person(grid.approved_by, grid.approved_by_name, grid.approved_at)}
          </dd>
        </div>
      ) : null}
    </dl>
  );
}

/** DR17, CC4: management approves a draft it did not prepare. */
function Approval({
  grid,
  contractWaits,
  onApproved,
  onStale,
}: {
  grid: PriceList;
  contractWaits: boolean;
  onApproved: (grid: PriceList) => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.pricing.approve");
  const role = useRole();
  const { state } = useSession();
  const step = usePriceStep<PriceList>();
  const [open, setOpen] = useState(false);
  if (grid.status !== "draft" || !role || !canApproveGrid(role)) return null;
  const me = state.phase === "ready" ? state.me?.account_id : undefined;
  if (grid.created_by === me) return <p className="text-sm text-muted">{t("own")}</p>;
  const close = () => {
    const stale = step.error !== null;
    step.setError(null);
    setOpen(false);
    if (stale) onStale();
  };
  async function confirm() {
    const done = await step.run(grid.id, (client, key) => approvePriceList(client, grid.id, key));
    if (!done) return;
    setOpen(false);
    onApproved(done);
  }
  return (
    <>
      <Button className="self-start" onClick={() => setOpen(true)}>
        {t("action")}
      </Button>
      <ConfirmDialog
        open={open}
        title={t("title")}
        confirm={t("confirm")}
        cancel={t("cancel")}
        sending={t("sending")}
        busy={step.busy}
        error={step.error}
        onConfirm={() => void confirm()}
        onClose={close}
      >
        <p>
          {startsAtApproval(grid.effective_on, todayTunis())
            ? t(contractWaits ? "startsReached" : "startsNow")
            : t.rich("starts", { date: () => <DateOnly value={grid.effective_on} /> })}
        </p>
        {contractWaits ? <p>{t("contractWaits")}</p> : null}
        <p>{t("keep")}</p>
      </ConfirmDialog>
    </>
  );
}
