"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Icon } from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import { createFileClient } from "@/lib/claim-files";
import type { LabelFormat } from "@/lib/label-format";
import { fetchOrderLabels, labelsFileName, type LabelsAnswer } from "@/lib/order-labels";
import { LabelPrint } from "../label-print";
import { saveFile } from "../save-file";
import { useSession } from "../session";

type Problem = "none" | Exclude<LabelsAnswer["status"], "ok" | "unauthorized">;

/**
 * ZB7 BO-08 DR10: "Imprimer les étiquettes" of A02, one PDF for the ticked orders. What was said stays until the person changes
 * the selection (`choice`), not when a re-read unticks an order. `onStale`: the list showed something the server no longer holds, so it is
 * read again.
 */
export function LabelsButton({
  ids,
  choice,
  onStale,
}: {
  ids: string[];
  /** Another value at each change the person makes to the selection. */
  choice: string;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.orders.list.labels");
  const locale = useLocale() as Locale;
  const { reload: reloadSession } = useSession();
  // A PDF of up to 50 orders takes longer than a read: the file client.
  const [client] = useState(() => createFileClient());
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ choice: string; problem: Problem } | null>(null);
  // A ref, not the state: two clicks in the same tick must send one request.
  const running = useRef(false);
  // An answer is said about the selection as it stands then: the person may tick on while the file is made.
  const latest = useRef(choice);
  useEffect(() => {
    latest.current = choice;
  }, [choice]);
  // Once the selection changes, what was said is gone for good: ticking the same orders again does not bring it back.
  if (said && said.choice !== choice) setSaid(null);
  const problem = said?.choice === choice ? said.problem : null;

  const run = async (format: LabelFormat) => {
    if (running.current) return;
    if (ids.length === 0) {
      setSaid({ choice, problem: "none" });
      return;
    }
    running.current = true;
    setBusy(true);
    setSaid(null);
    const answer = await fetchOrderLabels(client, ids, locale, format);
    running.current = false;
    setBusy(false);
    if (answer.status === "ok") saveFile(answer.blob, labelsFileName(new Date()));
    else if (answer.status === "unauthorized") reloadSession();
    else {
      setSaid({ choice: latest.current, problem: answer.status });
      if (answer.status === "nothingToPrint" || answer.status === "notFound") onStale();
    }
  };

  return (
    <div className="flex flex-col items-start gap-2">
      <LabelPrint disabled={busy}>
        {(format) => (
          <Button
            size="sm"
            variant="secondary"
            aria-busy={busy}
            aria-disabled={busy}
            onClick={() => void run(format)}
          >
            <Icon name="print" size="sm" />
            {busy ? t("busy") : t("button")}
          </Button>
        )}
      </LabelPrint>
      {problem === "none" ? (
        <Alert tone="warning" role="alert">
          {t("none")}
        </Alert>
      ) : problem ? (
        <Alert tone="error">{t(`errors.${problem}`)}</Alert>
      ) : null}
    </div>
  );
}
