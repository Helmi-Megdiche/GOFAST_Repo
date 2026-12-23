"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, KpiTile, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { formatNumber } from "@/lib/indicators";
import type { InvoiceTotals } from "@/lib/invoices";
import type { InvoiceView } from "@/lib/invoices-filters";
import { Money, ltrNumber } from "../format";

const DETAIL_LINK = "font-semibold text-orange-dark underline";

/** One column on a phone, four in a row once the content is wide enough for the amounts; a row's tiles are of equal height. */
function Grid({ children, busy }: { children: ReactNode; busy?: boolean }) {
  const t = useTranslations("backoffice.invoices.tiles");
  return (
    <div role="group" aria-label={t("label")} aria-busy={busy} className="@container min-w-0">
      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @min-[60rem]:grid-cols-4">
        {children}
      </div>
    </div>
  );
}

/** RA17 (FIN-02, FIN-03, FIN-07): the four figures above the list, over every invoice whatever the filter. `totals` is null while read. */
export function TotalTiles({ totals }: { totals: InvoiceTotals | null }) {
  const t = useTranslations("backoffice.invoices.tiles");
  const locale = useLocale() as Locale;
  if (totals === null)
    return (
      <Grid busy>
        {(["invoiced", "late", "receivables", "elFatoora"] as const).map((tile) => (
          <KpiTile key={tile} label={t(tile)} value="…" detail={t("loading")} />
        ))}
      </Grid>
    );
  const { invoiced, overdue, receivables, el_fatoora: fatoora } = totals;
  const count = (value: number) => <Ltr>{formatNumber(value, locale)}</Ltr>;
  const invoices = (n: number) => t.rich("invoices", { count: n, n: ltrNumber });
  const toView = (view: InvoiceView, chunks: ReactNode) => (
    <Link href={{ pathname: "/factures", query: { vue: view } }} className={DETAIL_LINK}>
      {chunks}
    </Link>
  );
  return (
    <Grid>
      <KpiTile
        label={t("invoiced")}
        value={<Money millimes={invoiced.total_millimes} />}
        detail={invoices(invoiced.invoices)}
      />
      <KpiTile
        label={t("late")}
        value={<Money millimes={overdue.due_millimes} />}
        tone={overdue.invoices > 0 ? "alert" : "default"}
        detail={toView("late", invoices(overdue.invoices))}
      />
      <KpiTile
        label={t("receivables")}
        value={<Money millimes={receivables.due_millimes} />}
        detail={invoices(receivables.invoices)}
      />
      <KpiTile
        label={t("elFatoora")}
        value={count(fatoora.queued)}
        detail={
          <span className="flex flex-wrap gap-x-3">
            {toView("ttn", t("waiting", { count: fatoora.queued }))}
            {fatoora.rejected > 0
              ? toView("ttnRefused", t.rich("refused", { count: fatoora.rejected, n: ltrNumber }))
              : null}
          </span>
        }
      />
    </Grid>
  );
}

/** The totals could not be read: a short line with Retry in their place; the list below still works. */
export function TotalsError({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations("backoffice.invoices");
  return (
    <Alert tone="error">
      <span className="flex flex-wrap items-center justify-between gap-3">
        {t("tiles.error")}
        <Button size="sm" variant="secondary" onClick={onRetry}>
          {t("retry")}
        </Button>
      </span>
    </Alert>
  );
}
