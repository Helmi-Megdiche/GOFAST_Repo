"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Button,
  Card,
  Checkbox,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  filtersToApiQuery,
  filtersToSearch,
  goNext,
  goPrevious,
  parseOrderFilters,
  minutesToPromise,
} from "@/lib/order-filters";
import { fetchOrders, type Order, type OrdersAnswer } from "@/lib/orders";
import { canCreateOrder, fetchCatalog } from "@/lib/phone-order";
import {
  MAX_LABEL_ORDERS,
  dropUnprintable,
  pageTick,
  togglePage,
  toggleOrder,
} from "@/lib/order-labels";
import { canPrintLabels, isLabelPrintable } from "@/lib/parcels";
import { DateTime, Money, Name } from "../format";
import { Duration } from "./duration";
import { useRole } from "./order-actions";
import { LateMarker, OrderStatusBadge } from "./order-status";
import { OrderFilterLine } from "./order-filter-line";
import { ExportButton } from "./export-button";
import { LabelsButton } from "./labels-button";
import { ForbiddenPage, Loading, ReadError } from "./read-states";
import { useRead } from "./use-read";
import { useAddressFilters } from "../use-address-filters";

const LIVE = ["order.status", "parcel.status"] as const;
/** "Sans livreur" also changes when a mission is offered, refused or expires, and only `mission.status` says so. */
const LIVE_UNASSIGNED = [...LIVE, "mission.status"] as const;

const printableOrder = (order: Order) => order.parcels.some(isLabelPrintable);

/**
 * A02 (BO-03, DR03): the orders, newest first; nothing of an order changes here. ZB7 BO-08: the DR10 roles tick orders and print their
 * labels. The ticks hold across the pages of one list and are dropped when a filter changes. The address is the source of truth: status, "Sans livreur" and "En retard"
 * chips, the offer, the zone, the two dates, the exact tracking number and the cursors of the pages already seen. Not drawn: a driver
 * column, because the list items carry no `staff` (the detail alone has it), and a total count, which the API does not return.
 * SUI-01 GH-272: the `late` chip (`late=1`) and the "En retard" marker of a row use `eta_at`.
 */
export function OrdersScreen() {
  const t = useTranslations("backoffice.orders.list");
  const nav = useTranslations("backoffice.nav.items");
  const phoneOrder = useTranslations("backoffice.orders.phoneOrder");
  const role = useRole();
  const params = useSearchParams();
  const [filters, go] = useAddressFilters(
    parseOrderFilters(new URLSearchParams(params.toString())),
    filtersToSearch,
  );
  // The zones of the filter come from the public GET /v1/services: all five roles of DR03 open this list, while GET /v1/zones refuses
  // Agent and Service client and GET /v1/dispatch/zones refuses Service client. It lists the active zones only. Its own read, so its
  // failure is a hint under the field and never replaces the list.
  const zones = useRead((client) => fetchCatalog(client), "order-filter-zones");
  // Not `filtersToSearch`: it drops a malformed tracking number, and the address holding one must still read as another list.
  const key = JSON.stringify(filters);

  const query = filtersToApiQuery(filters);
  const now = new Date();
  // A malformed tracking number matches no order: nothing is asked, so the list never shows orders the person did not filter on.
  const { answer, reload, refresh } = useRead(
    (client) =>
      filters.errors.tracking
        ? Promise.resolve<OrdersAnswer>({ status: "ok", items: [], nextCursor: null })
        : fetchOrders(client, query),
    key,
    filters.unassigned ? LIVE_UNASSIGNED : LIVE,
  );
  // A refused page (stale or bad cursor) retries from the first page; any other failure retries as it is.
  const retry = () =>
    answer?.status === "rejected" && filters.cursors.length > 0
      ? go({ ...filters, cursors: [] })
      : reload();

  const mayPrint = role !== null && canPrintLabels(role);
  // ZB7: what is ticked belongs to one list (every filter, not the page).
  const listKey = JSON.stringify({ ...filters, cursors: [] });
  // `turn` counts the changes the person made, not the ones of a re-read.
  const [selection, setSelection] = useState<{ list: string; ids: string[]; turn: number }>({
    list: listKey,
    ids: [],
    turn: 0,
  });
  const rows =
    answer?.status === "ok"
      ? answer.items.map((order) => ({ id: order.id, printable: printableOrder(order) }))
      : [];
  const ticked = selection.list === listKey ? dropUnprintable(selection.ids, rows) : [];
  if (selection.list !== listKey || ticked !== selection.ids)
    setSelection({ ...selection, list: listKey, ids: ticked });
  const select = (ids: string[]) => setSelection({ list: listKey, ids, turn: selection.turn + 1 });
  const onPage = rows.filter((r) => r.printable).map((r) => r.id);
  const header = pageTick(ticked, onPage);
  const full = ticked.length >= MAX_LABEL_ORDERS;

  // A cursor counts too: an empty later page does not mean there is no order at all.
  const filtered = filtersToSearch(filters) !== "" || filters.errors.tracking;

  // The API's 403 is the no-access page alone: no title, no filters.
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader
        title={nav("commandes")}
        actions={
          // Aligned at the top: the hint under the label format must not move the other buttons.
          <div className="flex flex-wrap items-start gap-2">
            {role && canCreateOrder(role) ? (
              // On a phone only: from the desktop width the top bar has it on every page.
              <Button as={Link} href="/commandes/nouvelle" size="sm" className="md:hidden">
                {phoneOrder("newOrder")}
              </Button>
            ) : null}
            {/* Keyed on the filters, not the page: an export of filters that were left saves no file. */}
            <ExportButton
              key={`export ${listKey}`}
              query={query}
              disabled={filters.errors.tracking}
            />
            {mayPrint ? (
              <LabelsButton
                ids={ticked}
                choice={`${selection.turn} ${listKey}`}
                onStale={refresh}
              />
            ) : null}
          </div>
        }
      />
      <OrderFilterLine filters={filters} catalog={zones.answer} onChange={go} />
      {mayPrint ? (
        <SelectionBar count={ticked.length} full={full} onClear={() => select([])} />
      ) : null}
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={retry} />
      ) : (
        <Card flush className="flex flex-col">
          {answer.items.length === 0 ? (
            <p className="p-5 text-muted">{t(filtered ? "empty" : "none")}</p>
          ) : (
            <Table label={t("caption")} caption={t("caption")} stacked stickyHead>
              <THead>
                <Tr>
                  {mayPrint ? (
                    <Th className={TICK_CELL}>
                      {/* Below 480 px the header is only read out: a box nobody sees must not be reachable. */}
                      <span className="group-data-stacked/table:@max-cards:hidden">
                        <PageCheckbox
                          state={header}
                          disabled={onPage.length === 0 || (full && header === "none")}
                          onToggle={() => select(togglePage(ticked, onPage))}
                        />
                      </span>
                    </Th>
                  ) : null}
                  <Th className={CELL}>{t("columns.code")}</Th>
                  <Th className={CELL}>{t("columns.sender")}</Th>
                  <Th className={CELL}>{t("columns.route")}</Th>
                  <Th className={CELL}>{t("columns.offer")}</Th>
                  <Th className={CELL}>{t("columns.payment")}</Th>
                  <Th className={CELL}>{t("columns.driver")}</Th>
                  <Th className={CELL}>{t("columns.status")}</Th>
                  <Th className={CELL}>{t("columns.created")}</Th>
                  <Th className={CELL}>{t("columns.delay")}</Th>
                  <Th alignEnd className={CELL}>
                    {t("columns.total")}
                  </Th>
                  <Th alignEnd className={CELL}>
                    {t("columns.cod")}
                  </Th>
                </Tr>
              </THead>
              <TBody>
                {answer.items.map((order) => (
                  <OrderRow
                    key={order.id}
                    order={order}
                    now={now}
                    tick={
                      mayPrint
                        ? {
                            checked: ticked.includes(order.id),
                            disabled:
                              !printableOrder(order) || (full && !ticked.includes(order.id)),
                            onToggle: () => select(toggleOrder(ticked, order.id)),
                          }
                        : null
                    }
                  />
                ))}
              </TBody>
            </Table>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
            <p className="text-sm text-muted">
              {t("summary", { count: answer.items.length, page: filters.cursors.length + 1 })}
            </p>
            <nav aria-label={t("pagination")} className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={filters.cursors.length === 0}
                onClick={() => go(goPrevious(filters))}
              >
                {t("previous")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={answer.nextCursor === null}
                onClick={() => answer.nextCursor && go(goNext(filters, answer.nextCursor))}
              >
                {t("next")}
              </Button>
            </nav>
          </div>
        </Card>
      )}
    </>
  );
}

const TICK_CELL = "@cards:w-px @cards:ps-4 @cards:pe-1";
/** Tighter than the shared cells, so the twelve columns hold at 1440 px with the number on one line. From 480 px only: a card keeps the shared padding. */
const CELL = "@cards:px-2";

/** The header checkbox: every printable order of the page, mixed when only some are ticked. */
function PageCheckbox({
  state,
  disabled,
  onToggle,
}: {
  state: "none" | "some" | "all";
  disabled: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations("backoffice.orders.list.labels");
  return (
    <Checkbox
      ref={(input) => {
        if (input) input.indeterminate = state === "some";
      }}
      label={<span className="sr-only">{t("selectPage")}</span>}
      checked={state === "all"}
      disabled={disabled}
      onChange={onToggle}
    />
  );
}

/** How many orders are ticked, the way to untick them all, and the limit once it is reached. */
function SelectionBar({
  count,
  full,
  onClear,
}: {
  count: number;
  full: boolean;
  onClear: () => void;
}) {
  const t = useTranslations("backoffice.orders.list.labels");
  return (
    <div className={count > 0 ? "flex flex-wrap items-center gap-3" : "sr-only"}>
      {/* Always mounted, so the first count is announced. */}
      <p role="status" className="flex flex-wrap gap-x-3 text-sm">
        {count > 0 ? <span className="font-semibold">{t("selected", { count })}</span> : null}{" "}
        {full ? <span>{t("limit", { max: String(MAX_LABEL_ORDERS) })}</span> : null}
      </p>
      {count > 0 ? (
        <Button size="sm" variant="ghost" onClick={onClear}>
          {t("clear")}
        </Button>
      ) : null}
    </div>
  );
}

/** BO-03: the time left to the promised time, or how late ("−8 min"), else a dash. */
function Delay({ order, now }: { order: Order; now: Date }) {
  const t = useTranslations("backoffice.orders.list.delay");
  const minutes = minutesToPromise(order, now);
  if (minutes === null) return "–";
  const time = () => <Duration minutes={Math.abs(minutes)} />;
  return minutes < 0 ? (
    <span className="font-semibold text-danger">{t.rich("late", { time })}</span>
  ) : (
    <span>{t.rich("left", { time })}</span>
  );
}

function OrderRow({
  order,
  now,
  tick,
}: {
  order: Order;
  now: Date;
  tick: { checked: boolean; disabled: boolean; onToggle: () => void } | null;
}) {
  const labels = useTranslations("backoffice.orders.list.labels");
  const t = useTranslations("backoffice.orders.list");
  const offers = useTranslations("offers");
  const payments = useTranslations("order.review.payments");
  const closed = useTranslations("account");
  return (
    <Tr>
      {tick ? (
        <Td label={labels("column")} className={TICK_CELL}>
          <Checkbox
            label={
              <span className="sr-only">
                {labels("selectOrder", { number: order.tracking_number })}
              </span>
            }
            checked={tick.checked}
            disabled={tick.disabled}
            onChange={tick.onToggle}
          />
        </Td>
      ) : null}
      <Td className={CELL} label={t("columns.code")}>
        <Link href={`/commandes/${order.id}`} className="font-medium text-orange-dark underline">
          <span className="whitespace-nowrap">
            <Ltr mono>{order.tracking_number}</Ltr>
          </span>
        </Link>
      </Td>
      <Td className={CELL} label={t("columns.sender")}>
        <Name>{order.sender.name ?? closed("closedName")}</Name>
      </Td>
      <Td className={CELL} label={t("columns.route")}>
        {t("route", { from: order.departure.zone_name, to: order.arrival.zone_name })}
      </Td>
      <Td className={CELL} label={t("columns.offer")}>
        {offers(`${order.service}.name`)}
      </Td>
      <Td className={CELL} label={t("columns.payment")}>
        {payments(`${order.payment_mode}.title`)}
      </Td>
      <Td className={CELL} label={t("columns.driver")}>
        {order.staff_summary?.driver_name ? <Name>{order.staff_summary.driver_name}</Name> : "–"}
      </Td>
      <Td className={CELL} label={t("columns.status")}>
        <span className="flex flex-col items-start gap-1">
          <OrderStatusBadge status={order.status} />
          <LateMarker order={order} now={now} />
        </span>
      </Td>
      <Td className={CELL} label={t("columns.created")}>
        <DateTime value={order.created_at} />
      </Td>
      <Td className={CELL} label={t("columns.delay")}>
        <Delay order={order} now={now} />
      </Td>
      <Td alignEnd className={CELL} label={t("columns.total")}>
        <Money millimes={order.total_millimes} />
      </Td>
      <Td alignEnd className={CELL} label={t("columns.cod")}>
        {order.cod_total_millimes > 0 ? <Money millimes={order.cod_total_millimes} /> : "–"}
      </Td>
    </Tr>
  );
}
