"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { rightOf } from "@fastgo/domain";
import { PageHeader, Tabs } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import {
  booksSearch,
  canReadBooks,
  parseBooksFilters,
  type BooksFilters,
  type BooksTab,
} from "@/lib/accounting-books";
import { todayTunis } from "@/lib/dates";
import { periodFault } from "@/lib/period";
import { useRole } from "../merchants/shared";
import { ForbiddenPage } from "../orders/read-states";
import { ExportCard } from "./export-card";
import { AccountFilter, JournalFilter, PeriodFilter } from "./filters";
import { Journal } from "./journal";
import { Ledger } from "./ledger";

/**
 * A24 (GES-05, FIN-09, DR02): the accounting journals and the general ledger, computed by the API, never typed. The export of FIN-09 is at
 * the side for the role that has DR26 (payments and refunds are in it). Not built (XA10): balance, month closing and its checklist.
 */
export function AccountingScreen() {
  const role = useRole();
  return role && canReadBooks(role) ? (
    <Books exports={rightOf(role, "DR26") !== "–"} />
  ) : (
    <ForbiddenPage />
  );
}

function Books({ exports }: { exports: boolean }) {
  const t = useTranslations("backoffice.accounting");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [today] = useState(() => todayTunis());
  const filters = parseBooksFilters(new URLSearchParams(params.toString()), today);
  const fault = periodFault(filters.from, filters.to);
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
        ) : (
          <AccountFilter filters={filters} onChange={go} />
        )}
        {fault ? null : tab === "journal" ? (
          <Journal filters={filters} />
        ) : (
          <Ledger filters={filters} />
        )}
      </div>
    );
  return (
    <>
      <PageHeader title={t("title")} />
      <div
        className={
          exports ? "grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_19rem]" : "min-w-0"
        }
      >
        <div className="flex min-w-0 flex-col gap-4">
          <PeriodFilter filters={filters} today={today} fault={fault} onChange={go} />
          <Tabs
            label={t("tabsLabel")}
            value={filters.tab}
            onChange={(tab) => go({ ...filters, tab: tab as BooksTab })}
            items={(["journal", "ledger"] as const).map((tab) => ({
              value: tab,
              label: t(`tabs.${tab}`),
              content: panel(tab),
            }))}
            className="min-w-0"
          />
          <p className="text-sm text-muted">{t("note")}</p>
        </div>
        {exports ? <ExportCard /> : null}
      </div>
    </>
  );
}
