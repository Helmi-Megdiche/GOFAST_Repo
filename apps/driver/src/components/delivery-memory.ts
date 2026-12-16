import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  cashPort,
  missionPort,
  type CashRefusal,
  type ProofOutcome,
  type ProofRefusal,
  type ProofRejectReason,
  type MissionCashReason,
} from "@/lib/data";
import {
  loadQueue,
  saveQueue,
  type QueueItem,
  type QueuedCash,
  type QueuedProof,
  type StoredFinished,
} from "@/lib/offline-queue";

/**
 * LIV-06, LIV-07, LIV-08, LIV-10, R402: what the phone knows about the deliveries. The contract's `MissionParcel` carries no state, so the
 * parcels settled by an answer are tracked here (verified: handed over, `deliveryFailed`: failed; memory only, the server's `illegalMove`
 * answers after a reload). What must survive a reload is stored per driver (`lib/offline-queue.ts`): the FIFO queue of the actions the
 * server has not answered (proofs and cash entries), the wrong codes counted offline, the parcels that go to an agent and the finished
 * deliveries that wait for their cash entry. A queued proof keeps the recipient code on the device until it is sent (LIV-10 ruling, R402);
 * it is never logged and it leaves with the item. Loaded when the provider starts and sent at start when online (iPhone: on reopen),
 * on the `online` event and by the retry button; an item is dropped on a final answer and kept on `offline` or `unavailable`.
 */
export type ParcelState = "inTransit" | "handedOver" | "pendingCheck" | "failed";

export type PendingProof = Omit<QueuedProof, "kind" | "queuedAt">;

/** Why a proof sent later did not settle the parcel. */
export type ParcelProblem =
  { kind: "rejected"; reason: ProofRejectReason } | { kind: "refusal"; reason: ProofRefusal };

/** A delivery or pickup that ended: when, and the cash to enter (AL12) if the mission collects some. */
export type FinishedDelivery = {
  trackingCode: string;
  at: string;
  cashMillimes?: number | null;
  /** Default `delivery`. */
  kind?: "pickup" | "delivery";
};

type Memory = {
  settled: Record<string, "handedOver" | "failed">;
  /** The FIFO queue (stored). */
  items: QueueItem[];
  /** The wrong codes refused offline that no server answer has counted yet (stored). */
  wrong: Record<string, number>;
  /** Parcels that go to an agent (R401): the code screen and the photo screen both show the agent message (stored). */
  locked: Record<string, true>;
  finished: Record<string, StoredFinished>;
  problems: Record<string, ParcelProblem>;
};

const without = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

const fromStored = (driverId: string): Memory => {
  const stored = loadQueue(driverId);
  return { ...stored, settled: {}, problems: {} };
};

/** The cash entry the driver typed on AL12 (`collectedMillimes` null: received as expected). */
export type CashEntryInput = {
  missionId: string;
  trackingCode: string;
  collectedMillimes: number | null;
  expectedMillimes: number;
  reason?: MissionCashReason;
  reasonNote?: string;
};

export type DeliveryMemory = {
  parcelState(parcelId: string): ParcelState;
  /** The wrong codes this phone refused offline for the parcel and that no server answer has counted yet. */
  wrongCount(parcelId: string): number;
  /** One more wrong code refused offline; returns the new count. */
  addWrong(parcelId: string): number;
  /** The server processed an event that carried `count` of the offline wrongs: they are counted there, take them off (not zero: wrongs added meanwhile stay). */
  reported(parcelId: string, count: number): void;
  /** R401: the parcel goes to an agent. Kept for the session, whichever screen found out. */
  lock(parcelId: string): void;
  isLocked(parcelId: string): boolean;
  settle(parcelId: string, state: "handedOver" | "failed"): void;
  /** The proof was accepted offline: the parcel counts as handed over for the screens, the server answers later. */
  queue(proof: PendingProof): void;
  pendingFor(missionId: string): PendingProof[];
  /** Everything that waits to be sent, oldest first (AL15). */
  items: QueueItem[];
  /** LIV-08: queues the cash entry of a finished mission; it is sent at once when the network allows (one entry per mission). */
  queueCash(entry: CashEntryInput): void;
  /** True while the cash entry of this mission waits in the queue. */
  cashPending(missionId: string): boolean;
  problem(parcelId: string): ParcelProblem | null;
  clearProblem(parcelId: string): void;
  finish(missionId: string, finished: FinishedDelivery): void;
  finished(missionId: string): StoredFinished | null;
  /** True while the pending proofs are being sent. */
  sending: boolean;
  /** Sends every pending proof again (the `online` event and the retry button). */
  retry(): Promise<void>;
};

/** The server counted the offline wrongs of this answer: 200, or 422 `codeInvalid` / `agentRequired`. Anything else keeps them. */
export function proofProcessed(outcome: ProofOutcome): boolean {
  return outcome.ok || outcome.reason === "codeInvalid" || outcome.reason === "agentRequired";
}

export function useDeliveryMemory(deps: {
  driverId: string;
  noteServerTime(iso: string): void;
  refresh(): Promise<void>;
}): DeliveryMemory {
  const { driverId, noteServerTime, refresh } = deps;
  const [memory, setMemory] = useState<Memory>(() => fromStored(driverId));
  const ref = useRef<Memory>(memory);
  const [sending, setSending] = useState(false);
  const busy = useRef(false);

  const update = useCallback(
    (change: (m: Memory) => Memory) => {
      ref.current = change(ref.current);
      setMemory(ref.current);
      // A write that fails keeps the memory: the screens go on, the queue is then lost on a reload (storage full or blocked).
      const { items, wrong, locked, finished } = ref.current;
      saveQueue(driverId, { items, wrong, locked, finished });
    },
    [driverId],
  );

  /** Sends one proof. Returns false when the queue must stop (no network, a server that does not answer). */
  const sendProof = useCallback(
    async (item: QueuedProof): Promise<boolean> => {
      let outcome: ProofOutcome;
      try {
        outcome = await missionPort().submitProof(item.missionId, item.parcelId, {
          ...item.request,
          clientSentAt: new Date().toISOString(),
        });
      } catch {
        return false;
      }
      noteServerTime(outcome.serverNow);
      // No network or a server that does not answer: keep it, and do not try the others.
      if (!outcome.ok && (outcome.reason === "offline" || outcome.reason === "unavailable"))
        return false;
      const sent =
        item.request.proof.kind === "code" ? item.request.proof.offlineFailedAttempts : 0;
      const gate =
        (!outcome.ok && outcome.reason === "agentRequired") ||
        (outcome.ok && outcome.status === "rejected" && outcome.reason === "codeInvalid");
      update((m) => {
        const items = m.items.filter((i) => i !== item);
        const problems = without(m.problems, item.parcelId);
        // The server processed the event (200, 422 codeInvalid or agentRequired): it counted these wrongs.
        const counted = proofProcessed(outcome)
          ? {
              wrong: {
                ...m.wrong,
                [item.parcelId]: Math.max(0, (m.wrong[item.parcelId] ?? 0) - sent),
              },
            }
          : {};
        m = {
          ...m,
          ...counted,
          locked: gate ? { ...m.locked, [item.parcelId]: true } : m.locked,
        };
        if (outcome.ok && outcome.status === "verified") {
          return {
            ...m,
            items,
            problems,
            settled: { ...m.settled, [item.parcelId]: "handedOver" },
            finished:
              outcome.missionStatus === "finished"
                ? {
                    ...m.finished,
                    [item.missionId]: {
                      trackingCode: item.trackingCode,
                      at: item.request.occurredAt,
                      // Sent from the queue, the driver is no longer on the screen: the server recorded the cash as expected (0052).
                      cashMillimes: null,
                      kind: "delivery" as const,
                      cashEntered: true,
                    },
                  }
                : m.finished,
          };
        }
        // Refused for good: the parcel is still to be handed over, and the screen says why.
        const problem: ParcelProblem = outcome.ok
          ? { kind: "rejected", reason: outcome.reason ?? "stateChanged" }
          : { kind: "refusal", reason: outcome.reason };
        return { ...m, items, problems: { ...problems, [item.parcelId]: problem } };
      });
      return true;
    },
    [noteServerTime, update],
  );

  /** Sends one cash entry with the key it was queued with. Final answers drop it (a replay or a refusal gets the same answer again). */
  const sendCash = useCallback(
    async (item: QueuedCash): Promise<boolean> => {
      let result;
      try {
        result = await cashPort().enterMissionCash(
          item.missionId,
          {
            collectedMillimes: item.collectedMillimes,
            ...(item.reason === undefined ? {} : { reason: item.reason }),
            ...(item.reasonNote === undefined ? {} : { reasonNote: item.reasonNote }),
          },
          item.idempotencyKey,
        );
      } catch {
        return false;
      }
      const lost: CashRefusal[] = ["offline", "unavailable"];
      if (!result.ok && lost.includes(result.reason)) return false;
      update((m) => ({ ...m, items: m.items.filter((i) => i !== item) }));
      return true;
    },
    [update],
  );

  const retry = useCallback(async () => {
    if (busy.current || ref.current.items.length === 0) return;
    busy.current = true;
    setSending(true);
    try {
      // FIFO: the first item that cannot be sent stops the run, so a cash entry never goes before the proof that finishes its mission.
      for (const item of [...ref.current.items]) {
        const go = item.kind === "proof" ? await sendProof(item) : await sendCash(item);
        if (!go) break;
      }
    } finally {
      busy.current = false;
      setSending(false);
    }
    await refresh();
  }, [sendProof, sendCash, refresh]);

  useEffect(() => {
    const again = () => void retry();
    window.addEventListener("online", again);
    // At start (the iPhone reopens the app: no background sync), when the phone says it is online.
    if (navigator.onLine) queueMicrotask(again);
    return () => window.removeEventListener("online", again);
  }, [retry]);

  return useMemo<DeliveryMemory>(
    () => ({
      parcelState(parcelId) {
        if (memory.items.some((p) => p.kind === "proof" && p.parcelId === parcelId))
          return "pendingCheck";
        return memory.settled[parcelId] ?? "inTransit";
      },
      wrongCount: (parcelId) => memory.wrong[parcelId] ?? 0,
      addWrong(parcelId) {
        const next = (ref.current.wrong[parcelId] ?? 0) + 1;
        update((m) => ({ ...m, wrong: { ...m.wrong, [parcelId]: next } }));
        return next;
      },
      reported(parcelId, count) {
        update((m) => ({
          ...m,
          wrong: { ...m.wrong, [parcelId]: Math.max(0, (m.wrong[parcelId] ?? 0) - count) },
        }));
      },
      lock(parcelId) {
        update((m) => ({ ...m, locked: { ...m.locked, [parcelId]: true } }));
      },
      isLocked: (parcelId) => memory.locked[parcelId] === true,
      settle(parcelId, state) {
        update((m) => {
          const problems = without(m.problems, parcelId);
          return { ...m, problems, settled: { ...m.settled, [parcelId]: state } };
        });
      },
      queue(proof) {
        update((m) => {
          const problems = without(m.problems, proof.parcelId);
          const item: QueuedProof = {
            kind: "proof",
            ...proof,
            queuedAt: proof.request.occurredAt,
          };
          return {
            ...m,
            problems,
            items: [
              ...m.items.filter((i) => !(i.kind === "proof" && i.parcelId === proof.parcelId)),
              item,
            ],
          };
        });
      },
      pendingFor: (missionId) =>
        memory.items.filter(
          (i): i is QueuedProof => i.kind === "proof" && i.missionId === missionId,
        ),
      items: memory.items,
      queueCash(entry) {
        if (ref.current.items.some((i) => i.kind === "cash" && i.missionId === entry.missionId))
          return;
        const item: QueuedCash = {
          kind: "cash",
          missionId: entry.missionId,
          trackingCode: entry.trackingCode,
          idempotencyKey: crypto.randomUUID(),
          collectedMillimes: entry.collectedMillimes,
          expectedMillimes: entry.expectedMillimes,
          ...(entry.reason === undefined ? {} : { reason: entry.reason }),
          ...(entry.reasonNote === undefined ? {} : { reasonNote: entry.reasonNote }),
          queuedAt: new Date().toISOString(),
        };
        update((m) => {
          const done = m.finished[entry.missionId];
          return {
            ...m,
            items: [...m.items, item],
            finished:
              done === undefined
                ? m.finished
                : { ...m.finished, [entry.missionId]: { ...done, cashEntered: true } },
          };
        });
        void retry();
      },
      cashPending: (missionId) =>
        memory.items.some((i) => i.kind === "cash" && i.missionId === missionId),
      problem: (parcelId) => memory.problems[parcelId] ?? null,
      clearProblem(parcelId) {
        update((m) => {
          const problems = without(m.problems, parcelId);
          return { ...m, problems };
        });
      },
      finish(missionId, finished) {
        update((m) => ({
          ...m,
          finished: {
            ...m.finished,
            [missionId]: {
              trackingCode: finished.trackingCode,
              at: finished.at,
              cashMillimes: finished.cashMillimes ?? null,
              kind: finished.kind ?? "delivery",
              cashEntered: false,
            },
          },
        }));
      },
      finished: (missionId) => memory.finished[missionId] ?? null,
      sending,
      retry,
    }),
    [memory, sending, retry, update],
  );
}
