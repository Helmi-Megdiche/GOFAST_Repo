"use client";

import { Fragment, useId, useRef, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { formatMonth, type Locale } from "@fastgo/i18n";
import {
  Alert,
  Badge,
  Button,
  Card,
  Chip,
  ChipNav,
  cn,
  Icon,
  Input,
  Ltr,
  Select,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { DateTime, Money } from "@/components/money";
import { Link, useRouter } from "@/i18n/navigation";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import { ordersPort } from "@/lib/data";
import type { OrderFilter, OrdersPage, OrdersQuery } from "@/lib/data/account-orders";
import type { ListOptions } from "@/lib/data/orders-page";
import { FINAL_ORDER_STATES } from "@/lib/data/states";
import { inSpace, ordersQueryToParams, parseOrdersQuery } from "@/lib/account/orders-query";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { monthOf, recentMonths } from "@/lib/data/orders-page";
import { useMedia } from "@/lib/use-media";
import { LoadingRows } from "./loading-shapes";
import { OrderRow } from "./order-row";
import { OrderStatusBadge } from "./order-status";
import { useLoader } from "./use-loader";

/**
 * The merchant's table has one more column (COD) beside the space nav. Cells are tighter, the date
 * goes under the number once the rows are no longer stacked cards (600 px of table width), and below
 * 860 px the offer goes under the recipient, so it never scrolls sideways. Written out in full for
 * Tailwind. The width is in rem like --container-cards: with two units, the wrong rule can come last.
 */
const TIGHT = "@cards:px-2 @[53.75rem]:px-3";
const FOLDED = "@cards:@max-[53.75rem]:hidden";
const UNDER = "hidden text-xs text-muted @cards:@max-[53.75rem]:block";
const DATE_FOLDED = "@cards:hidden";
const DATE_UNDER = "hidden text-xs whitespace-nowrap text-muted @cards:block";

const FILTERS: OrderFilter[] = ["all", "inProgress", "delivered", "failed"];
const MERCHANT_FILTERS: OrderFilter[] = [
  "all",
  "inProgress",
  "deliveryFailed",
  "delivered",
  "failed",
];

type Href = (next: Partial<OrdersQuery>) => { pathname: string; query: Record<string, string> };

/** How a screen reads its URL and writes it back; the Android app has its own default chip. */
export type OrdersListUrl = {
  parse: typeof parseOrdersQuery;
  toParams: typeof ordersQueryToParams;
};
const WEBSITE_URL: OrdersListUrl = { parse: parseOrdersQuery, toParams: ordersQueryToParams };

/** The list of the URL's query: C02 and the Android app's screen (apps/client). */
export function useOrdersList(
  space: OrderSpace,
  url: OrdersListUrl = WEBSITE_URL,
  extra?: ListOptions,
) {
  const { base, merchant, pageSize } = ORDER_SPACES[space];
  const params = useSearchParams();
  const router = useRouter();
  const query = inSpace(url.parse(params), merchant);
  // The first read and a "Try again" ask the source; filters and pages reuse the list (S6).
  const freshRef = useRef(true);
  const { state, reload: reloadList } = useLoader((session) => {
    const fresh = freshRef.current;
    freshRef.current = false;
    return ordersPort().listOrders(session, query, {
      fresh,
      bounded: merchant,
      pageSize,
      ...extra,
    });
  }, JSON.stringify(query));
  const reload = () => {
    freshRef.current = true;
    reloadList();
  };
  const href: Href = (next) => ({
    pathname: base,
    query: url.toParams({ ...query, page: 1, ...next }),
  });
  const go = (next: Partial<OrdersQuery>) => router.replace(href(next), { scroll: false });
  return { query, state, reload, href, go };
}

/**
 * C02 (ESP-04): search, filter chips, month, pages. The URL is the source of truth
 * (`?statut=&mois=&q=&page=`): it is read on every render and every control only writes it, so a
 * reload or a shared link shows the same list. Changing a filter goes back to page 1.
 */
export function OrdersList({ space }: { space: OrderSpace }) {
  const { merchant } = ORDER_SPACES[space];
  const t = useTranslations("orders.list");
  const m = useTranslations("merchantOrders");
  const { query, state, reload, href, go } = useOrdersList(space);
  const searchId = useId();
  const hintId = useId();

  const onSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const typed = new FormData(event.currentTarget).get("q");
    go({ q: typeof typed === "string" ? typed.trim() : "" });
  };

  const ready = state.status === "ready" ? state.data : null;
  const failedOnly = query.filter === "deliveryFailed";
  // Under the failed deliveries, the rows read cannot tell how many orders are in progress.
  const inProgress = ready ? ready.inProgressCount : failedOnly ? null : 0;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        {/* Keyed by the URL's text: a chip or the back button resets the field to what the URL says. */}
        <form key={query.q} role="search" onSubmit={onSearch} className="flex gap-2">
          <label htmlFor={searchId} className="sr-only">
            {t("searchLabel")}
          </label>
          <div className="relative min-w-0 flex-1">
            <Icon
              name="search"
              className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted"
            />
            <Input
              id={searchId}
              name="q"
              type="search"
              defaultValue={query.q}
              placeholder={t("searchPlaceholder")}
              autoComplete="off"
              aria-describedby={merchant ? hintId : undefined}
              maxLength={60}
              className="ps-9"
            />
          </div>
          <Button type="submit" variant="secondary">
            {t("searchSubmit")}
          </Button>
        </form>
        {merchant ? (
          <p id={hintId} className="text-xs text-muted">
            {m("searchHint")}
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {/* On a phone one line, which scrolls to the edge of the screen (L2). */}
        <ChipNav
          label={t("filtersLabel")}
          className="flex-row items-center gap-2 max-sm:-mx-4 max-sm:w-screen max-sm:overflow-x-auto max-sm:px-4 max-sm:py-1 max-sm:*:flex-none sm:flex-wrap"
        >
          {(merchant ? MERCHANT_FILTERS : FILTERS).map((filter) => (
            <Chip
              key={filter}
              as={Link}
              href={href({ filter })}
              scroll={false}
              aria-current={query.filter === filter ? "page" : undefined}
            >
              {filter !== "inProgress"
                ? t(`filters.${filter}`)
                : inProgress === null
                  ? t("filters.inProgressNoCount")
                  : t("filters.inProgress", { count: inProgress })}
            </Chip>
          ))}
        </ChipNav>
        <MonthSelect
          months={merchant ? recentMonths(new Date()) : (ready?.months ?? [])}
          label={merchant ? m("period") : t("monthLabel")}
          anyLabel={merchant && !failedOnly ? m("lastDays") : t("allMonths")}
          value={query.month}
          onChange={(month) => go({ month })}
        />
      </div>

      {/* A polite live region: the count of the new list is announced once it has arrived. */}
      <p role="status" className="text-sm text-muted">
        {ready && ready.total > 0
          ? t("count", { shown: ready.rows.length, total: ready.total })
          : ""}
      </p>

      {state.status === "loading" ? (
        <LoadingRows>{t("loading")}</LoadingRows>
      ) : state.status === "error" ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {t("error.title")}
            <Button size="sm" variant="secondary" onClick={reload}>
              {t("error.retry")}
            </Button>
          </span>
        </Alert>
      ) : (
        <Results
          page={state.data}
          href={href}
          space={space}
          searched={query.q !== ""}
          noneWaiting={failedOnly && !query.month && !query.q}
          filtered={failedOnly}
        />
      )}
    </div>
  );
}

export function MonthSelect({
  months,
  label: fieldLabel,
  anyLabel,
  value,
  onChange,
}: {
  months: string[];
  label: string;
  /** What no month chosen means: every month, or the last 30 days. */
  anyLabel: string;
  value: string | null;
  onChange: (month: string | null) => void;
}) {
  const locale = useLocale() as Locale;
  const id = useId();
  // The month in the URL stays selectable while the list is loading or if it has no order.
  const options = value && !months.includes(value) ? [value, ...months] : months;
  return (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="text-xs font-medium text-muted">
        {fieldLabel}
      </label>
      <Select
        id={id}
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value || null)}
        className="h-[34px] rounded-full text-xs"
      >
        <option value="">{anyLabel}</option>
        {options.map((month) => (
          <option key={month} value={month}>
            {formatMonth(month, locale)}
          </option>
        ))}
      </Select>
    </div>
  );
}

/** No frame where the rows are stacked: each one is a card of its own there. */
export function TableCard({ children }: { children: ReactNode }) {
  return (
    <Card flush className="max-[900px]:border-0 max-[900px]:bg-transparent">
      {children}
    </Card>
  );
}

function Results({
  page,
  href,
  space,
  searched,
  noneWaiting,
  filtered,
}: {
  page: OrdersPage;
  href: Href;
  space: OrderSpace;
  searched: boolean;
  /** R503: the failed-deliveries filter alone, so an empty list means none waits. */
  noneWaiting: boolean;
  /** R503: the read itself is filtered, so no row says nothing about the account's orders. */
  filtered: boolean;
}) {
  const { base, merchant } = ORDER_SPACES[space];
  const t = useTranslations("orders.list");
  const m = useTranslations("merchantOrders");
  const o = useTranslations("offers");
  const account = useTranslations("account");
  const parcel = useTranslations("parcels.status");
  // The customer's seven columns keep their look; the merchant's table sits in a card, like P05.
  const Frame = merchant ? TableCard : Fragment;
  const tight = merchant ? TIGHT : undefined;
  const folded = merchant ? FOLDED : undefined;
  const dateFolded = merchant ? DATE_FOLDED : undefined;

  const phone = useMedia("(width < 45rem)");

  if (page.total === 0 && noneWaiting) return <Alert tone="info">{t("noFailedDelivery")}</Alert>;
  // A merchant who searched is told about the search, not to search.
  if (page.accountTotal === 0 && page.total === 0 && !(merchant && searched) && !filtered) {
    if (merchant) {
      return (
        <Card className="flex flex-col items-start gap-3">
          <h2 className="text-h4">{m("emptyTitle")}</h2>
          <p className="text-muted">{m("emptyText")}</p>
          <div className="flex flex-wrap gap-3">
            <Button as={Link} href="/commander">
              {m("order")}
            </Button>
            <Button as={Link} href="/pro/import" variant="secondary">
              {m("import")}
            </Button>
          </div>
        </Card>
      );
    }
    return (
      <Card className="flex flex-col items-start gap-3">
        <h2 className="text-h4">{t("emptyTitle")}</h2>
        <p className="text-muted">{t("emptyText")}</p>
        <Button as={Link} href="/commander">
          {t("order")}
        </Button>
      </Card>
    );
  }
  if (page.total === 0)
    return <Alert tone="info">{t(searched ? "noResults" : "noneHere")}</Alert>;

  if (phone)
    return (
      <>
        <PhoneRows rows={page.rows} space={space} />
        <OrdersPagination page={page} href={href} />
      </>
    );
  return (
    <>
      <Frame>
        <Table label={t("title")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th className={tight}>{t("columns.code")}</Th>
              <Th className={tight}>{t("columns.recipient")}</Th>
              <Th className={cn(tight, folded)}>{t("columns.offer")}</Th>
              <Th className={tight}>{t("columns.status")}</Th>
              <Th className={cn(tight, dateFolded)}>{t("columns.date")}</Th>
              {merchant ? (
                <Th alignEnd className={tight}>
                  {m("cod")}
                </Th>
              ) : null}
              <Th alignEnd className={tight}>
                {t("columns.price")}
              </Th>
              <Th className={tight}>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {page.rows.map((row) => {
              const over = FINAL_ORDER_STATES.includes(row.status);
              return (
                <Tr key={row.code}>
                  <Td label={t("columns.code")} className={tight}>
                    <span>
                      <Ltr mono className={merchant ? "whitespace-nowrap" : undefined}>
                        {row.code}
                      </Ltr>
                      {merchant ? (
                        <span className={DATE_UNDER}>
                          <DateTime value={row.createdAt} style="date" />
                        </span>
                      ) : null}
                    </span>
                  </Td>
                  <Td label={t("columns.recipient")} className={tight}>
                    <span>
                      <bdi>
                        {row.recipientName === CLOSED_ACCOUNT_NAME
                          ? account("closedName")
                          : row.recipientName}
                      </bdi>
                      {merchant ? <span className={UNDER}>{o(`${row.service}.name`)}</span> : null}
                    </span>
                  </Td>
                  <Td label={t("columns.offer")} className={cn(tight, folded)}>
                    {o(`${row.service}.name`)}
                  </Td>
                  <Td label={t("columns.status")} className={tight}>
                    {merchant && (row.priceToAnswer || row.deliveryFailed) ? (
                      <span className="flex flex-col items-start gap-1 @max-cards:items-end">
                        <OrderStatusBadge status={row.status} returning={row.returning} />
                        {row.deliveryFailed ? (
                          <Badge tone="warning" icon="warn">
                            {parcel("delivery_failed")}
                          </Badge>
                        ) : null}
                        {row.priceToAnswer ? (
                          <Badge tone="warning" icon="warn">
                            {m("priceToAnswer")}
                          </Badge>
                        ) : null}
                      </span>
                    ) : (
                      <OrderStatusBadge status={row.status} returning={row.returning} />
                    )}
                  </Td>
                  <Td label={t("columns.date")} className={cn(tight, dateFolded)}>
                    <DateTime value={row.createdAt} style="date" />
                  </Td>
                  {merchant ? (
                    <Td alignEnd label={m("cod")} className={tight}>
                      {row.codTotalMillimes > 0 ? (
                        <Money millimes={row.codTotalMillimes} />
                      ) : (
                        <span className="text-muted">{m("codNone")}</span>
                      )}
                    </Td>
                  ) : null}
                  <Td alignEnd label={t("columns.price")} className={tight}>
                    <Money millimes={row.totalMillimes} />
                  </Td>
                  <Td className={tight}>
                    <Button
                      as={Link}
                      href={`${base}/${row.code}`}
                      size="sm"
                      variant="secondary"
                      aria-label={
                        over ? t("viewOf", { code: row.code }) : t("trackOf", { code: row.code })
                      }
                    >
                      {over ? t("view") : t("track")}
                    </Button>
                  </Td>
                </Tr>
              );
            })}
          </TBody>
        </Table>
      </Frame>
      <OrdersPagination page={page} href={href} />
    </>
  );
}

/** L2: the whole row is the link. What asks the merchant for an answer stays with the state. */
function PhoneRows({ rows, space }: { rows: OrdersPage["rows"]; space: OrderSpace }) {
  const { base, merchant } = ORDER_SPACES[space];
  const t = useTranslations("orders.list");
  const m = useTranslations("merchantOrders");
  const parcel = useTranslations("parcels.status");
  const thisYear = monthOf(new Date().toISOString()).slice(0, 4);
  return (
    <ul
      aria-label={t("title")}
      className="-mx-4 divide-y divide-line border-y border-line bg-surface"
    >
      {rows.map((row) => (
        <OrderRow
          key={row.code}
          row={row}
          href={`${base}/${row.code}`}
          end={
            <span className="flex max-w-[46%] flex-none flex-col items-end gap-1 text-end">
              <OrderStatusBadge status={row.status} returning={row.returning} />
              <span className="text-sm font-semibold">
                <Money millimes={row.totalMillimes} />
              </span>
            </span>
          }
        >
          <span className="flex flex-wrap gap-x-2 text-xs text-muted">
            <Ltr mono>{row.code}</Ltr>
            <DateTime
              value={row.createdAt}
              style={monthOf(row.createdAt).startsWith(thisYear) ? "shortDate" : "mediumDate"}
            />
          </span>
          {merchant && row.codTotalMillimes > 0 ? (
            <span className="text-xs text-muted">
              {m("cod")} <Money millimes={row.codTotalMillimes} />
            </span>
          ) : null}
          {merchant && row.deliveryFailed ? (
            <Badge tone="warning" icon="warn" className="self-start">
              {parcel("delivery_failed")}
            </Badge>
          ) : null}
          {merchant && row.priceToAnswer ? (
            <Badge tone="warning" icon="warn" className="self-start">
              {m("priceToAnswer")}
            </Badge>
          ) : null}
        </OrderRow>
      ))}
    </ul>
  );
}

export function OrdersPagination({
  page,
  href,
  className,
}: {
  page: OrdersPage;
  href: Href;
  className?: string;
}) {
  const t = useTranslations("orders.list");
  if (page.pages <= 1) return null;
  return (
    <nav aria-label={t("pagination")} className="flex items-center justify-between gap-3">
      {page.page > 1 ? (
        <Button
          as={Link}
          href={href({ page: page.page - 1 })}
          scroll={false}
          variant="secondary"
          size="sm"
          className={className}
        >
          {t("previous")}
        </Button>
      ) : (
        <span />
      )}
      <span className="text-sm text-muted">
        {t("page", { page: page.page, pages: page.pages })}
      </span>
      {page.page < page.pages ? (
        <Button
          as={Link}
          href={href({ page: page.page + 1 })}
          scroll={false}
          variant="secondary"
          size="sm"
          className={className}
        >
          {t("next")}
        </Button>
      ) : (
        <span />
      )}
    </nav>
  );
}
