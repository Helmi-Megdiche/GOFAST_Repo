import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  parcelStateIn,
  RETRY_MS,
  senderFor,
  type CashEntryInput,
  type FinishedDelivery,
  type Outcome,
  type ParcelState,
  type PendingAction,
  type PendingProof,
  type SenderDeps,
  type SubmitOptions,
} from "@/lib/delivery-sender";
import {
  itemId,
  tryKey,
  type ParcelProblem,
  type QueueItem,
  type QueuedProof,
  type StoredFinished,
  type StoredProblem,
  type StoredRefusedCash,
} from "@/lib/offline-queue";

export type { ParcelProblem } from "@/lib/offline-queue";
export type { CashEntryInput, FinishedDelivery, ParcelState } from "@/lib/delivery-sender";

/**
 * LIV-06, LIV-07, LIV-08, LIV-10, R402: what the screens know about the deliveries, a view of the driver's sender
 * (`lib/delivery-sender.ts`, which sends and keeps everything). The hook also gives the sender its triggers: at start when online
 * (iPhone: on reopen), on the `online` event, when the app is shown or focused and every `RETRY_MS` while items wait.
 * Everything is kept per try (mission and parcel): the second delivery mission of a parcel (R501) starts clean.
 */
export type DeliveryMemory = {
  parcelState(missionId: string, parcelId: string): ParcelState;
  /** The wrong codes this phone refused offline for the parcel and that no server answer has counted yet. */
  wrongCount(missionId: string, parcelId: string): number;
  isLocked(missionId: string, parcelId: string): boolean;
  /** Sends a proof or a failed delivery, at the press. */
  submit(action: PendingAction, options?: SubmitOptions): Promise<Outcome>;
  /** Waits again for an item that was kept. */
  wait(id: string, options?: SubmitOptions): Promise<Outcome>;
  pendingFor(missionId: string): PendingProof[];
  /** By mission, how far the server's answers took it (`lib/mission-view.ts`). */
  moved: Record<string, "arrived" | "ended">;
  /** The parcels of the mission whose failed delivery waits to be sent. */
  pendingFailureCount(missionId: string): number;
  /** Everything that waits to be sent, oldest first (AL15). */
  items: QueueItem[];
  /** The server has not answered this item for a while (AL15 says so). */
  isStuck(item: QueueItem): boolean;
  /** LIV-08: queues the cash entry of a finished mission; it is sent at once when the network allows (one entry per mission). */
  queueCash(entry: CashEntryInput): void;
  /** True while the cash entry of this mission waits in the queue. */
  cashPending(missionId: string): boolean;
  /** The cash entries the server refused for good (409, 422, 400): shown on AL15 with the reason, until dismissed. */
  refusedCash: StoredRefusedCash[];
  dismissRefusedCash(missionId: string): void;
  problem(missionId: string, parcelId: string): ParcelProblem | null;
  /** What was refused for the parcel: a proof or a failed delivery. */
  problemAction(missionId: string, parcelId: string): "proof" | "failure";
  /** The kind of the refused proof, when known. */
  problemProof(missionId: string, parcelId: string): StoredProblem["proof"];
  clearProblem(missionId: string, parcelId: string): void;
  /** Every refusal of an action sent later, until dismissed (AL15). */
  problems: StoredProblem[];
  /** The delivery ended. False when its cash is entered already: there is nothing more to ask. */
  finish(missionId: string, finished: FinishedDelivery): boolean;
  /** AL12 has nothing to ask for this mission: nothing is queued. */
  noCash(missionId: string): void;
  finished(missionId: string): StoredFinished | null;
  /** LIV-08: the finished missions whose cash the driver has not entered yet (AL12). */
  cashDue: { missionId: string; trackingCode: string }[];
  /** #490: something waits to be sent and the phone could not store it (`UnsavedWarning`). */
  unsaved: boolean;
  /** True while items are being sent. */
  sending: boolean;
  /** Sends every pending item again (the retry button). */
  retry(): Promise<void>;
};

export function useDeliveryMemory(deps: SenderDeps & { driverId: string }): DeliveryMemory {
  const { driverId, noteServerTime, refresh } = deps;
  const sender = senderFor(driverId);
  const { state, watched, sending, unsaved, runs } = useSyncExternalStore(
    sender.subscribe,
    sender.getSnapshot,
  );
  // Read through a ref: new functions from the caller must not stop the sender.
  const latest = useRef<SenderDeps>({ noteServerTime, refresh });
  useEffect(() => {
    latest.current = { noteServerTime, refresh };
  }, [noteServerTime, refresh]);

  useEffect(() => {
    sender.start({
      noteServerTime: (iso) => latest.current.noteServerTime(iso),
      refresh: () => latest.current.refresh(),
    });
    const online = () => void sender.retry();
    // A retry nobody asked for: only when the app is shown and the phone does not say it is offline.
    const again = () => {
      if (document.visibilityState === "visible" && navigator.onLine !== false) online();
    };
    window.addEventListener("online", online);
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    // At start (the iPhone reopens the app: no background sync), when the phone says it is online.
    if (navigator.onLine) queueMicrotask(online);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
      sender.stop();
    };
  }, [sender]);

  const waiting = state.items.length > 0;
  // Ticks when the timer fired but could not run (hidden or offline), so that it is armed again.
  const [ticks, setTicks] = useState(0);
  useEffect(() => {
    if (!waiting || sending) return;
    const timer = window.setTimeout(() => {
      setTicks((n) => n + 1);
      if (document.visibilityState === "visible" && navigator.onLine !== false) void sender.retry();
    }, RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, sending, runs, ticks, sender]);

  return useMemo<DeliveryMemory>(() => {
    const items = state.items.filter((i) => !watched.has(itemId(i)));
    return {
      parcelState: (missionId, parcelId) => parcelStateIn(state, missionId, parcelId, watched),
      wrongCount: (missionId, parcelId) => state.wrong[tryKey(missionId, parcelId)] ?? 0,
      isLocked: (missionId, parcelId) => state.locked[tryKey(missionId, parcelId)] === true,
      submit: (action, options) => sender.submit(action, options),
      wait: (id, options) => sender.wait(id, options),
      moved: state.moved,
      pendingFor: (missionId) =>
        items.filter((i): i is QueuedProof => i.kind === "proof" && i.missionId === missionId),
      pendingFailureCount: (missionId) =>
        items.reduce(
          (n, i) =>
            i.kind === "failure" && i.missionId === missionId ? n + i.failure.parcels.length : n,
          0,
        ),
      items,
      isStuck: (item) => sender.isStuck(item),
      queueCash: (entry) => sender.queueCash(entry),
      cashPending: (missionId) => items.some((i) => i.kind === "cash" && i.missionId === missionId),
      refusedCash: Object.values(state.refused),
      dismissRefusedCash: (missionId) => sender.dismissRefusedCash(missionId),
      problem: (missionId, parcelId) =>
        state.problems[tryKey(missionId, parcelId)]?.problem ?? null,
      problemAction: (missionId, parcelId) =>
        state.problems[tryKey(missionId, parcelId)]?.action === "failure" ? "failure" : "proof",
      problemProof: (missionId, parcelId) => state.problems[tryKey(missionId, parcelId)]?.proof,
      problems: Object.values(state.problems),
      clearProblem: (missionId, parcelId) => sender.clearProblem(missionId, parcelId),
      finish: (missionId, finished) => sender.finish(missionId, finished),
      noCash: (missionId) => sender.noCash(missionId),
      finished: (missionId) => state.finished[missionId] ?? null,
      cashDue: Object.entries(state.finished)
        .filter(([, done]) => done.cashMillimes !== null && !done.cashEntered)
        .map(([missionId, done]) => ({ missionId, trackingCode: done.trackingCode })),
      unsaved,
      sending,
      retry: () => sender.retry(),
    };
  }, [sender, state, watched, sending, unsaved]);
}
