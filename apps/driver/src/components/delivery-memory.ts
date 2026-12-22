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
  tryKey,
  type QueueItem,
  type QueuedCash,
  type QueuedProof,
  type StoredFinished,
  type StoredRefusedCash,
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
  /** `settled`, `wrong`, `locked` and `problems` are keyed by `tryKey(missionId, parcelId)`: a parcel has a second delivery mission (R501). */
  settled: Record<string, "handedOver" | "failed">;
  /** The FIFO queue (stored). */
  items: QueueItem[];
  /** Cash entries the server refused for good, by mission, until the driver has read why (stored, AL15). */
  refused: Record<string, StoredRefusedCash>;
  /** The wrong codes refused offline that no server answer has counted yet (stored). */
  wrong: Record<string, number>;
  /** Parcels that go to an agent (R401): the code screen and the photo screen both show the agent message (stored). */
  locked: Record<string, true>;
  finished: Record<string, StoredFinished>;
  problems: Record<string, ParcelProblem>;
};

const isProofOf = (i: QueueItem, missionId: string, parcelId: string): boolean =>
  i.kind === "proof" && i.missionId === missionId && i.parcelId === parcelId;

const without = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

const STORED_REASONS: CashRefusal[] = [
  "notFinished",
  "notOpen",
  "alreadyEntered",
  "noCash",
  "reasonRequired",
];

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

/** Everything below is kept per try (mission and parcel): the second delivery mission of a parcel (R501) starts clean, also for the driver of the first. */
export type DeliveryMemory = {
  parcelState(missionId: string, parcelId: string): ParcelState;
  /** The wrong codes this phone refused offline for the parcel and that no server answer has counted yet. */
  wrongCount(missionId: string, parcelId: string): number;
  /** One more wrong code refused offline; returns the new count. */
  addWrong(missionId: string, parcelId: string): number;
  /** The server processed an event that carried `count` of the offline wrongs: they are counted there, take them off (not zero: wrongs added meanwhile stay). */
  reported(missionId: string, parcelId: string, count: number): void;
  /** R401: the parcel goes to an agent. Kept for the session, whichever screen found out. */
  lock(missionId: string, parcelId: string): void;
  isLocked(missionId: string, parcelId: string): boolean;
  settle(missionId: string, parcelId: string, state: "handedOver" | "failed"): void;
  /** The proof was accepted offline: the parcel counts as handed over for the screens, the server answers later. */
  queue(proof: PendingProof): void;
  pendingFor(missionId: string): PendingProof[];
  /** Everything that waits to be sent, oldest first (AL15). */
  items: QueueItem[];
  /** LIV-08: queues the cash entry of a finished mission; it is sent at once when the network allows (one entry per mission). */
  queueCash(entry: CashEntryInput): void;
  /** True while the cash entry of this mission waits in the queue. */
  cashPending(missionId: string): boolean;
  /** The cash entries the server refused for good (409, 422, 400): shown on AL15 with the reason, until dismissed. */
  refusedCash: StoredRefusedCash[];
  dismissRefusedCash(missionId: string): void;
  problem(missionId: string, parcelId: string): ParcelProblem | null;
  clearProblem(missionId: string, parcelId: string): void;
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
      // Two tabs of the same driver overwrite each other's row (the last write wins, nothing is merged): the app is one phone, one tab
      // (the PWA or the Android shell), and a second tab only reads the row at its start.
      const { items, refused, wrong, locked, finished } = ref.current;
      saveQueue(driverId, { items, refused, wrong, locked, finished });
    },
    [driverId],
  );

  /** Sends one proof. Returns false when the queue must stop (no network, a server that does not answer). */
  const sendProof = useCallback(
    async (item: QueuedProof): Promise<boolean> => {
      const key = tryKey(item.missionId, item.parcelId);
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
        const problems = without(m.problems, key);
        // The server processed the event (200, 422 codeInvalid or agentRequired): it counted these wrongs.
        const counted = proofProcessed(outcome)
          ? {
              wrong: {
                ...m.wrong,
                [key]: Math.max(0, (m.wrong[key] ?? 0) - sent),
              },
            }
          : {};
        m = {
          ...m,
          ...counted,
          locked: gate ? { ...m.locked, [key]: true } : m.locked,
        };
        if (outcome.ok && outcome.status === "verified") {
          // The driver may have entered the cash behind this proof already (AL12 right after the offline handover): that row stays.
          const known = m.finished[item.missionId];
          return {
            ...m,
            items,
            problems,
            settled: { ...m.settled, [key]: "handedOver" },
            finished:
              outcome.missionStatus !== "finished" || known !== undefined
                ? m.finished
                : {
                    ...m.finished,
                    [item.missionId]: {
                      trackingCode: item.trackingCode,
                      at: item.request.occurredAt,
                      // Sent from the queue, the driver is no longer on the screen: the server recorded the cash as expected (0052).
                      cashMillimes: null,
                      kind: "delivery" as const,
                      cashEntered: true,
                    },
                  },
          };
        }
        // Refused for good: the parcel is still to be handed over, and the screen says why.
        const problem: ParcelProblem = outcome.ok
          ? { kind: "rejected", reason: outcome.reason ?? "stateChanged" }
          : { kind: "refusal", reason: outcome.reason };
        // The mission did not finish: the AL12 row has nothing to enter, whatever `cashEntered` says (it would send the driver
        // to AL13 for a mission still in progress). A cash entry queued behind this proof is withdrawn on purpose, into
        // `refused` (not silently removed): the driver sees on AL15 that the amount was never sent, and the server would
        // only answer 409 notFinished. An entry already in flight cannot be withdrawn: sendCash lands its own 409 there.
        const behind = m.items.find((i) => i.kind === "cash" && i.missionId === item.missionId);
        return {
          ...m,
          items: behind === undefined ? items : items.filter((i) => i !== behind),
          problems: { ...problems, [key]: problem },
          refused:
            behind?.kind === "cash"
              ? {
                  ...m.refused,
                  [behind.missionId]: {
                    missionId: behind.missionId,
                    trackingCode: behind.trackingCode,
                    collectedMillimes: behind.collectedMillimes,
                    expectedMillimes: behind.expectedMillimes,
                    reason: "notFinished" as const,
                    at: new Date().toISOString(),
                  },
                }
              : m.refused,
          finished: without(m.finished, item.missionId),
        };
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
      const refusal = result.ok ? null : result.reason;
      update((m) => ({
        ...m,
        items: m.items.filter((i) => i !== item),
        // notFinished: the mission is not finished, so the AL12 row must not send the driver to AL13.
        finished: refusal === "notFinished" ? without(m.finished, item.missionId) : m.finished,
        // Refused for good: kept for AL15 with the reason, never dropped without a word.
        refused:
          refusal === null
            ? without(m.refused, item.missionId)
            : {
                ...m.refused,
                [item.missionId]: {
                  missionId: item.missionId,
                  trackingCode: item.trackingCode,
                  collectedMillimes: item.collectedMillimes,
                  expectedMillimes: item.expectedMillimes,
                  reason: STORED_REASONS.includes(refusal)
                    ? (refusal as StoredRefusedCash["reason"])
                    : "other",
                  at: new Date().toISOString(),
                },
              },
      }));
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
      // An item queued while the run is sending (the driver goes on) is sent in the same run: look again for one not tried yet, so
      // none waits for the next `online` event. Each item is tried once per run, so an offline phone ends the loop at the first one.
      const tried = new Set<QueueItem>();
      for (;;) {
        const item = ref.current.items.find((i) => !tried.has(i));
        if (item === undefined) break;
        tried.add(item);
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
      parcelState(missionId, parcelId) {
        if (memory.items.some((i) => isProofOf(i, missionId, parcelId))) return "pendingCheck";
        return memory.settled[tryKey(missionId, parcelId)] ?? "inTransit";
      },
      wrongCount: (missionId, parcelId) => memory.wrong[tryKey(missionId, parcelId)] ?? 0,
      addWrong(missionId, parcelId) {
        const key = tryKey(missionId, parcelId);
        const next = (ref.current.wrong[key] ?? 0) + 1;
        update((m) => ({ ...m, wrong: { ...m.wrong, [key]: next } }));
        return next;
      },
      reported(missionId, parcelId, count) {
        const key = tryKey(missionId, parcelId);
        update((m) => ({
          ...m,
          wrong: { ...m.wrong, [key]: Math.max(0, (m.wrong[key] ?? 0) - count) },
        }));
      },
      lock(missionId, parcelId) {
        const key = tryKey(missionId, parcelId);
        update((m) => ({ ...m, locked: { ...m.locked, [key]: true } }));
      },
      isLocked: (missionId, parcelId) => memory.locked[tryKey(missionId, parcelId)] === true,
      settle(missionId, parcelId, state) {
        const key = tryKey(missionId, parcelId);
        update((m) => {
          const problems = without(m.problems, key);
          return { ...m, problems, settled: { ...m.settled, [key]: state } };
        });
      },
      queue(proof) {
        update((m) => {
          const problems = without(m.problems, tryKey(proof.missionId, proof.parcelId));
          const item: QueuedProof = {
            kind: "proof",
            ...proof,
            queuedAt: proof.request.occurredAt,
          };
          return {
            ...m,
            problems,
            items: [...m.items.filter((i) => !isProofOf(i, proof.missionId, proof.parcelId)), item],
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
            refused: without(m.refused, entry.missionId),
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
      refusedCash: Object.values(memory.refused),
      dismissRefusedCash(missionId) {
        update((m) => ({ ...m, refused: without(m.refused, missionId) }));
      },
      problem: (missionId, parcelId) => memory.problems[tryKey(missionId, parcelId)] ?? null,
      clearProblem(missionId, parcelId) {
        update((m) => {
          const problems = without(m.problems, tryKey(missionId, parcelId));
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
