"use client";

import { useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import {
  Badge,
  Button,
  Card,
  Chip,
  Field,
  Input,
  Ltr,
  PageHeader,
  Select,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  ORDER_STATUSES,
  filtersToApiQuery,
  filtersToSearch,
  goNext,
  goPrevious,
  lateMinutes,
  parseOrderFilters,
  toggleLate,
  toggleStatus,
  toggleUnassigned,
  withFilters,
  type OrderFilters,
} from "@/lib/order-filters";
import { splitMinutes } from "@/lib/dashboard";
import { fetchOrders, type Order, type OrdersAnswer } from "@/lib/orders";
import { canCreateOrder, fetchCatalog, zoneOptions } from "@/lib/phone-order";
import { SERVICES } from "@/lib/dispatch-filters";
import type { Locale } from "@fastgo/i18n";
import { DateTime, Money } from "../format";
import { useRole } from "./order-actions";
import { OrderStatusBadge } from "./order-status";
import { ExportButton } from "./export-button";
import { ForbiddenPage, Loading, ReadError } from "./read-states";
import { useRead } from "./use-read";
import { useAddressFilters } from "../use-address-filters";

const LIVE = ["order.status", "parcel.status"] as const;
/** "Sans livreur" also changes when a mission is offered, refused or expires, and only `mission.status` says so. */
const LIVE_UNASSIGNED = [...LIVE, "mission.status"] as const;

/**
 * A02 (BO-03, DR03): the orders, newest first, read only. The address is the source of truth: status, "Sans livreur" and "En retard"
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
  const { answer, reload } = useRead(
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

  // The API's 403 is the no-access page alone: no title, no filters.
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader
        title={nav("commandes")}
        actions={
          <>
            {role && canCreateOrder(role) ? (
              <Button as={Link} href="/commandes/nouvelle" size="sm">
                {phoneOrder("newOrder")}
              </Button>
            ) : null}
            <ExportButton query={query} disabled={filters.errors.tracking} />
          </>
        }
      />
      <FilterBar
        // Keyed on what the text fields hold only: picking a chip or a list keeps the typed, unapplied dates and the focus.
        key={JSON.stringify([
          filters.from,
          filters.to,
          filters.tracking,
          filters.trackingRaw,
          filters.errors.tracking,
        ])}
        filters={filters}
        catalog={zones.answer}
        onChange={go}
      />
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={retry} />
      ) : (
        <Card flush className="flex flex-col">
          {answer.items.length === 0 ? (
            <p className="p-5 text-muted">{t("empty")}</p>
          ) : (
            <Table label={t("caption")} caption={t("caption")} stacked>
              <THead>
                <Tr>
                  <Th>{t("columns.code")}</Th>
                  <Th>{t("columns.sender")}</Th>
                  <Th>{t("columns.route")}</Th>
                  <Th>{t("columns.offer")}</Th>
                  <Th>{t("columns.payment")}</Th>
                  <Th>{t("columns.status")}</Th>
                  <Th>{t("columns.created")}</Th>
                  <Th alignEnd>{t("columns.total")}</Th>
                  <Th alignEnd>{t("columns.cod")}</Th>
                </Tr>
              </THead>
              <TBody>
                {answer.items.map((order) => (
                  <OrderRow key={order.id} order={order} now={now} />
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

function OrderRow({ order, now }: { order: Order; now: Date }) {
  const t = useTranslations("backoffice.orders.list");
  const offers = useTranslations("offers");
  const payments = useTranslations("order.review.payments");
  const closed = useTranslations("account");
  return (
    <Tr>
      <Td label={t("columns.code")}>
        <Link href={`/commandes/${order.id}`} className="font-medium text-orange-dark underline">
          <Ltr mono>{order.tracking_number}</Ltr>
        </Link>
      </Td>
      <Td label={t("columns.sender")}>{order.sender.name ?? closed("closedName")}</Td>
      <Td label={t("columns.route")}>
        {t("route", { from: order.departure.zone_name, to: order.arrival.zone_name })}
      </Td>
      <Td label={t("columns.offer")}>{offers(`${order.service}.name`)}</Td>
      <Td label={t("columns.payment")}>{payments(`${order.payment_mode}.title`)}</Td>
      <Td label={t("columns.status")}>
        <span className="flex flex-col items-start gap-1">
          <OrderStatusBadge status={order.status} />
          <LateMarker order={order} now={now} />
        </span>
      </Td>
      <Td label={t("columns.created")}>
        <DateTime value={order.created_at} />
      </Td>
      <Td alignEnd label={t("columns.total")}>
        <Money millimes={order.total_millimes} />
      </Td>
      <Td alignEnd label={t("columns.cod")}>
        {order.cod_total_millimes > 0 ? <Money millimes={order.cod_total_millimes} /> : "–"}
      </Td>
    </Tr>
  );
}

/** SUI-01 GH-272 (mockup A02): "En retard −8 min" under the status of an open order past its promised time. Nothing otherwise. */
export function LateMarker({ order, now }: { order: Order; now: Date }) {
  const t = useTranslations("backoffice.orders.list");
  const minutes = lateMinutes(order, now);
  if (minutes === null) return null;
  const { hours, minutes: rest } = splitMinutes(minutes);
  return (
    <Badge tone="danger">
      {t.rich("lateBy", {
        hours,
        minutes: rest,
        mm: String(rest).padStart(2, "0"),
        n: (chunks) => <Ltr>{chunks}</Ltr>,
      })}
    </Badge>
  );
}

/**
 * The chips, the two lists (applied at once) and the three fields (applied by the button). The caller keys it on what the fields hold, so
 * they start again from the address when that changes.
 */
function FilterBar({
  filters,
  catalog,
  onChange,
}: {
  filters: OrderFilters;
  /** GET /v1/services; null while it is read. */
  catalog: Awaited<ReturnType<typeof fetchCatalog>> | null;
  onChange: (next: OrderFilters) => void;
}) {
  const t = useTranslations("backoffice.orders.list");
  const status = useTranslations("orders.status");
  const offers = useTranslations("offers");
  const phoneOrder = useTranslations("backoffice.orders.phoneOrder");
  const locale = useLocale() as Locale;
  const zones =
    catalog?.status === "ok"
      ? zoneOptions(catalog.catalog.zones, locale, (name, governorate) =>
          phoneOrder("zoneLabel", { name, governorate }),
        )
      : [];
  // A zone of the address that the list does not hold still shows as chosen, so the list never looks unfiltered.
  const unlisted = filters.zone !== null && !zones.some((z) => z.id === filters.zone);
  const [from, setFrom] = useState(filters.from ?? "");
  const [to, setTo] = useState(filters.to ?? "");
  const [tracking, setTracking] = useState(filters.tracking ?? filters.trackingRaw ?? "");
  const [trackingError, setTrackingError] = useState(filters.errors.tracking);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const typed = new URLSearchParams();
    if (from) typed.set("from", from);
    if (to) typed.set("to", to);
    if (tracking) typed.set("tracking", tracking);
    const parsed = parseOrderFilters(typed);
    // A malformed tracking number is not written to the address: the field says why and nothing changes.
    if (parsed.errors.tracking) {
      setTrackingError(true);
      return;
    }
    onChange(withFilters(filters, { from: parsed.from, to: parsed.to, tracking: parsed.tracking }));
  };
  const reset = () => {
    // The form stays mounted when the address held none of them: what was typed and not applied is cleared here.
    setFrom("");
    setTo("");
    setTracking("");
    setTrackingError(false);
    onChange(
      withFilters(filters, {
        status: [],
        from: null,
        to: null,
        tracking: null,
        late: false,
        service: null,
        zone: null,
        unassigned: false,
      }),
    );
  };
  return (
    <Card as="section" aria-label={t("filtersLabel")} className="flex flex-col gap-4">
      <div role="group" aria-label={t("statusLabel")} className="flex flex-wrap gap-2">
        {ORDER_STATUSES.map((s) => (
          <Chip
            key={s}
            aria-pressed={filters.status.includes(s)}
            onClick={() => onChange(toggleStatus(filters, s))}
          >
            {status(s)}
          </Chip>
        ))}
        <Chip aria-pressed={filters.unassigned} onClick={() => onChange(toggleUnassigned(filters))}>
          {t("unassigned")}
        </Chip>
        <Chip aria-pressed={filters.late} onClick={() => onChange(toggleLate(filters))}>
          {t("late")}
        </Chip>
      </div>
      <form
        onSubmit={submit}
        className="grid items-start gap-3 sm:grid-cols-2 lg:grid-cols-3"
        noValidate
      >
        <Field label={t("offer")}>
          <Select
            value={filters.service ?? ""}
            onChange={(e) =>
              onChange(
                withFilters(filters, {
                  service: SERVICES.find((s) => s === e.target.value) ?? null,
                }),
              )
            }
          >
            <option value="">{t("offerAll")}</option>
            {SERVICES.map((s) => (
              <option key={s} value={s}>
                {offers(`${s}.name`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t("zone")}
          hint={catalog && catalog.status !== "ok" ? t("zonesError") : undefined}
        >
          <Select
            value={filters.zone ?? ""}
            onChange={(e) => onChange(withFilters(filters, { zone: e.target.value || null }))}
          >
            <option value="">{t("zoneAll")}</option>
            {unlisted ? (
              <option value={filters.zone!}>
                {catalog === null ? t("zoneLoading") : t("zoneUnlisted")}
              </option>
            ) : null}
            {zones.map((z) => (
              <option key={z.id} value={z.id}>
                {z.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("tracking")} error={trackingError ? t("trackingInvalid") : undefined}>
          <Input
            dir="ltr"
            value={tracking}
            placeholder="FG-XXXX-XXXX"
            autoComplete="off"
            onChange={(e) => setTracking(e.target.value)}
          />
        </Field>
        <Field label={t("from")} error={filters.errors.range ? t("rangeInvalid") : undefined}>
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label={t("to")}>
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <div className="flex items-end gap-2 self-end">
          <Button type="submit">{t("apply")}</Button>
          <Button type="button" variant="ghost" onClick={reset}>
            {t("reset")}
          </Button>
        </div>
      </form>
    </Card>
  );
}
