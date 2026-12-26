"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";
import { invoiceRow } from "@/lib/invoice-rows";
import { invoicesCsvFileName, invoicesToCsv, type InvoiceCsvLabels } from "@/lib/invoices-csv";
import { collectInvoices } from "@/lib/invoices-export";
import type { InvoiceQuery } from "@/lib/invoices-filters";
import { EXPORT_MAX_ROWS } from "@/lib/orders-export";
import { ltrNumber } from "../format";
import { saveFile } from "../save-file";
import { useSession } from "../session";
import { useMounted } from "../use-mounted";

type Outcome = "none" | "failed" | "truncated";

/**
 * FIN-07 DR25 (RA17): the "Exporter" button of A19, for the accountant. It walks every page of the invoices of the current filter and
 * downloads the CSV in the current language. A failure shows an error and downloads nothing; a 401 asks the session to read again.
 */
export function InvoiceExportButton({
  query,
  disabled,
}: {
  query: InvoiceQuery;
  disabled: boolean;
}) {
  const t = useTranslations("backoffice.invoices");
  const settlements = useTranslations("backoffice.invoices.status");
  const fatoora = useTranslations("backoffice.invoices.fatoora");
  const locale = useLocale() as Locale;
  const { client, reload: reloadSession } = useSession();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>("none");
  // A ref, not the state: two clicks in the same tick must not start two exports.
  const running = useRef(false);
  const mounted = useMounted();

  const run = async () => {
    if (running.current || disabled) return;
    running.current = true;
    setBusy(true);
    setOutcome("none");
    try {
      const answer = await collectInvoices(client, query);
      // The filters changed meanwhile (the button is keyed on them): this file would be the one of the old filters.
      if (!mounted.current) return;
      if (answer.status === "unauthorized") return reloadSession();
      if (answer.status !== "ok") return setOutcome("failed");
      const labels: InvoiceCsvLabels = {
        locale,
        headers: {
          number: t("columns.number"),
          customer: t("columns.customer"),
          issued: t("columns.date"),
          due: t("columns.dueOn"),
          daysLate: t("export.columns.daysLate"),
          totalMillimes: t("export.columns.totalMillimes"),
          total: t("columns.total"),
          dueMillimes: t("export.columns.dueMillimes"),
          dueAmount: t("columns.due"),
          settlement: t("columns.payment"),
          elFatoora: t("columns.elFatoora"),
        },
        settlement: (s) => settlements(s),
        elFatoora: (s) => fatoora(s),
      };
      const today = todayTunis();
      const csv = invoicesToCsv(
        answer.items.map((invoice) => invoiceRow(invoice, today)),
        labels,
      );
      saveFile(
        new Blob([csv], { type: "text/csv;charset=utf-8" }),
        invoicesCsvFileName(new Date()),
      );
      setOutcome(answer.truncated ? "truncated" : "none");
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant="secondary"
        aria-busy={busy}
        aria-disabled={busy || disabled}
        onClick={() => void run()}
      >
        {busy ? t("export.busy") : t("export.button")}
      </Button>
      {outcome === "failed" ? (
        <Alert tone="error">{t("export.error")}</Alert>
      ) : outcome === "truncated" ? (
        <Alert tone="warning">
          {t.rich("export.truncated", { max: String(EXPORT_MAX_ROWS), n: ltrNumber })}
        </Alert>
      ) : null}
    </div>
  );
}
