"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Icon } from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import { createFileClient } from "@/lib/claim-files";
import type { LabelFormat } from "@/lib/label-format";
import { fetchOrderLabels, labelsFileName, type LabelsAnswer } from "@/lib/order-labels";
import { saveFile } from "../save-file";
import { useSession } from "../session";
import { LabelsStep } from "./order-labels-step";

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
  const [asking, setAsking] = useState(false);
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
    // The list can change under the open step (live).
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
      <Button
        size="sm"
        variant="secondary"
        aria-haspopup="dialog"
        aria-label={busy ? undefined : t("button")}
        aria-busy={busy}
        aria-disabled={busy}
        onClick={() => {
          if (running.current) return;
          // Nothing ticked: said at once, no step to go through.
          if (ids.length === 0) setSaid({ choice, problem: "none" });
          else setAsking(true);
        }}
      >
        <Icon name="print" size="sm" />
        {busy ? t("busy") : t("short")}
      </Button>
      <LabelsStep open={asking} onClose={() => setAsking(false)}>
        {(format) => (
          <Button
            size="sm"
            onClick={() => {
              setAsking(false);
              void run(format);
            }}
          >
            {t("print")}
          </Button>
        )}
      </LabelsStep>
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
