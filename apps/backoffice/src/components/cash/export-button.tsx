"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button } from "@fastgo/ui";
import { cashCsvFileName, cashToCsv, type CashCsvLabels } from "@/lib/cash-csv";
import { collectCashSessions } from "@/lib/cash-export";
import type { CashQuery } from "@/lib/cash-filters";
import { EXPORT_MAX_ROWS } from "@/lib/orders-export";
import { ltrNumber } from "../format";
import { saveFile } from "../save-file";
import { useSession } from "../session";
import { useMounted } from "../use-mounted";

type Outcome = "none" | "failed" | "truncated";

/**
 * ZB5 FIN-06 DR27 DR29: the "Exporter" button of A22, for the accountant and management. It walks every page of the sessions of the current
 * filters and downloads the CSV in the current language. A failure shows an error and downloads nothing; a 401 asks the session to read
 * again.
 */
export function CashExportButton({
  query,
  now,
  disabled,
}: {
  query: CashQuery;
  /** The clock of the screen, so the file says what the screen says. */
  now: number;
  disabled: boolean;
}) {
  const t = useTranslations("backoffice.cash");
  const columns = useTranslations("backoffice.cash.export.columns");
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
      const answer = await collectCashSessions(client, query);
      // The filters changed meanwhile (the button is keyed on them): this file would be the one of the old filters.
      if (!mounted.current) return;
      if (answer.status === "unauthorized") return reloadSession();
      if (answer.status !== "ok") return setOutcome("failed");
      const labels: CashCsvLabels = {
        locale,
        headers: {
          driver: t("columns.driver"),
          opened: columns("opened"),
          status: t("columns.status"),
          freightMillimes: columns("freightMillimes"),
          freight: t("panel.freight"),
          codMillimes: columns("codMillimes"),
          cod: t("panel.cod"),
          expectedMillimes: columns("expectedMillimes"),
          expected: t("columns.expected"),
          declaredMillimes: columns("declaredMillimes"),
          declared: t("panel.declared"),
          countedMillimes: columns("countedMillimes"),
          counted: t("columns.counted"),
          gapMillimes: columns("gapMillimes"),
          gap: t("columns.gap"),
          countedAt: columns("countedAt"),
          countedBy: columns("countedBy"),
          countReason: t("panel.countReason"),
          driverAnswer: t("panel.answerTitle"),
          driverReason: t("panel.driverReason"),
          decision: t("resolve.legend"),
          decidedBy: columns("decidedBy"),
          decidedAt: columns("decidedAt"),
          decisionReason: columns("decisionReason"),
          receiptDriver: t("panel.receiptDriver"),
          receiptCashier: t("panel.receiptCashier"),
        },
        status: (key) => t(`status.${key}`),
        settledWithoutDriver: t("panel.settledWithoutDriver"),
        agreed: t("panel.agreed"),
        disagreed: t("panel.disagreed"),
        escalated: t("export.escalated"),
        justified: t("resolve.justified"),
        unjustified: t("resolve.unjustified"),
      };
      const csv = cashToCsv(answer.items, labels, now);
      saveFile(new Blob([csv], { type: "text/csv;charset=utf-8" }), cashCsvFileName(new Date()));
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
