import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { useLocation } from "react-router";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "use-intl";
import { formatMonth, type Locale } from "@fastgo/i18n";
import { Alert, Button, Chip, ChipNav, cn, Icon, Input, type BadgeTone } from "@fastgo/ui";
import { ORDER_STATUS_LOOK, OrderStatusBadge } from "@/components/account/order-status";
import { OrdersPagination, useOrdersList } from "@/components/account/orders-list";
import { DateTime, Money } from "@/components/money";
import { arrivalOf } from "@/lib/order/arrival";
import { Link } from "@/i18n/navigation";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import { monthOf, type OrderFilter, type OrderRow } from "@/lib/data/orders-page";
import { FINAL_ORDER_STATES } from "@/lib/data/states";
import { Heading } from "~/components/heading";
import { UNDER_CLOCK } from "~/components/screen-header";
import { APP_ORDERS_URL, signEntry } from "~/lib/orders-url";

const BASE = "/compte/commandes";
const FILTERS: OrderFilter[] = ["inProgress", "delivered", "failed", "all"];

const ICON_TONES: Record<BadgeTone, string> = {
  success: "bg-success-light text-success",
  warning: "bg-warning-light text-warning",
  info: "bg-info-light text-info-dark",
  danger: "bg-danger-light text-danger",
  neutral: "bg-neutral-light text-ink",
  orange: "bg-orange-light text-orange-dark",
};

/** AC12: the account's orders. The URL holds the chip, the search and the page, as C02. */
export function OrdersScreen() {
  const t = useTranslations("orders.list");
  const words = useTranslations();
  const { query, state, reload, href, go } = useOrdersList("customer", APP_ORDERS_URL, {
    forApp: true,
  });
  const [searching, setSearching] = useState(false);
  const params = useSearchParams();
  const { key } = useLocation();
  useEffect(signEntry, [key]);
  const searchId = useId();
  const open = searching || query.q !== "";
  const page = state.status === "ready" ? state.data : null;

  // Opened by the icon: type at once. A search from the URL does not take the focus.
  const focusNew = useCallback((input: HTMLInputElement | null) => {
    if (input?.value === "") input.focus();
  }, []);
  const onSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const typed = new FormData(event.currentTarget).get("q");
    // No chip named: the search looks everywhere, not only at the orders under way.
    go({
      q: typeof typed === "string" ? typed.trim() : "",
      filter: params.get("statut") ? query.filter : "all",
    });
  };
  const toggle = () => {
    setSearching(!open);
    if (query.q) go({ q: "" });
  };

  return (
    <div className="flex flex-1 flex-col" data-app-orders="">
      <header
        className={cn(
          "flex flex-col gap-3 bg-surface px-4 pt-[calc(0.5rem+var(--inset-top))] pb-3",
          UNDER_CLOCK,
        )}
      >
        <div className="flex min-h-12 items-center justify-between gap-1">
          <Heading className="min-w-0 text-xl font-semibold wrap-anywhere">
            {words("account.nav.orders")}
          </Heading>
          <button
            type="button"
            aria-label={open ? words("claims.detail.close") : t("searchSubmit")}
            aria-expanded={open}
            onClick={toggle}
            className="-me-3 inline-flex size-12 flex-none cursor-pointer items-center justify-center rounded-full text-ink"
          >
            <Icon name={open ? "x" : "search"} />
          </button>
        </div>
        {open ? (
          <form key={query.q} role="search" onSubmit={onSearch} className="flex gap-2">
            <label htmlFor={searchId} className="sr-only">
              {t("searchLabel")}
            </label>
            <Input
              id={searchId}
              name="q"
              type="search"
              defaultValue={query.q}
              placeholder={t("searchLabel")}
              autoComplete="off"
              ref={focusNew}
              maxLength={60}
              className="min-w-0 flex-1"
            />
            <Button type="submit" variant="secondary" className="min-h-12">
              {t("searchSubmit")}
            </Button>
          </form>
        ) : null}
        <Link
          href={`${BASE}/recurrentes`}
          className="inline-flex min-h-12 items-center gap-2 self-start text-sm font-semibold text-orange-dark"
        >
          <Icon name="cal" />
          {words("recurring.listLink")}
        </Link>
        <ChipNav label={t("filtersLabel")} className="flex-row flex-wrap items-center gap-2">
          {FILTERS.map((filter) => (
            <Chip
              key={filter}
              as={Link}
              href={href({ filter })}
              replace
              className="min-h-12"
              aria-current={query.filter === filter ? "page" : undefined}
            >
              {filter === "inProgress"
                ? t("filters.inProgress", { count: page?.inProgressCount ?? 0 })
                : t(`filters.${filter}`)}
            </Chip>
          ))}
        </ChipNav>
      </header>

      <p role="status" className="sr-only">
        {page && page.total > 0 ? t("count", { shown: page.rows.length, total: page.total }) : ""}
      </p>

      {state.status === "loading" ? (
        <p aria-busy="true" className="p-4 text-muted">
          {t("loading")}
        </p>
      ) : state.status === "error" ? (
        <div className="p-4">
          <Alert tone="error">
            <span className="flex flex-col items-start gap-2">
              {t("error.title")}
              <Button variant="secondary" className="min-h-12" onClick={reload}>
                {t("error.retry")}
              </Button>
            </span>
          </Alert>
        </div>
      ) : state.data.total === 0 ? (
        <div className="flex flex-col gap-2 p-4">
          {state.data.accountTotal === 0 ? (
            <>
              <h2 className="text-h4">{t("emptyTitle")}</h2>
              <p className="text-muted">{t("emptyText")}</p>
            </>
          ) : (
            <Alert tone="info">{t("noResults")}</Alert>
          )}
        </div>
      ) : (
        <div className="flex flex-col pb-3">
          <Rows rows={state.data.rows} />
          <div className="px-4 pt-3 empty:hidden">
            <OrdersPagination page={state.data} href={href} className="min-h-12" />
          </div>
        </div>
      )}

      {/* Sticky, not fixed: it takes its own room, so the last row is never under it. */}
      <Button
        as={Link}
        href="/commander"
        size="lg"
        className="sticky bottom-[calc(5.5rem+var(--inset-bottom))] z-20 mx-4 mt-auto mb-4 self-end shadow-card"
      >
        <Icon name="plus" />
        {words("clientApp.orders.new")}
      </Button>
    </div>
  );
}

/** The orders under way first, then the finished ones under their month (Tunis). */
function Rows({ rows }: { rows: OrderRow[] }) {
  const locale = useLocale() as Locale;
  const finished = (row: OrderRow) => FINAL_ORDER_STATES.includes(row.status);
  const running = rows.filter((row) => !finished(row));
  const months = new Map<string, OrderRow[]>();
  for (const row of rows.filter(finished)) {
    const month = monthOf(row.createdAt);
    months.set(month, [...(months.get(month) ?? []), row]);
  }
  return (
    <>
      {running.length > 0 ? <Group rows={running} /> : null}
      {[...months].map(([month, group]) => (
        <section key={month}>
          <h2 className="px-4 pt-4 pb-2 text-sm font-medium text-muted first-letter:uppercase">
            {formatMonth(month, locale)}
          </h2>
          <Group rows={group} />
        </section>
      ))}
    </>
  );
}

function Group({ rows }: { rows: OrderRow[] }) {
  return (
    <ul className="divide-y divide-line border-y border-line bg-surface">
      {rows.map((row) => (
        <Row key={row.code} row={row} />
      ))}
    </ul>
  );
}

function Row({ row }: { row: OrderRow }) {
  const offers = useTranslations("offers");
  const account = useTranslations("account");
  const look = ORDER_STATUS_LOOK[row.status];
  const finished = FINAL_ORDER_STATES.includes(row.status);
  return (
    <li>
      <Link href={`${BASE}/${row.code}`} className="flex min-h-18 items-center gap-3 px-4 py-3">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-10 flex-none items-center justify-center rounded-full",
            ICON_TONES[look.tone],
          )}
        >
          <Icon name={look.icon} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <bdi className="self-start font-medium break-words">
            {row.recipientName === CLOSED_ACCOUNT_NAME ? account("closedName") : row.recipientName}
          </bdi>
          <span className="flex flex-wrap gap-x-3 text-sm text-muted">
            {row.status === "in_transit" && row.etaUtc && !row.returning ? (
              <span>
                <Arrives at={row.etaUtc} />
              </span>
            ) : (
              <>
                {finished ? null : <span>{offers(`${row.service}.name`)}</span>}
                <DateTime value={row.createdAt} style="date" />
                {finished ? <Money millimes={row.totalMillimes} /> : null}
              </>
            )}
          </span>
        </span>
        <OrderStatusBadge status={row.status} returning={row.returning} />
      </Link>
    </li>
  );
}

/** GH-617: "Arrive vers 14 h 20", or before the end of a day (Standard's midnight). */
function Arrives({ at }: { at: string }) {
  const t = useTranslations("clientApp.orders");
  const arrival = arrivalOf(at);
  if (arrival.kind === "endOfToday") return t("arrivesToday");
  if (arrival.kind === "endOfDay") {
    return t.rich("arrivesDay", { date: () => <DateTime value={arrival.day} style="date" /> });
  }
  return t.rich("arrives", { time: () => <DateTime value={at} style={arrival.style} /> });
}
