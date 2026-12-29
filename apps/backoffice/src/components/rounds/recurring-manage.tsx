"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button, Card } from "@fastgo/ui";
import {
  fetchRecurringRounds,
  stopRecurringRound,
  type RecurringRound,
} from "@/lib/recurring-rounds";
import { todayTunis } from "@/lib/dates";
import { startInstant, type RoundRefusal } from "@/lib/rounds";
import { ConfirmDialog } from "../confirm-dialog";
import { DateTime } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { RecurringFacts } from "./recurring-facts";

/** GES-09 A07: the recurring rounds. Everyone of DR07 reads the list; the DR08 roles change and stop them. */
export function RecurringList({
  version,
  canAct,
  onEdit,
  onStopped,
  onGone,
}: {
  version: number;
  canAct: boolean;
  onEdit: (item: RecurringRound) => void;
  onStopped: () => void;
  onGone: (refusal: RoundRefusal) => void;
}) {
  const t = useTranslations("backoffice.rounds.recurring.manage");
  const d = useTranslations("backoffice.rounds.recurring.stopDialog");
  const r = useTranslations("backoffice.rounds");
  const separator = useTranslations("backoffice.rounds.recurring")("separator");
  const { client, reload: reloadSession } = useSession();
  const { answer, reload } = useRead(fetchRecurringRounds, `recurring-rounds:${version}`);
  const [stopping, setStopping] = useState<RecurringRound | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stop = async () => {
    if (!stopping) return;
    setBusy(true);
    setError(null);
    const result = await stopRecurringRound(client, stopping.id);
    setBusy(false);
    if (result.status === "unauthorized") return reloadSession();
    if (result.status === "ok") {
      setStopping(null);
      return onStopped();
    }
    if (result.refusal === "unavailable" || result.refusal === "busy")
      return setError(r(`refusals.${result.refusal}`));
    setStopping(null);
    onGone(result.refusal);
  };

  return (
    <section aria-labelledby="recurring-title" className="flex min-w-0 flex-col gap-3">
      <h2 id="recurring-title" className="text-h4">
        {t("title")}
      </h2>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={r("retry")} onRetry={reload} />
      ) : answer.item.length === 0 ? (
        <Card>
          <p className="text-muted">{t("empty")}</p>
        </Card>
      ) : (
        <ul aria-label={t("label")} className="grid gap-3 lg:grid-cols-2">
          {answer.item.map((item) => (
            <li key={item.id}>
              <Card className="flex h-full flex-col gap-2">
                <div className="flex flex-col gap-0.5">
                  <h3 className="text-h4 break-words">
                    <bdi>{item.name}</bdi>
                  </h3>
                  <RecurringFacts
                    time={
                      <DateTime value={startInstant(todayTunis(), item.start_time)} style="time" />
                    }
                    weekdays={item.weekdays}
                    average={item.average_parcels}
                  />
                </div>
                <p className="text-sm break-words">
                  {item.merchants.map((merchant, index) => (
                    <span key={merchant.company_id}>
                      {index > 0 ? separator : null}
                      <bdi>{merchant.name}</bdi>
                    </span>
                  ))}
                </p>
                {canAct ? (
                  <div className="mt-auto flex flex-wrap gap-2 pt-1">
                    <Button
                      variant="secondary"
                      aria-label={t("editAria", { name: item.name })}
                      onClick={() => onEdit(item)}
                    >
                      {t("edit")}
                    </Button>
                    <Button
                      variant="danger"
                      aria-label={t("stopAria", { name: item.name })}
                      onClick={() => {
                        setError(null);
                        setStopping(item);
                      }}
                    >
                      {t("stop")}
                    </Button>
                  </div>
                ) : null}
              </Card>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        destructive
        open={stopping !== null}
        title={d("title", { name: `\u2068${stopping?.name ?? ""}\u2069` })}
        confirm={d("confirm")}
        cancel={d("keep")}
        sending={d("sending")}
        busy={busy}
        error={error}
        onConfirm={() => void stop()}
        onClose={() => setStopping(null)}
      >
        <p>{d("text")}</p>
      </ConfirmDialog>
    </section>
  );
}
