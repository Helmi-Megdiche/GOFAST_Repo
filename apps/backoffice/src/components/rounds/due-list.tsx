"use client";

import { useTranslations } from "next-intl";
import { Badge, Button, Card, Ltr } from "@fastgo/ui";
import { dueAction, type DueRecurringRound } from "@/lib/recurring-rounds";
import { DateTime } from "../format";
import { RecurringFacts } from "./recurring-facts";

/** GES-09: the recurring rounds of the day that still need something, as cards above the rounds. */
export function DueList({
  items,
  canAct,
  opening,
  onPrepare,
  onAdd,
}: {
  items: readonly DueRecurringRound[];
  canAct: boolean;
  /** The recurring round whose round is being read before it opens. */
  opening: string | null;
  onPrepare: (due: DueRecurringRound) => void;
  onAdd: (due: DueRecurringRound) => void;
}) {
  const t = useTranslations("backoffice.rounds.recurring.due");
  return (
    <ul aria-label={t("label")} className="flex flex-col gap-3">
      {items.map((due) => {
        const action = canAct ? dueAction(due) : null;
        const title = `due-${due.recurring_round_id}`;
        return (
          <li key={due.recurring_round_id}>
            <Card className="flex flex-col gap-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <h2 id={title} className="text-h4 break-words">
                    {t.rich("title", { name: () => <bdi>{due.name}</bdi> })}
                  </h2>
                  <RecurringFacts
                    time={<DateTime value={due.start_at} style="time" />}
                    weekdays={due.weekdays}
                    average={due.average_parcels}
                  />
                </div>
                {due.round_id === null ? <Badge tone="neutral">{t("planned")}</Badge> : null}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium">
                  {t.rich("waiting", {
                    count: due.waiting_count,
                    n: (chunks) => <Ltr>{chunks}</Ltr>,
                  })}
                </p>
                {action ? (
                  <Button
                    variant="secondary"
                    aria-describedby={title}
                    disabled={opening !== null}
                    onClick={() => (action === "prepare" ? onPrepare(due) : onAdd(due))}
                  >
                    {opening === due.recurring_round_id ? t("reading") : t(action)}
                  </Button>
                ) : null}
              </div>
            </Card>
          </li>
        );
      })}
    </ul>
  );
}
