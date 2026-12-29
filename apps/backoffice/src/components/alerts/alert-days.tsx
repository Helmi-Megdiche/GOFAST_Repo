"use client";

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import type { BackofficeRole } from "@fastgo/domain";
import { Button, Card } from "@fastgo/ui";
import { rowsShown, type GroupedDay } from "@/lib/alert-groups";
import type { StaffAlert } from "@/lib/alerts";
import { DateOnly } from "../format";
import { AlertGroup, useGroupName } from "./alert-group";
import type { MarkAllTarget } from "./mark-all";

const added = (set: ReadonlySet<string>, key: string) => new Set(set).add(key);
const toggled = (set: ReadonlySet<string>, key: string) =>
  set.has(key) ? new Set([...set].filter((k) => k !== key)) : added(set, key);

const sameRows = (
  a: ReadonlyMap<string, ReadonlySet<string>>,
  b: ReadonlyMap<string, ReadonlySet<string>>,
) =>
  a.size === b.size &&
  [...b].every(([key, ids]) => {
    const old = a.get(key);
    return old?.size === ids.size && [...ids].every((id) => old.has(id));
  });

/** The days, and in each its groups: one card for each, a single alert as a plain row. */
export function AlertDays({
  days,
  role,
  row,
  notice,
  onMarkAll,
}: {
  days: readonly GroupedDay[];
  role: BackofficeRole | null;
  row: (alert: StaffAlert) => ReactNode;
  /** What is said above the card of a group. */
  notice: (key: string) => ReactNode;
  onMarkAll: (target: Omit<MarkAllTarget, "after">) => void;
}) {
  const t = useTranslations("backoffice.alerts");
  const groupName = useGroupName();
  // Which groups are open and which show all their rows: by day and kind, so a new read keeps them.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  // The rows that have been in sight, in an open group or as a single row. Adjusted during the render, as React asks for
  // state that follows the props.
  const [seen, setSeen] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const inSight = new Map(
    days
      .flatMap((d) => d.groups)
      .filter((g) => g.items.length === 1 || opened.has(g.key))
      .map((g) => [
        g.key,
        new Set(rowsShown(g.items, whole.has(g.key), seen.get(g.key)).map((a) => a.id)),
      ]),
  );
  if (!sameRows(seen, inSight)) setSeen(inSight);
  const firstKey = days[0]?.groups[0]?.key;
  // "Show the others" goes away when used: the focus moves to the first row that came into sight.
  const shownId = useRef<string | null>(null);
  useEffect(() => {
    if (!shownId.current) return;
    document.querySelector<HTMLElement>(`[data-alert="${shownId.current}"] button`)?.focus();
    shownId.current = null;
  }, [whole]);

  return days.map((day) => (
    <section key={day.day} aria-labelledby={`day-${day.day}`} className="flex flex-col gap-2">
      <h2 id={`day-${day.day}`} className="text-sm font-semibold text-muted">
        {day.label === "date" ? <DateOnly value={day.day} /> : t(day.label)}
      </h2>
      {day.groups.map((group) => {
        const name = groupName(group, day);
        const shown = rowsShown(group.items, whole.has(group.key), seen.get(group.key));
        return (
          <Fragment key={group.key}>
            {notice(group.key)}
            {group.items.length === 1 ? (
              // A row somebody has been on stays in sight if a second alert makes it a group.
              <Card
                flush
                data-card={group.key}
                onFocus={() => setOpened((set) => added(set, group.key))}
              >
                <ul>{row(group.items[0]!)}</ul>
              </Card>
            ) : (
              <AlertGroup
                group={group}
                name={name}
                role={role}
                open={opened.has(group.key)}
                first={group.key === firstKey}
                onToggle={() => setOpened((set) => toggled(set, group.key))}
                onMarkAll={() =>
                  onMarkAll({
                    key: group.key,
                    name,
                    ids: group.open.map((a) => a.id),
                    partial: group.partial,
                  })
                }
              >
                <ul className="divide-y divide-line">{shown.map(row)}</ul>
                {shown.length < group.items.length ? (
                  <div className="border-t border-line px-4 py-2 lg:px-5">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-11"
                      data-control="more"
                      onClick={() => {
                        shownId.current = group.items.find((a) => !shown.includes(a))!.id;
                        setWhole((set) => added(set, group.key));
                      }}
                    >
                      {t("group.showOthers", { count: group.items.length - shown.length })}
                    </Button>
                  </div>
                ) : null}
              </AlertGroup>
            )}
          </Fragment>
        );
      })}
    </section>
  ));
}
