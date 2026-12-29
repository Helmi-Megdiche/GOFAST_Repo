"use client";

import { useId, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import type { BackofficeRole } from "@fastgo/domain";
import { Button, Card, Icon, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { alertList, type AlertGroup as Group, type GroupedDay } from "@/lib/alert-groups";
import { alertFamily } from "@/lib/alerts";
import { dateOnlyToInstant } from "@/lib/dates";
import { DateTime } from "../format";
import { FAMILY } from "./alert-row";

/** What a group is called where its day is not beside it: its reason and its day. */
export function useGroupName(): (group: Group, day: GroupedDay) => string {
  const t = useTranslations("backoffice.alerts");
  const locale = useLocale() as Locale;
  return (group, day) =>
    t("group.named", {
      reason: t(`group.reason.${group.kind}`, { count: group.items.length }),
      day:
        day.label === "date"
          ? formatDate(dateOnlyToInstant(day.day), locale, "date")
          : t(day.label),
    });
}

/**
 * Several alerts of one reason on one day: the count, the reason and the oldest time, the actions on all of them, and the rows behind a
 * disclosure. The whole head opens it; the actions sit above that area.
 */
export function AlertGroup({
  group,
  name,
  role,
  open,
  first,
  onToggle,
  onMarkAll,
  children,
}: {
  group: Group;
  /** The reason and the day, for the names of the actions. */
  name: string;
  role: BackofficeRole | null;
  open: boolean;
  /** The first group of the page: its list is the main action. */
  first: boolean;
  onToggle: () => void;
  onMarkAll: () => void;
  children: ReactNode;
}) {
  const t = useTranslations("backoffice.alerts.group");
  const rows = useId();
  const count = group.items.length;
  const family = FAMILY[alertFamily(group.kind)];
  const list = role && group.open.length > 0 ? alertList(group.kind, role) : null;
  const time = () => <DateTime value={group.oldest} style="time" />;
  return (
    <Card flush data-card={group.key} data-group={group.key}>
      <div className="relative flex flex-col gap-3 py-3 ps-4 pe-12 lg:flex-row lg:items-center lg:gap-4 lg:ps-5">
        <h3 className="flex min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? rows : undefined}
            onClick={onToggle}
            className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 text-start outline-none after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2"
          >
            <span
              className={`flex h-8 min-w-10 shrink-0 items-center justify-center rounded-full px-1 text-sm font-bold ${
                group.open.length > 0 ? family.tint : "bg-fill text-muted"
              }`}
            >
              <Ltr>{group.partial ? t("countMore", { count }) : count}</Ltr>
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="text-sm font-semibold">{t(`reason.${group.kind}`, { count })}</span>
              <span className="text-xs font-normal text-muted">
                {group.partial
                  ? t.rich("oldestPartial", { count, time })
                  : t.rich("oldest", { time })}
              </span>
              {group.open.length > 0 && group.open.length < count ? (
                <span className="text-xs font-normal text-muted">
                  {t("openOf", { open: group.open.length, count })}
                </span>
              ) : null}
            </span>
          </button>
        </h3>
        {group.open.length > 0 ? (
          <div className="relative flex flex-wrap items-center gap-2">
            {list ? (
              <Button
                as={Link}
                href={list as never}
                variant={first ? "primary" : "ghost"}
                size="sm"
                className="h-11"
                aria-label={t("openListFor", { text: name })}
                data-control="list"
              >
                {t("openList")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="h-auto! min-h-11 py-1 whitespace-normal!"
              aria-label={t("markAllFor", { text: name })}
              data-control="mark"
              onClick={onMarkAll}
            >
              {/* Shorter on a phone, so the two buttons hold on one line; the name stays whole. */}
              <span className="sm:hidden">{t("markAllShort")}</span>
              <span className="hidden sm:inline">{t("markAll")}</span>
            </Button>
          </div>
        ) : null}
        <Icon
          name={open ? "cd" : "cr"}
          className="pointer-events-none absolute end-4 top-6 text-muted lg:top-1/2 lg:-translate-y-1/2"
        />
      </div>
      {open ? (
        <div id={rows} className="border-t border-line">
          {children}
        </div>
      ) : null}
    </Card>
  );
}
