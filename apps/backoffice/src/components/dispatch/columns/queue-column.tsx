"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Badge, Button, Card, Ltr, cn } from "@fastgo/ui";
import { atRefusalAlert, AUTO_STATE_TONE, type QueueItem } from "@/lib/dispatch";
import { waitedMinutes, waitShare, waitTone, type WaitTone } from "@/lib/dispatch-columns";
import { goNext, goPrevious } from "@/lib/dispatch-filters";
import { todayTunis } from "@/lib/dates";
import { DateTime, ltrNumber, Money } from "../../format";
import { Loading, ReadError } from "../../orders/read-states";
import { RoundLine, SlotWindow, tunisDay } from "../queue-facts";
import type { Dispatch } from "../use-dispatch";

const ROWS = "[data-row]";

/** The queue of the three columns: one row an order, moved through with the arrows, opened with Enter or a click. */
export function QueueColumn({
  d,
  onOpen,
}: {
  d: Dispatch;
  onOpen: (orderId: string, byKeyboard: boolean) => void;
}) {
  const t = useTranslations("backoffice.dispatch");
  const items = d.answer?.status === "ok" ? d.answer.queue.items : null;
  // One tab stop for the rows: the one last focused, else the chosen one, else the first.
  const [focused, setFocused] = useState<string | null>(null);
  const has = (id: string | null) => id !== null && items?.some((i) => i.order_id === id);
  const stop = has(focused)
    ? focused
    : has(d.filters.order)
      ? d.filters.order
      : (items?.[0]?.order_id ?? null);
  const list = useRef<HTMLUListElement>(null);
  /** The row that has the focus, to give it back when a new read takes that row away. */
  const held = useRef<{ id: string; index: number } | null>(null);

  useEffect(() => {
    const left = (e: Event) => {
      if (!list.current?.contains(e.target as Node)) held.current = null;
    };
    document.addEventListener("focusin", left);
    document.addEventListener("pointerdown", left);
    return () => {
      document.removeEventListener("focusin", left);
      document.removeEventListener("pointerdown", left);
    };
  }, []);
  useLayoutEffect(() => {
    if (!held.current || !items || document.activeElement !== document.body) return;
    const rows = list.current?.querySelectorAll<HTMLElement>(ROWS);
    if (!rows?.length) return;
    const same = items.findIndex((i) => i.order_id === held.current?.id);
    rows[same >= 0 ? same : Math.min(held.current.index, rows.length - 1)]?.focus();
  }, [items]);

  const move = (e: React.KeyboardEvent<HTMLUListElement>) => {
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(ROWS)];
    const at = rows.indexOf(e.target as HTMLElement);
    if (at < 0) return;
    const to = {
      ArrowDown: at + 1,
      ArrowUp: at - 1,
      Home: 0,
      End: rows.length - 1,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    rows[Math.max(0, Math.min(to, rows.length - 1))]?.focus();
  };

  const queue = d.answer?.status === "ok" ? d.answer.queue : null;
  return (
    <section aria-labelledby="dispatch-queue" className="flex min-w-0 flex-col lg:min-h-0">
      <Card flush className="flex flex-col lg:min-h-0 lg:flex-1">
        <div className="border-b border-line px-4 py-3">
          <h2 id="dispatch-queue" className="text-h4">
            {t("queue.title")}
          </h2>
        </div>
        {d.answer === null ? (
          <div className="p-4">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : !queue ? (
          <div className="p-4">
            <ReadError message={t("error")} retry={t("retry")} onRetry={d.retry} />
          </div>
        ) : queue.items.length === 0 ? (
          <p className="p-4 text-muted">{t("queue.empty")}</p>
        ) : (
          <ul
            ref={list}
            aria-label={t("queue.caption")}
            // Without a button in the rows (DR07 without DR08) the keyboard scrolls the list itself.
            tabIndex={d.canAssign ? undefined : 0}
            onKeyDown={move}
            className="lg:min-h-0 lg:flex-1 lg:overflow-y-auto"
          >
            {queue.items.map((item, index) => (
              <Row
                key={item.order_id}
                item={item}
                now={d.now}
                alertAfter={d.alertAfter}
                selected={item.order_id === d.filters.order}
                tabIndex={item.order_id === stop ? 0 : -1}
                onOpen={d.canAssign ? onOpen : null}
                onFocus={() => {
                  held.current = { id: item.order_id, index };
                  setFocused(item.order_id);
                }}
              />
            ))}
          </ul>
        )}
        {queue ? (
          <div className="mt-auto flex flex-col gap-2 border-t border-line px-4 py-2">
            {d.canAssign ? (
              <p className="hidden text-2xs text-muted lg:block">{t("queue.keys")}</p>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted">
                {t.rich("queue.summary", {
                  n: ltrNumber,
                  count: queue.items.length,
                  page: d.filters.cursors.length + 1,
                })}
              </p>
              <nav aria-label={t("queue.pagination")} className="ms-auto flex gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={d.filters.cursors.length === 0}
                  onClick={() => d.go(goPrevious(d.filters))}
                >
                  {t("queue.previous")}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={queue.next_cursor === null}
                  onClick={() => queue.next_cursor && d.go(goNext(d.filters, queue.next_cursor))}
                >
                  {t("queue.next")}
                </Button>
              </nav>
            </div>
          </div>
        ) : null}
      </Card>
    </section>
  );
}

const TIME_TONE: Record<WaitTone, string> = {
  late: "font-semibold text-danger",
  near: "font-semibold text-warning",
  calm: "text-muted",
};
const BAR_TONE: Record<WaitTone, string> = {
  late: "bg-danger",
  near: "bg-warning",
  calm: "bg-bar-past",
};
// Badge sets `whitespace-nowrap`, which wins over a plain class: the wrap has to be forced.
const WRAP = "rounded-md! whitespace-normal!";

/** The window in a few words: the hours alone for today, else with the day (short). */
function Slot({ slot, now }: { slot: NonNullable<QueueItem["delivery_slot"]>; now: number }) {
  const t = useTranslations("backoffice.dispatch.queue");
  const day = tunisDay(slot.start_at);
  if (tunisDay(slot.end_at) !== day) return <SlotWindow slot={slot} />;
  const from = () => <DateTime value={slot.start_at} style="time" />;
  const to = () => <DateTime value={slot.end_at} style="time" />;
  return day === todayTunis(new Date(now))
    ? t.rich("slot", { from, to })
    : t.rich("slotDay", {
        day: () => <DateTime value={slot.start_at} style="mediumDate" />,
        from,
        to,
      });
}

function Row({
  item,
  now,
  alertAfter,
  selected,
  tabIndex,
  onOpen,
  onFocus,
}: {
  item: QueueItem;
  now: number;
  alertAfter: number | null;
  selected: boolean;
  tabIndex: number;
  /** Null for a role that reads the queue only: the row is then no control. */
  onOpen: ((orderId: string, byKeyboard: boolean) => void) | null;
  onFocus: () => void;
}) {
  const t = useTranslations("backoffice.dispatch.queue");
  const states = useTranslations("backoffice.dispatch.auto.state");
  const offers = useTranslations("offers");
  const minutes = waitedMinutes(item.waiting_since, now);
  const tone = waitTone(minutes);
  const delivery = item.leg === "delivery";
  const slot = delivery ? item.delivery_slot : item.pickup_slot;
  const alerted = atRefusalAlert(item.refusals, alertAfter);
  const badges =
    delivery ||
    item.bulky ||
    item.fragile ||
    item.refusals > 0 ||
    alerted ||
    item.auto_dispatch !== null;

  const content = (
    <>
      <span className="flex items-baseline justify-between gap-2">
        <Ltr mono className="text-xs whitespace-nowrap">
          {item.tracking_number}
        </Ltr>
        <span className={cn("text-xs whitespace-nowrap", TIME_TONE[tone])}>
          {minutes >= 60
            ? t.rich("waitingHours", {
                n: ltrNumber,
                hours: Math.floor(minutes / 60),
                minutes: minutes % 60,
              })
            : t.rich("waitingMinutes", { n: ltrNumber, minutes })}
        </span>
      </span>
      <span className="flex flex-wrap items-baseline gap-x-3 text-xs">
        <span className="text-sm font-semibold">{offers(`${item.service}.name`)}</span>
        <span>{t("parcels", { count: item.parcel_count })}</span>
        {item.cod_total_millimes > 0 ? (
          <span>
            {t.rich("cash", {
              amount: () => <Money millimes={item.cod_total_millimes} />,
            })}
          </span>
        ) : null}
      </span>
      <span className="flex flex-wrap gap-x-3 text-xs text-muted">
        <span>{t("route", { from: item.departure.zone_name, to: item.arrival.zone_name })}</span>
        <span>{slot ? <Slot slot={slot} now={now} /> : t("noSlot")}</span>
      </span>
      {badges ? (
        <span className="flex flex-wrap gap-1 py-0.5 [&>*]:py-0!">
          {alerted ? (
            <Badge tone="danger" className={WRAP}>
              {t("alert")}
            </Badge>
          ) : null}
          {item.refusals > 0 ? (
            <Badge tone="neutral">{t("refusals", { count: item.refusals })}</Badge>
          ) : null}
          {item.bulky ? <Badge tone="warning">{t("bulky")}</Badge> : null}
          {item.fragile ? <Badge tone="neutral">{t("fragile")}</Badge> : null}
          {/* R304: with a holder the delivery never left, so it is not one to make again. */}
          {delivery ? (
            <Badge tone="info" className={WRAP}>
              {item.held_by
                ? // isolated (FSI, PDI): the dot of "Sami T." stays with the name in Arabic
                  t("heldBy", { name: `\u2068${item.held_by.name}\u2069` })
                : t("deliveryAgain")}
            </Badge>
          ) : null}
          {item.auto_dispatch ? (
            <Badge tone={AUTO_STATE_TONE[item.auto_dispatch]} className={WRAP}>
              {states(item.auto_dispatch)}
            </Badge>
          ) : null}
        </span>
      ) : null}
      {/* The time above says it: the bar is only its picture. */}
      <span aria-hidden="true" className="mt-1 flex h-[3px] rounded-full bg-fill">
        <span
          className={cn("rounded-full", BAR_TONE[tone])}
          style={{ width: `${waitShare(minutes) * 100}%` }}
        />
      </span>
    </>
  );
  const box = "flex min-h-18 w-full flex-col gap-0.5 px-4 py-2 text-start";

  return (
    <li
      data-order={item.order_id}
      className={cn(
        "relative border-b border-row-line last:border-b-0",
        selected &&
          "bg-orange-light before:absolute before:inset-y-0 before:start-0 before:w-[3px] before:bg-orange",
      )}
    >
      {onOpen ? (
        <button
          type="button"
          data-row
          tabIndex={tabIndex}
          aria-pressed={selected}
          onFocus={onFocus}
          // A click made by Enter or Space has no click count.
          onClick={(e) => onOpen(item.order_id, e.detail === 0)}
          className={cn(box, "cursor-pointer focus-visible:-outline-offset-2")}
        >
          {content}
        </button>
      ) : (
        <div className={box}>{content}</div>
      )}
      {/* A link cannot sit inside the button of the row. */}
      {item.round ? (
        <div className="px-4 pb-2">
          <RoundLine round={item.round} />
        </div>
      ) : null}
    </li>
  );
}
