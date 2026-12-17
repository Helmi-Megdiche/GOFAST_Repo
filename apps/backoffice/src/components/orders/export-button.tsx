"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Ltr } from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import type { OrdersQuery } from "@/lib/order-filters";
import { csvFileName, ordersToCsv, type CsvLabels } from "@/lib/orders-csv";
import { EXPORT_MAX_ROWS, collectOrders } from "@/lib/orders-export";
import { useSession } from "../session";

type Outcome = "none" | "failed" | "truncated";

/**
 * BO-03: the "Exporter" button of A02. It walks every page of the orders matching the filters (not only the page shown), builds the CSV
 * in the current language and downloads it. A failure shows the error next to the button and downloads nothing; a 401 asks the session
 * to read again, as the list does.
 */
export function ExportButton({ query, disabled }: { query: OrdersQuery; disabled: boolean }) {
  const t = useTranslations("backoffice.orders.list.export");
  const status = useTranslations("orders.status");
  const offers = useTranslations("offers");
  const payments = useTranslations("order.review.payments");
  const closed = useTranslations("account");
  const locale = useLocale() as Locale;
  const { client, reload: reloadSession } = useSession();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>("none");
  // A ref, not the state: two clicks in the same tick must not start two exports.
  const running = useRef(false);

  const run = async () => {
    if (running.current || disabled) return;
    running.current = true;
    setBusy(true);
    setOutcome("none");
    try {
      const answer = await collectOrders(client, query);
      if (answer.status === "unauthorized") {
        reloadSession();
        return;
      }
      if (answer.status !== "ok") {
        setOutcome("failed");
        return;
      }
      const labels: CsvLabels = {
        locale,
        headers: {
          tracking: t("columns.tracking"),
          created: t("columns.created"),
          status: t("columns.status"),
          sender: t("columns.sender"),
          from: t("columns.from"),
          to: t("columns.to"),
          service: t("columns.service"),
          payment: t("columns.payment"),
          totalMillimes: t("columns.totalMillimes"),
          total: t("columns.total"),
          codMillimes: t("columns.codMillimes"),
          cod: t("columns.cod"),
        },
        status: (s) => status(s),
        service: (s) => offers(`${s}.name`),
        payment: (p) => payments(`${p}.title`),
        closedName: closed("closedName"),
      };
      download(ordersToCsv(answer.items, labels), csvFileName(new Date()));
      setOutcome(answer.truncated ? "truncated" : "none");
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        size="sm"
        variant="secondary"
        aria-busy={busy}
        aria-disabled={busy || disabled}
        onClick={() => void run()}
      >
        {busy ? t("busy") : t("button")}
      </Button>
      {outcome === "failed" ? (
        <Alert tone="error">{t("error")}</Alert>
      ) : outcome === "truncated" ? (
        <Alert tone="warning">
          {t.rich("truncated", { max: String(EXPORT_MAX_ROWS), n: (c) => <Ltr>{c}</Ltr> })}
        </Alert>
      ) : null}
    </div>
  );
}

/** Blob + object URL + a temporary link with `download`. */
function download(text: string, fileName: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked a moment later: Firefox and older Safari can cancel a download whose URL is revoked at once.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
