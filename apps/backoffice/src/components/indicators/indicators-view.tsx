"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Card, KpiTile, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  change,
  formatChange,
  formatNumber,
  isRunning,
  reportPeriodOf,
  type Indicators,
} from "@/lib/indicators";
import { canOpen, pathOf } from "@/lib/nav";
import { DateTime, Money } from "../format";
import { useRole } from "../merchants/shared";
import { monthName, monthTitle } from "./month-name";

/** The figures of one answer: the four tiles, then the parts of each one. */
export function IndicatorsView({ indicators, today }: { indicators: Indicators; today: string }) {
  const { month, receivables, revenue, volumes, cod, previous } = indicators;
  const t = useTranslations("backoffice.indicators");
  const locale = useLocale() as Locale;
  const running = isRunning(month, indicators.generated_at);
  const count = (value: number) => <Ltr>{formatNumber(value, locale)}</Ltr>;

  /** The line under a figure of the month: the change since the month before, or that month's figure. */
  const compared = (now: number, before: number, value: ReactNode) => {
    // A running month is only part of a month: a percentage against a whole one would mislead.
    const percent = running ? null : change(now, before);
    if (percent !== null)
      return t.rich("change", {
        percent: () => <Ltr>{formatChange(percent, locale)}</Ltr>,
        month: monthName(previous.month, locale),
      });
    return t.rich(running ? "previousRunning" : "previous", {
      month: monthTitle(previous.month, locale),
      value: () => value,
    });
  };

  const overdue = receivables.overdue_invoices > 0;
  return (
    <div className="@container flex min-w-0 flex-col gap-4">
      {/* By the width of the content, not of the window: beside the sidebar, four amounts need about 70rem. */}
      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @min-[68rem]:grid-cols-4">
        <KpiTile
          label={t("tiles.revenue")}
          value={<Money millimes={revenue.total_millimes} />}
          detail={compared(
            revenue.total_millimes,
            previous.revenue_millimes,
            <Money millimes={previous.revenue_millimes} />,
          )}
        />
        <KpiTile
          label={t("tiles.created")}
          value={count(volumes.orders_created)}
          detail={compared(
            volumes.orders_created,
            previous.orders_created,
            count(previous.orders_created),
          )}
        />
        <KpiTile
          label={t("tiles.receivables")}
          value={<Money millimes={receivables.total_millimes} />}
          tone={overdue ? "alert" : "default"}
          detail={
            overdue
              ? t.rich("overdueDetail", {
                  amount: () => <Money millimes={receivables.overdue_millimes} />,
                  count: receivables.overdue_invoices,
                })
              : t("noneOverdue")
          }
        />
        <KpiTile label={t("tiles.cod")} value={<Money millimes={cod.to_pay_out_millimes} />} />
      </div>
      <Parts indicators={indicators} today={today} />
    </div>
  );
}

function Parts({ indicators, today }: { indicators: Indicators; today: string }) {
  const { month, receivables, revenue, volumes, cod } = indicators;
  const t = useTranslations("backoffice.indicators");
  const locale = useLocale() as Locale;
  const count = (value: number) => <Ltr>{formatNumber(value, locale)}</Ltr>;
  const invoices = (n: number) => t("invoices", { count: n });
  const stateNow = t.rich("stateNow", {
    time: () => <DateTime value={indicators.generated_at} />,
  });
  const period = reportPeriodOf(month, today);
  return (
    <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-2">
      <PartsCard
        id="volumes"
        title={t("volumes.title")}
        link={{
          slug: "rapports",
          query: `?${new URLSearchParams(period)}`,
          label: t("volumes.link"),
        }}
      >
        <Line label={t("volumes.created")} value={count(volumes.orders_created)} />
        <Line label={t("volumes.delivered")} value={count(volumes.orders_delivered)} />
      </PartsCard>
      <PartsCard
        id="revenue"
        title={t("revenue.title")}
        note={t("revenue.note")}
        link={{ slug: "factures", label: t("revenue.link") }}
      >
        <Line
          label={t("revenue.orderInvoices")}
          value={<Money millimes={revenue.order_invoices_millimes} />}
        />
        <Line
          label={t("revenue.monthly")}
          value={<Money millimes={revenue.monthly_billing_millimes} />}
        />
        <Line
          label={t("revenue.creditNotes")}
          value={<Money millimes={0 - revenue.credit_notes_millimes} />}
        />
        <Line
          label={t("revenue.total")}
          value={<Money millimes={revenue.total_millimes} />}
          total
        />
      </PartsCard>
      <PartsCard
        id="receivables"
        title={t("receivables.title")}
        note={stateNow}
        foot={t("receivables.note")}
        link={{ slug: "factures", label: t("receivables.link") }}
      >
        <Line
          label={t("receivables.total")}
          value={<Money millimes={receivables.total_millimes} />}
          detail={invoices(receivables.invoices)}
          total
        />
        <Line
          label={t("receivables.overdue")}
          value={<Money millimes={receivables.overdue_millimes} />}
          detail={invoices(receivables.overdue_invoices)}
          alert={receivables.overdue_invoices > 0}
        />
      </PartsCard>
      <PartsCard
        id="cod"
        title={t("cod.title")}
        note={stateNow}
        link={{ slug: "reversements", label: t("cod.link") }}
        apart={
          <Line
            label={t("cod.drivers")}
            value={<Money millimes={cod.with_drivers_millimes} />}
            detail={t("cod.driversNote")}
          />
        }
      >
        <Line label={t("cod.prepare")} value={<Money millimes={cod.to_prepare_millimes} />} />
        <Line label={t("cod.transfer")} value={<Money millimes={cod.to_transfer_millimes} />} />
        <Line label={t("cod.total")} value={<Money millimes={cod.to_pay_out_millimes} />} total />
      </PartsCard>
    </div>
  );
}

function PartsCard({
  id,
  title,
  note,
  foot,
  apart,
  link,
  children,
}: {
  id: string;
  title: string;
  /** Under the title: what the figures count, or when they were read. */
  note?: ReactNode;
  /** Under the lines. */
  foot?: ReactNode;
  /** Lines outside the total, boxed off from it. */
  apart?: ReactNode;
  /** Shown only when the role may open that screen (the matrix), as in the sidebar. */
  link: { slug: string; query?: string; label: string };
  children: ReactNode;
}) {
  const role = useRole();
  return (
    <Card as="section" aria-labelledby={`${id}-title`} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={`${id}-title`} className="text-h4">
          {title}
        </h2>
        {note ? <p className="text-sm text-muted">{note}</p> : null}
      </div>
      <dl className="flex flex-col divide-y divide-line">{children}</dl>
      {foot ? <p className="text-2xs text-muted">{foot}</p> : null}
      {apart ? <dl className="rounded-lg bg-page px-3 py-1">{apart}</dl> : null}
      {role && canOpen(role, link.slug) ? (
        <Link
          href={`${pathOf(link.slug)}${link.query ?? ""}`}
          className="mt-auto self-start text-sm font-medium text-orange-dark underline"
        >
          {link.label}
        </Link>
      ) : null}
    </Card>
  );
}

/** One part: its name at the start, its figure at the end. A long name wraps beside the figure. */
function Line({
  label,
  value,
  detail,
  total,
  alert,
}: {
  label: string;
  value: ReactNode;
  detail?: string;
  total?: boolean;
  alert?: boolean;
}) {
  return (
    <div
      className={`flex flex-wrap items-baseline justify-between gap-x-4 py-2.5 ${total ? "font-bold last:border-t-2 last:border-ink" : ""}`}
    >
      <dt className="min-w-0 flex-1 basis-36 text-sm">{label}</dt>
      <dd className="ms-auto flex flex-col items-end tabular-nums">
        <span data-amount className={alert ? "text-danger" : undefined}>
          {value}
        </span>
        {detail ? <span className="text-2xs font-normal text-muted">{detail}</span> : null}
      </dd>
    </div>
  );
}
