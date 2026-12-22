"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Card, KpiTile, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { formatNumber } from "@/lib/indicators";
import { canOpen, pathOf } from "@/lib/nav";
import { totalsOf, type WeeklyControl } from "@/lib/weekly-control";
import { ltrNumber, Money } from "../format";
import { useRole } from "../merchants/shared";
import { StatusCard } from "./status-card";
import { CanceledPayments, CashGaps, CreditNotes } from "./week-tables";

/** One week: where it stands, the three totals, then the three lists. */
export function WeeklyControlView({
  control,
  justMarked,
  stale,
  onMarked,
  onStale,
}: {
  control: WeeklyControl;
  justMarked: boolean;
  stale: boolean;
  onMarked: () => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.weeklyControl");
  const locale = useLocale() as Locale;
  const role = useRole();
  const { cash_gaps, canceled_payments, credit_notes } = control;
  const totals = totalsOf(control);
  const count = (value: number) => <Ltr>{formatNumber(value, locale)}</Ltr>;
  const total = (millimes: number) =>
    t.rich("tiles.total", { amount: () => <Money millimes={millimes} />, n: ltrNumber });
  return (
    <div className="@container flex min-w-0 flex-col gap-4">
      <StatusCard
        control={control}
        justMarked={justMarked}
        stale={stale}
        onMarked={onMarked}
        onStale={onStale}
      />
      <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-3">
        <KpiTile
          label={t("tiles.gaps")}
          value={count(cash_gaps.length)}
          tone={cash_gaps.length > 0 ? "alert" : "default"}
          detail={t.rich("tiles.gapsDetail", {
            short: () => <Money millimes={totals.short} />,
            over: () => <Money millimes={totals.over} />,
          })}
        />
        <KpiTile
          label={t("tiles.canceled")}
          value={count(canceled_payments.length)}
          detail={total(totals.canceled)}
        />
        <KpiTile
          label={t("tiles.creditNotes")}
          value={count(credit_notes.length)}
          detail={total(totals.creditNotes)}
        />
      </div>
      <ListCard
        id="gaps"
        title={t("gaps.title")}
        link={
          role && canOpen(role, "caisses") ? (
            <Link
              href={pathOf("caisses")}
              className="text-sm font-medium text-orange-dark underline"
            >
              {t("gaps.link")}
            </Link>
          ) : null
        }
        empty={cash_gaps.length === 0 ? t("gaps.empty") : null}
      >
        <CashGaps gaps={cash_gaps} />
      </ListCard>
      <ListCard
        id="canceled"
        title={t("canceled.title")}
        empty={canceled_payments.length === 0 ? t("canceled.empty") : null}
      >
        <CanceledPayments payments={canceled_payments} />
      </ListCard>
      <ListCard
        id="credit-notes"
        title={t("creditNotes.title")}
        empty={credit_notes.length === 0 ? t("creditNotes.empty") : null}
      >
        <CreditNotes notes={credit_notes} />
      </ListCard>
    </div>
  );
}

function ListCard({
  id,
  title,
  link,
  empty,
  children,
}: {
  id: string;
  title: string;
  link?: ReactNode;
  /** The sentence of an empty list, instead of its table. */
  empty: string | null;
  children: ReactNode;
}) {
  return (
    <Card as="section" flush aria-labelledby={`${id}-title`} className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-baseline justify-between gap-3 px-5 pt-5 pb-3">
        <h2 id={`${id}-title`} className="text-h4">
          {title}
        </h2>
        {link}
      </div>
      {empty ? <p className="px-5 pb-5 text-muted">{empty}</p> : children}
    </Card>
  );
}
