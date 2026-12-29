"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { Button, Ltr } from "@fastgo/ui";
import { select } from "@/lib/dispatch-filters";
import { Loading } from "../../orders/read-states";
import { AutoChoicesSection } from "../auto-choices";
import { ConfirmPanel } from "../confirm-panel";
import { OnDutyList } from "../map/on-duty-list";
import { OffersCard } from "../offers-card";
import type { Dispatch } from "../use-dispatch";
import { NoticeSlot } from "./notice-slot";
import { Suggestions } from "./suggestions";

/**
 * The third column: the drivers for the chosen order (or those on duty), with the confirm step, the notice, the offers waiting for an
 * answer and the automatic choices.
 */
export function SuggestionsColumn({
  d,
  opened,
  wide,
  onChooseDriver,
}: {
  d: Dispatch;
  /** Three columns: the notice stands here. Below, it stands under the head (`ColumnsView`). */
  wide: boolean;
  /** Changes when the column must take the focus (an order opened from the queue). */
  opened: number;
  onChooseDriver: (driverId: string | null) => void;
}) {
  const t = useTranslations("backoffice.dispatch");
  const panel = useRef<HTMLElement>(null);
  const step = useRef<HTMLDivElement>(null);
  const {
    filters,
    selected,
    confirm,
    answer,
    canAssign,
    role,
    go,
    round,
    running,
    choose,
    noticeRef,
    notice,
    failure,
    pending,
    reason,
    reasonRef,
    reasonMissing,
    changeReason,
    send,
    cancel,
    offerOutcome,
    map,
    driver,
  } = d;

  useEffect(() => {
    if (opened) panel.current?.focus();
  }, [opened]);
  // Another order starts at the top of the column.
  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [filters.order]);

  // The step focuses its Cancel button, at its end: a tall one (an approval) is then brought back to its start.
  useEffect(() => {
    step.current?.querySelector("h3")?.scrollIntoView({ block: "nearest" });
    // A new step only: typing a reason does not move the column.
  }, [confirm]);

  const content = () => {
    if (!canAssign || !filters.order)
      return canAssign ? (
        <p className="text-muted">{t("drivers.prompt")}</p>
      ) : role ? (
        <p className="text-muted">{t("drivers.agentNote")}</p>
      ) : null;
    if (!selected) {
      if (answer === null) return <Loading>{t("drivers.loading")}</Loading>;
      // The title and the confirm text carry the code of the order: with no row to read it from, nothing is offered.
      return answer.status === "ok" ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-muted">{t("drivers.orderNotInPage")}</p>
          <Button size="sm" variant="secondary" onClick={() => go(select(filters, null), true)}>
            {t("drivers.clearSelection")}
          </Button>
        </div>
      ) : null;
    }
    return (
      <>
        <Suggestions
          key={`${filters.order}#${round}`}
          orderId={selected.order_id}
          role={role}
          holderId={selected.held_by?.driver_id ?? null}
          busy={running || confirm !== null}
          onChoose={choose}
        />
        <AutoChoicesSection key={`choices:${filters.order}#${round}`} orderId={selected.order_id} />
      </>
    );
  };

  return (
    <section
      ref={panel}
      tabIndex={-1}
      aria-labelledby="dispatch-suggestions"
      className="flex min-w-0 flex-col gap-3 focus-visible:-outline-offset-2 lg:min-h-0 lg:overflow-y-auto"
    >
      <div>
        <h2 id="dispatch-suggestions" className="text-h4">
          {t("suggestions.title")}
        </h2>
        {canAssign && selected ? (
          <p className="text-sm text-muted">
            {t.rich("suggestions.for", {
              code: () => <Ltr mono>{selected.tracking_number}</Ltr>,
            })}
          </p>
        ) : null}
      </div>
      {wide ? <NoticeSlot noticeRef={noticeRef} notice={notice} /> : null}
      {confirm && selected ? (
        <div ref={step} className="shrink-0">
          <ConfirmPanel
            confirm={confirm}
            leg={selected.leg}
            code={selected.tracking_number}
            cash={pending?.cash ?? confirm.cash}
            reason={
              pending ? (pending.body.cash_approval?.reason ?? pending.body.reason ?? "") : reason
            }
            reasonRef={reasonRef}
            reasonMissing={reasonMissing}
            locked={pending !== undefined}
            running={running}
            retry={pending !== undefined}
            error={failure}
            onReason={changeReason}
            onConfirm={() => void send()}
            onCancel={() => {
              cancel();
              // The step is gone with the focus: back to the column, not to the top of the page.
              panel.current?.focus();
            }}
          />
        </div>
      ) : null}
      {content()}
      <OffersCard round={round} canRemove={canAssign} onOutcome={offerOutcome} />
      {!canAssign || !filters.order ? (
        <OnDutyList map={map} selected={driver?.id ?? null} onSelect={onChooseDriver} />
      ) : null}
    </section>
  );
}
