"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { rightOf, type BackofficeRole } from "@fastgo/domain";
import { Badge, PageHeader, Tabs } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import {
  BOOKS_TABS,
  booksSearch,
  canReadBooks,
  parseBooksFilters,
  type BooksFilters,
  type BooksTab,
} from "@/lib/accounting-books";
import {
  fetchMonths,
  monthTitle,
  periodClosed,
  type AccountingMonths,
} from "@/lib/accounting-months";
import { todayTunis } from "@/lib/dates";
import { periodFault } from "@/lib/period";
import { useRole } from "../merchants/shared";
import { ForbiddenPage } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { TrialBalanceTable } from "./balance";
import { ExportCard } from "./export-card";
import { AccountFilter, JournalFilter, PeriodFilter } from "./filters";
import { Journal } from "./journal";
import { Ledger } from "./ledger";
import { ClosedMonths, MonthCard } from "./months";

/**
 * A24 (GES-05, FIN-09, DR02): the accounting journals, the general ledger and the trial balance, computed by the API, never typed, with the
 * closing of the months. The export of FIN-09 is at the side for the role that has DR26 (payments and refunds are in it).
 */
export function AccountingScreen() {
  const role = useRole();
  return role && canReadBooks(role) ? (
    <Books role={role} exports={rightOf(role, "DR26") !== "–"} />
  ) : (
    <ForbiddenPage />
  );
}

function Books({ role, exports }: { role: BackofficeRole; exports: boolean }) {
  const t = useTranslations("backoffice.accounting");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [today] = useState(() => todayTunis());
  const filters = parseBooksFilters(new URLSearchParams(params.toString()), today);
  const fault = periodFault(filters.from, filters.to);
  const locale = useLocale() as Locale;
  const months = useRead(fetchMonths, "accounting-months");
  const data: AccountingMonths | null =
    months.answer?.status === "ok" ? months.answer.months : null;
  // After a closing or a reopening every read of the page is asked again.
  const [version, setVersion] = useState(0);
  const [done, setDone] = useState<string | null>(null);
  const announce = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (done) announce.current?.focus();
  }, [done, version]);
  const changed = (message: string) => {
    setDone(message);
    setVersion((n) => n + 1);
    months.reload();
  };
  const go = (next: BooksFilters, typing = false) => {
    const search = booksSearch(next, today);
    const href = search ? `${pathname}?${search}` : pathname;
    // A date being typed passes through other valid dates: they are not pages to go back to.
    if (typing) router.replace(href, { scroll: false });
    else router.push(href, { scroll: false });
  };
  // Only the tab on screen reads.
  const panel = (tab: BooksTab) =>
    filters.tab !== tab ? null : (
      <div className="flex min-w-0 flex-col gap-3">
        {tab === "journal" ? (
          <JournalFilter filters={filters} onChange={go} />
        ) : tab === "ledger" ? (
          <AccountFilter filters={filters} onChange={go} />
        ) : null}
        {fault ? null : tab === "journal" ? (
          <Journal filters={filters} version={version} />
        ) : tab === "ledger" ? (
          <Ledger filters={filters} version={version} />
        ) : (
          <TrialBalanceTable filters={filters} today={today} version={version} />
        )}
      </div>
    );
  const next = data?.next;
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={
          next
            ? t(next.ended ? "subtitle.closing" : "subtitle.running", {
                month: monthTitle(next.month, locale),
              })
            : undefined
        }
      />
      {/* Always in the page, so that its text is announced when it arrives. */}
      <p
        ref={announce}
        role="status"
        tabIndex={-1}
        className={
          done ? "rounded-lg bg-success-light px-3.5 py-3 text-sm text-alert-success" : "sr-only"
        }
      >
        {done}
      </p>
      {/* On one column the checklist comes before the closed months; the second row takes what the side adds in height. */}
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_19rem] xl:grid-rows-[auto_1fr]">
        <div className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="max-w-md min-w-0 flex-1">
              <PeriodFilter filters={filters} today={today} fault={fault} onChange={go} />
            </div>
            {!fault && data && periodClosed(filters.to, data.closed_through) ? (
              <Badge tone="neutral" icon="check" className="mb-2.5">
                {t("closedBadge")}
              </Badge>
            ) : null}
          </div>
          <Tabs
            label={t("tabsLabel")}
            value={filters.tab}
            onChange={(tab) => go({ ...filters, tab: tab as BooksTab })}
            items={BOOKS_TABS.map((tab) => ({
              value: tab,
              label: t(`tabs.${tab}`),
              content: panel(tab),
            }))}
            className="min-w-0"
          />
          <p className="text-sm text-muted">{t("note")}</p>
        </div>
        <div className="flex min-w-0 flex-col gap-5 xl:col-start-2 xl:row-span-2 xl:row-start-1">
          <MonthCard
            answer={months.answer}
            role={role}
            reload={months.reload}
            onDone={changed}
            onStale={months.refresh}
          />
          {exports ? <ExportCard /> : null}
        </div>
        {data ? (
          <ClosedMonths months={data} role={role} onDone={changed} onStale={months.refresh} />
        ) : null}
      </div>
    </>
  );
}
