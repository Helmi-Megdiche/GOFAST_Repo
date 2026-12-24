"use client";

import { useTranslations } from "next-intl";
import { Card } from "@fastgo/ui";
import { dueCards, fetchDue, type DueRecurringRound } from "@/lib/recurring-rounds";
import type { RoundListAnswer } from "@/lib/rounds";
import { canReadZones } from "@/lib/zones";
import { useRole } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { DueList } from "./due-list";
import { RoundList } from "./round-list";
import { ZoneLoadPanel } from "./zone-load";

/** The list side of A07: what is due (GES-09), the rounds, then the load of the zones. Each read fails on its own. */
export function DayColumn({
  day,
  version,
  live,
  list,
  onRetry,
  selected,
  onSelect,
  canAct,
  opening,
  onPrepare,
  onAdd,
}: {
  day: string;
  version: number;
  live: readonly string[];
  list: RoundListAnswer | null;
  onRetry: () => void;
  selected: string | null;
  onSelect: (id: string) => void;
  canAct: boolean;
  opening: string | null;
  onPrepare: (due: DueRecurringRound) => void;
  onAdd: (due: DueRecurringRound) => void;
}) {
  const t = useTranslations("backoffice.rounds");
  const d = useTranslations("backoffice.rounds.recurring.due");
  const role = useRole();
  const due = useRead((c) => fetchDue(c, day), `due:${day}:${version}`, live);
  const cards = due.answer?.status === "ok" ? dueCards(due.answer.items) : [];
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {due.answer && due.answer.status !== "ok" ? (
        <ReadError message={d("error")} retry={t("retry")} onRetry={due.reload} />
      ) : null}
      {cards.length > 0 ? (
        <DueList
          items={cards}
          canAct={canAct}
          opening={opening}
          onPrepare={onPrepare}
          onAdd={onAdd}
        />
      ) : null}
      {list === null ? (
        <Loading>{t("loading")}</Loading>
      ) : list.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={onRetry} />
      ) : list.list.items.length > 0 ? (
        <RoundList items={list.list.items} selected={selected} onSelect={onSelect} />
      ) : cards.length === 0 ? (
        <Card>
          <p className="text-muted">{t("list.empty")}</p>
        </Card>
      ) : null}
      {role && canReadZones(role) ? (
        <ZoneLoadPanel day={day} version={version} live={live} />
      ) : null}
    </div>
  );
}
