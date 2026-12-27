"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import {
  Button,
  Card,
  Chip,
  KpiTile,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { isBackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Link } from "@/i18n/navigation";
import {
  PERIODS,
  changeOf,
  fetchDashboard,
  fetchDashboardMoney,
  parsePeriod,
  percentOf,
  splitMinutes,
  type Dashboard,
  type DashboardMoneyAnswer,
  type Period,
} from "@/lib/dashboard";
import { canOpen, pathOf } from "@/lib/nav";
import { useAlertCount } from "../alerts/alert-count";
import { DateTime, Money } from "../format";
import { OrderStatusBadge } from "../orders/order-status";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useLive } from "../live";
import { useSession } from "../session";
import { monthName } from "../indicators/month-name";
import { HoursChart } from "./hours-chart";

/** The events that make both reads stale. */
const LIVE = ["order.status", "parcel.status", "mission.status"];
/** The API serves the same money for a minute: figures read this long after an event hold it. */
const MONEY_KEPT_MS = 61_000;

/** Numbers, amounts and codes stay left to right inside Arabic text. */
const n = (chunks: ReactNode) => <Ltr>{chunks}</Ltr>;

/**
 * A01 (BO-01, DR01, DR02): the dashboard, read only, as of one moment (refresh button; it reads again on an order, parcel or mission event). The period is in the address.
 * The API sends counts; the percentages are worked out here. A value the API cannot compute yet is null and says "not available yet",
 * never 0. The money is a read of its own, for the roles of the Direction screen only (DR02): neither waits for the other, and it does
 * not follow the period. No target is shown (none is in the spec).
 */
export function DashboardScreen() {
  const t = useTranslations("backoffice.dashboard");
  const nav = useTranslations("backoffice.nav.items");
  const period = parsePeriod(useSearchParams().get("period"));
  const { answer, reload } = useRead((client) => fetchDashboard(client, period), period, LIVE);
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  const seesMoney = isBackofficeRole(role) && canOpen(role, "direction");
  // Read here, under a key without the period: a tab change keeps it. Without the right, nothing is sent and no section is drawn.
  const money = useRead<DashboardMoneyAnswer>(
    (client) =>
      seesMoney ? fetchDashboardMoney(client) : Promise.resolve({ status: "forbidden" }),
    seesMoney ? "money" : "no-money",
    LIVE,
  );
  // Each event reads the money at once, but may get figures kept from before it: the last one reads once more when they are over.
  const { refresh: refreshMoney } = money;
  const again = useRef<ReturnType<typeof setTimeout>>(undefined);
  useLive(LIVE, () => {
    clearTimeout(again.current);
    if (seesMoney) again.current = setTimeout(refreshMoney, MONEY_KEPT_MS);
  });
  useEffect(() => () => clearTimeout(again.current), []);
  const reloadBoth = () => {
    reload();
    money.reload();
  };

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const data = answer?.status === "ok" ? answer.dashboard : null;
  return (
    <>
      <PageHeader
        title={nav("tableauDeBord")}
        subtitle={
          data &&
          t.rich("updated", { time: () => <DateTime value={data.generated_at} style="time" /> })
        }
        actions={
          <Button variant="secondary" onClick={reloadBoth}>
            {t("refresh")}
          </Button>
        }
      />
      <PeriodTabs period={period} />
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : !data ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <>
          <ToHandle data={data} />
          <Counts data={data} period={period} />
          {data.by_hour ? <HoursChart hours={data.by_hour} /> : null}
          <Drivers data={data} />
        </>
      )}
      {seesMoney && money.answer?.status !== "forbidden" ? (
        <MoneyBlock answer={money.answer} onRetry={money.reload} />
      ) : null}
      {data ? <AtRisk orders={data.at_risk} /> : null}
    </>
  );
}

function PeriodTabs({ period }: { period: Period }) {
  const t = useTranslations("backoffice.dashboard.periods");
  return (
    <nav aria-label={t("label")} className="flex flex-wrap gap-2">
      {PERIODS.map((p) => (
        <Chip
          key={p}
          as={Link}
          href={p === "today" ? "/tableau-de-bord" : `/tableau-de-bord?period=${p}`}
          aria-current={p === period ? "page" : undefined}
        >
          {t.rich(p, { n })}
        </Chip>
      ))}
    </nav>
  );
}

function Na() {
  const t = useTranslations("backoffice.dashboard");
  return <span className="text-base font-medium text-muted">{t("na")}</span>;
}

/** A whole number grouped like the ratios (1 234), left to right. */
function Num({ value }: { value: number }) {
  const format = useFormatter();
  return <Ltr>{format.number(value)}</Ltr>;
}

/** A count, or "not available yet" when the API says null. */
const count = (value: number | null) => (value === null ? <Na /> : <Num value={value} />);

function Section({
  id,
  title,
  aside,
  children,
}: {
  id: string;
  title: string;
  /** Beside the title, at the end. */
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card as="section" aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id} className="text-h4">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </Card>
  );
}

function ToHandle({ data }: { data: Dashboard }) {
  const t = useTranslations("backoffice.dashboard.handle");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  // A link is offered when the role may open that screen (the matrix), as in the sidebar.
  const open = (slug: string) =>
    isBackofficeRole(role) && canOpen(role, slug) ? pathOf(slug) : null;
  const h = data.to_handle;
  // The number on the bell, from the same read (RA7).
  const { count: openAlerts } = useAlertCount();
  const rows: {
    key: string;
    label: string;
    value: ReactNode;
    detail?: ReactNode;
    href: string | null;
  }[] = [
    {
      key: "unassigned",
      label: t("unassigned"),
      value: <Num value={h.unassigned.count} />,
      detail: h.unassigned.oldest_waiting_since
        ? t.rich("unassignedSince", {
            date: () => <DateTime value={h.unassigned.oldest_waiting_since!} />,
          })
        : undefined,
      href: open("dispatch"),
    },
    {
      key: "incidents",
      label: t("incidents"),
      value: count(h.open_incidents),
      href: open("incidents"),
    },
    {
      key: "unconfirmed",
      label: t("unconfirmed"),
      value: count(h.unconfirmed_too_long),
      href: open("a-confirmer"),
    },
    { key: "claims", label: t("claims"), value: count(h.critical_claims), href: null },
  ];
  return (
    <Section
      id="handle-title"
      title={t("title")}
      aside={
        openAlerts ? (
          <Chip as={Link} href="/alertes">
            <span>{t.rich("alerts", { count: openAlerts, n })}</span>
          </Chip>
        ) : null
      }
    >
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {rows.map((r) => (
          <li key={r.key} className="flex flex-col gap-1 rounded-lg border border-line p-3">
            <span className="text-xs text-muted">{r.label}</span>
            <span className="font-display text-xl font-bold">{r.value}</span>
            {r.detail ? <span className="text-2xs text-muted">{r.detail}</span> : null}
            {r.href ? (
              <Link
                href={r.href}
                aria-label={t("openFor", { label: r.label })}
                className="text-sm font-medium text-orange-dark underline"
              >
                {t("open")}
              </Link>
            ) : null}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Counts({ data, period }: { data: Dashboard; period: Period }) {
  const t = useTranslations("backoffice.dashboard.counts");
  const c = data.counts;
  const change = changeOf(c.orders_created.current, c.orders_created.previous);
  const ratio = (r: { part: number; whole: number } | null, detail: boolean) => {
    const percent = r ? percentOf(r.part, r.whole) : null;
    return {
      value: percent === null ? <Na /> : t.rich("percent", { percent, n }),
      detail: detail && r ? t.rich("ratio", { part: r.part, whole: r.whole, n }) : undefined,
    };
  };
  const onTime = ratio(c.on_time_delivery, true);
  const success = ratio(c.delivery_success, true);
  return (
    <section aria-label={t("title")} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <KpiTile
        label={t("created")}
        value={<Num value={c.orders_created.current} />}
        detail={
          change === null
            ? t("compareNone")
            : t.rich(period === "today" ? "compareToday" : "compareSpan", { change, n })
        }
      />
      <KpiTile label={t("onTime")} value={onTime.value} detail={onTime.detail} />
      <KpiTile label={t("success")} value={success.value} detail={success.detail} />
      <KpiTile
        label={t("late")}
        value={<Num value={c.late} />}
        detail={t.rich("lateDetail", { count: c.in_progress, n })}
        tone={c.late > 0 ? "alert" : "default"}
      />
      <KpiTile label={t("failedPickups")} value={<Num value={c.failed_pickups} />} />
      <KpiTile label={t("failedDeliveries")} value={<Num value={c.failed_deliveries} />} />
    </section>
  );
}

function Drivers({ data }: { data: Dashboard }) {
  const t = useTranslations("backoffice.dashboard.drivers");
  const d = data.drivers;
  return (
    <Section id="drivers-title" title={t("title")}>
      <div className="grid grid-cols-3 gap-3">
        <KpiTile label={t("available")} value={count(d.available)} />
        <KpiTile label={t("onRun")} value={count(d.on_run)} />
        <KpiTile label={t("offline")} value={count(d.offline)} />
      </div>
    </Section>
  );
}

/** The figures of the indicators (A30) for the month of the read, and the COD as it stands: they do not follow the period tabs. */
function MoneyBlock({
  answer,
  onRetry,
}: {
  answer: DashboardMoneyAnswer | null;
  onRetry: () => void;
}) {
  const t = useTranslations("backoffice.dashboard.money");
  const retry = useTranslations("backoffice.dashboard")("retry");
  const locale = useLocale() as Locale;
  const money = answer?.status === "ok" ? answer.money : null;
  return (
    <Section
      id="money-title"
      title={t("title")}
      aside={
        money ? (
          <Link
            href={`${pathOf("direction")}?month=${money.month}`}
            className="text-sm font-medium text-orange-dark underline"
          >
            {t("link")}
          </Link>
        ) : null
      }
    >
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : !money ? (
        <ReadError message={t("error")} retry={retry} onRetry={onRetry} />
      ) : (
        <>
          {/* auto-fit with a floor: a tile is never narrower than "123 456,789 TND" in the tile font, beside the sidebar too */}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-3">
            <KpiTile
              label={t("revenue", { month: monthName(money.month, locale) })}
              value={<Money millimes={money.revenue_millimes} />}
              detail={t("revenueDetail")}
            />
            <KpiTile
              label={t("drivers")}
              value={<Money millimes={money.cod_with_drivers_millimes} />}
              detail={t("driversDetail")}
            />
            <KpiTile
              label={t("cod")}
              value={<Money millimes={money.cod_to_pay_out_millimes} />}
              detail={t("codDetail")}
            />
          </div>
          <p className="text-xs text-muted">
            {t.rich("readAt", { time: () => <DateTime value={money.read_at} style="time" /> })}
          </p>
          <p className="text-xs text-muted">{t("note")}</p>
        </>
      )}
    </Section>
  );
}

/** Hours and minutes of a delay; the minutes are two digits once there are hours ("2 h 05"). */
function duration(minutes: number) {
  const parts = splitMinutes(minutes);
  return { ...parts, mm: String(parts.minutes).padStart(2, "0") };
}

function AtRisk({ orders }: { orders: Dashboard["at_risk"] }) {
  const t = useTranslations("backoffice.dashboard.atRisk");
  const offers = useTranslations("offers");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  const may = (slug: string) => isBackofficeRole(role) && canOpen(role, slug);
  const mayOpenOrder = may("commandes");
  const mayDispatch = may("dispatch");
  return (
    <Card as="section" aria-labelledby="risk-title" flush className="flex flex-col">
      <h2 id="risk-title" className="text-h4 px-5 pt-5 pb-3">
        {t("title")}
      </h2>
      {orders.length === 0 ? (
        <p className="p-5 pt-0 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("code")}</Th>
              <Th>{t("offer")}</Th>
              <Th>{t("status")}</Th>
              <Th>{t("delay")}</Th>
              <Th>{t("driver")}</Th>
            </Tr>
          </THead>
          <TBody>
            {orders.map((o) => (
              <Tr key={o.order_id}>
                <Td label={t("code")}>
                  {mayOpenOrder ? (
                    <Link
                      href={`/commandes/${o.order_id}`}
                      className="font-medium text-orange-dark underline"
                    >
                      <Ltr mono>{o.tracking_number}</Ltr>
                    </Link>
                  ) : (
                    <Ltr mono>{o.tracking_number}</Ltr>
                  )}
                </Td>
                <Td label={t("offer")}>{offers(`${o.service}.name`)}</Td>
                <Td label={t("status")}>
                  <OrderStatusBadge status={o.status} />
                </Td>
                <Td label={t("delay")}>
                  <span>
                    {o.minutes_left === null
                      ? t("noPromise")
                      : t.rich(o.minutes_left < 0 ? "late" : "left", {
                          ...duration(o.minutes_left),
                          n,
                        })}
                  </span>
                </Td>
                <Td label={t("driver")}>
                  {o.driver_name ?? (
                    <span className="flex flex-col gap-0.5">
                      {t("noDriver")}
                      {mayDispatch ? (
                        <Link
                          href={pathOf("dispatch")}
                          className="text-sm font-medium text-orange-dark underline"
                        >
                          {t("assign")}
                        </Link>
                      ) : null}
                    </span>
                  )}
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
    </Card>
  );
}
