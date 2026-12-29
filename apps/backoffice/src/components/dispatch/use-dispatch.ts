"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { hasAccess, isBackofficeRole } from "@fastgo/domain";
import {
  filtersToQueueQuery,
  filtersToSearch,
  parseDispatchFilters,
  select,
  type DispatchFilters,
} from "@/lib/dispatch-filters";
import {
  assign,
  assignBody,
  dropsKey,
  fetchQueue,
  isFinal,
  refusalKeyOf,
  refusalMessageKey,
  zoneOf,
  type AssignmentCreate,
  type DispatchDriver,
  type DriverCash,
  type QueueItem,
  type Via,
} from "@/lib/dispatch";
import { useRead } from "../orders/use-read";
import { isDone, type ParcelOutcome } from "../parcels/shared";
import { useSession } from "../session";
import { useAddressFilters } from "../use-address-filters";
import { useAutoPause } from "./auto-pause";
import type { Selection } from "./map/map-card";
import { useMapData } from "./map/use-map-data";

/** `code`: the order the text is about, when its step is gone. */
export type Notice = { tone: "success" | "error"; text: string; code?: string };
/** `cash`: an approval over the ceiling (R304 D8), with the figures it is given on. */
export type Confirm = { driver: DispatchDriver; via: Via; cash?: DriverCash };
/** The confirm step belongs to the order and the leg it was opened for. */
type Step = Confirm & { orderId: string; leg: QueueItem["leg"]; code: string };
type Attempt = { key: string; body: AssignmentCreate; cash?: DriverCash };

/**
 * The state and behaviour of A06, one for its two layouts: the reads, the attempts and their keys (R202), the confirm step, the notices,
 * the focus after an action and the pause. A change of layout keeps all of it.
 */
export function useDispatch() {
  const t = useTranslations("backoffice.dispatch");
  const outcomes = useTranslations("backoffice.parcels.outcome");
  const { state } = useSession();
  const role =
    state.phase === "ready" && state.me && isBackofficeRole(state.me.role) ? state.me.role : null;
  const canAssign = role !== null && hasAccess(role, ["DR08"]);

  const params = useSearchParams();
  const [filters, move, current] = useAddressFilters(
    parseDispatchFilters(new URLSearchParams(params.toString())),
    filtersToSearch,
  );
  const go = (next: DispatchFilters, replace = false) => move(next, replace ? "replace" : "push");

  const queueKey = filtersToSearch({ ...filters, order: null });
  // The zones seen so far: the contract has no list of zones, so the filter offers the ones the queue showed.
  const [zones, setZones] = useState<Record<string, string>>({});
  // Which came first, the start of a queue read or the answer of a pause (useAutoPause).
  const lastOrder = useRef(0);
  const nextOrder = () => ++lastOrder.current;
  const { answer, reload, refresh } = useRead(
    async (client) => {
      const started = nextOrder();
      const read = await fetchQueue(client, filtersToQueueQuery(filters));
      if (read.status === "ok")
        setZones((known) => {
          const next = { ...known };
          for (const item of read.queue.items) next[zoneOf(item).zone_id] = zoneOf(item).zone_name;
          return Object.keys(next).length === Object.keys(known).length ? known : next;
        });
      // `at` is when the queue was read: the waiting times are counted from here, not from each render.
      return { ...read, at: Date.now(), started };
    },
    queueKey,
    ["order.status", "mission.status", "dispatch.pause"],
  );
  const now = answer?.at ?? 0;
  const { client, reload: reloadSession } = useSession();

  // The drivers panel is read again by changing its key after an action.
  const [round, setRound] = useState(0);
  const [confirm, setConfirm] = useState<Step | null>(null);
  const map = useMapData(round);
  // The driver chosen on the map or in the list, under the order selected at that moment. Any change of the order (a row, the browser's
  // Back) drops him, so the map shows that order.
  const [chosen, setDriver] = useState<{ selection: Selection; order: string | null }>({
    selection: null,
    order: filters.order,
  });
  if (chosen.order !== filters.order) setDriver({ selection: null, order: filters.order });
  const driver = chosen.order === filters.order ? chosen.selection : null;
  const chooseDriver = (id: string | null) =>
    setDriver({ selection: id === null ? null : { id }, order: filters.order });
  const [reason, setReason] = useState("");
  const [running, setRunning] = useState(false);
  // An approval was confirmed with no reason: the field says so and takes the focus.
  const [reasonMissing, setReasonMissing] = useState(false);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  // The error that leaves the confirm step open (busy, lost answer): said inside the step, and in the notice if the step goes.
  const [failure, setFailure] = useState<{ text: string; code: string } | null>(null);
  // The attempts that have no final answer yet, by order, driver and way: the key and the body are kept for the retry (R202).
  const [attempts, setAttempts] = useState<Record<string, Attempt>>({});

  // Focus goes to the status notice after an action, unless the confirm step stays open (busy, lost answer): then it stays inside the card.
  useEffect(() => {
    if (notice && !confirm) noticeRef.current?.focus();
  }, [notice, confirm]);

  const autoPause = useAutoPause(answer, {
    nextOrder,
    refresh,
    announce: (next) => {
      if (!running) {
        setConfirm(null);
        setFailure(null);
      }
      setNotice(next);
    },
  });

  const selected: QueueItem | null =
    answer?.status === "ok"
      ? (answer.queue.items.find((i) => i.order_id === filters.order) ?? null)
      : null;
  // Another order chosen (a row, the browser's Back), or none, closes the step: nothing is sent for an order it was not opened for.
  // While the queue is being read (`answer` null) there is no row to say so, and nothing can be sent.
  if (
    confirm &&
    (confirm.orderId !== filters.order || (answer !== null && selected?.leg !== confirm.leg))
  )
    setConfirm(null);
  // The leg is part of the choice: the delivery of an order is not a retry of its pickup.
  const attemptId = (c: Step) =>
    `${c.orderId}|${c.leg}|${c.driver.driver_id}|${c.via}|${c.cash ? "approval" : ""}`;
  const pending = confirm ? attempts[attemptId(confirm)] : undefined;

  const choose = (driver: DispatchDriver, via: Via, cash?: DriverCash) => {
    if (!selected) return;
    setNotice(null);
    setFailure(null);
    setReason("");
    setReasonMissing(false);
    const { order_id: orderId, leg, tracking_number: code } = selected;
    setConfirm({ driver, via, cash, orderId, leg, code });
  };
  const cancel = () => {
    if (running) return;
    setConfirm(null);
    setFailure(null);
    // The request may have been done: show what the server has now.
    if (pending) {
      setRound((n) => n + 1);
      reload();
    }
  };

  const send = async () => {
    if (!confirm || !selected || running) return;
    // All that follows is about the order the step was opened for, whatever is on screen when the answer comes.
    const { orderId, leg, code } = confirm;
    const id = attemptId(confirm);
    let attempt = attempts[id];
    if (!attempt) {
      if (confirm.cash && !reason.trim()) {
        setReasonMissing(true);
        reasonRef.current?.focus();
        return;
      }
      attempt = {
        key: crypto.randomUUID(),
        body: assignBody({
          orderId,
          driverId: confirm.driver.driver_id,
          via: confirm.via,
          reason,
          approval: confirm.cash ? { reason, cash: confirm.cash } : undefined,
        }),
        cash: confirm.cash,
      };
      const made = attempt;
      setAttempts((all) => ({ ...all, [id]: made }));
    }
    setRunning(true);
    setFailure(null);
    const result = await assign(client, attempt.key, attempt.body);
    setRunning(false);
    if (result.status === "unauthorized") {
      reloadSession();
      return;
    }
    // RV-39: the key goes only on an answer that proves what the server did; a 400, 403, 404 or KEY_REUSED keeps it.
    if (dropsKey(result))
      setAttempts((all) => Object.fromEntries(Object.entries(all).filter(([k]) => k !== id)));
    if (result.status === "created") {
      const approved = result.assignment.cash_approved === true;
      const done =
        confirm.via !== "phone"
          ? approved
            ? "approvedOffered"
            : "offered"
          : leg === "delivery"
            ? approved
              ? "approvedAssignedDelivery"
              : "assignedDelivery"
            : approved
              ? "approvedAssigned"
              : "assigned";
      setNotice({ tone: "success", text: t(`result.${done}`, { name: confirm.driver.name }) });
    } else {
      const text = t(`refusals.${refusalMessageKey(refusalKeyOf(result), leg)}`);
      // Said over another order by now: the text names the one it is about.
      if (isFinal(result))
        setNotice({ tone: "error", text, ...(current().order === orderId ? null : { code }) });
      else {
        setNotice(null);
        setFailure({ text, code });
      }
    }
    if (isFinal(result)) {
      // The order may have moved: read the queue and the drivers again, whatever the answer.
      setConfirm(null);
      if (result.status === "created" && current().order === orderId)
        go(select(current(), null), true);
      setRound((n) => n + 1);
      reload();
    }
  };

  const alertAfter = answer?.status === "ok" ? answer.queue.refusals_alert_after : null;
  const zoneOptions = { ...zones };
  if (filters.zone && !(filters.zone in zoneOptions))
    zoneOptions[filters.zone] = t("filters.zoneOther");
  const retry = () =>
    answer?.status === "rejected" && filters.cursors.length > 0
      ? go({ ...filters, cursors: [] })
      : reload();
  const refreshAll = () => {
    setNotice(null);
    // With the step open the error stays: the read may take the order away, and the notice then says it.
    if (!confirm) setFailure(null);
    reload();
    setRound((n) => n + 1);
  };
  const selectOrder = (orderId: string) => {
    setConfirm(null);
    chooseDriver(null);
    go(select(filters, orderId));
  };
  /** An offer taken back, from the card of the unanswered offers. */
  const offerOutcome = (outcome: ParcelOutcome) => {
    setConfirm(null);
    setFailure(null);
    setNotice({ tone: isDone(outcome) ? "success" : "error", text: outcomes(outcome) });
    setRound((n) => n + 1);
    reload();
  };
  const changeReason = (value: string) => {
    setReason(value);
    setReasonMissing(false);
  };

  return {
    role,
    canAssign,
    filters,
    go,
    answer,
    now,
    alertAfter,
    zoneOptions,
    retry,
    refreshAll,
    selected,
    selectOrder,
    round,
    map,
    driver,
    chooseDriver,
    autoPause,
    confirm,
    pending,
    reason,
    changeReason,
    reasonRef,
    reasonMissing,
    running,
    choose,
    cancel,
    send,
    // The step is drawn for an open confirm on an order of the queue; without it the error has only the notice.
    notice:
      notice ?? (failure && !(confirm && selected) ? { tone: "error" as const, ...failure } : null),
    failure: failure?.text ?? null,
    noticeRef,
    offerOutcome,
  };
}

export type Dispatch = ReturnType<typeof useDispatch>;
