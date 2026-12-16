import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  missionPort,
  type ProofRefusal,
  type ProofRejectReason,
  type ProofRequest,
} from "@/lib/data";

/**
 * LIV-06, LIV-07, R402: what the phone knows about the parcels of the deliveries, in memory only. The contract's `MissionParcel`
 * carries no state, so the parcels settled by an answer are tracked here (verified: handed over, `deliveryFailed`: failed), together
 * with the proofs accepted offline that wait for the server's final check. The recipient code lives in a pending proof: it is never
 * stored or logged, and the memory goes away with the provider (sign-out, reload). The full offline queue is LIV-10.
 */
export type ParcelState = "inTransit" | "handedOver" | "pendingCheck" | "failed";

export type PendingProof = {
  missionId: string;
  parcelId: string;
  trackingCode: string;
  /** The request as it was built at the capture; `clientSentAt` is made again at every send. */
  request: ProofRequest;
};

/** Why a proof sent later did not settle the parcel. */
export type ParcelProblem =
  { kind: "rejected"; reason: ProofRejectReason } | { kind: "refusal"; reason: ProofRefusal };

export type FinishedDelivery = { trackingCode: string; at: string };

type Memory = {
  settled: Record<string, "handedOver" | "failed">;
  pending: PendingProof[];
  wrong: Record<string, number>;
  finished: Record<string, FinishedDelivery>;
  problems: Record<string, ParcelProblem>;
};

const without = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

const EMPTY: Memory = { settled: {}, pending: [], wrong: {}, finished: {}, problems: {} };

export type DeliveryMemory = {
  parcelState(parcelId: string): ParcelState;
  /** The wrong codes this phone refused offline for the parcel. */
  wrongCount(parcelId: string): number;
  /** One more wrong code refused offline; returns the new count. */
  addWrong(parcelId: string): number;
  settle(parcelId: string, state: "handedOver" | "failed"): void;
  /** The proof was accepted offline: the parcel counts as handed over for the screens, the server answers later. */
  queue(proof: PendingProof): void;
  pendingFor(missionId: string): PendingProof[];
  problem(parcelId: string): ParcelProblem | null;
  clearProblem(parcelId: string): void;
  finish(missionId: string, finished: FinishedDelivery): void;
  finished(missionId: string): FinishedDelivery | null;
  /** True while the pending proofs are being sent. */
  sending: boolean;
  /** Sends every pending proof again (the `online` event and the retry button). */
  retry(): Promise<void>;
};

export function useDeliveryMemory(deps: {
  noteServerTime(iso: string): void;
  refresh(): Promise<void>;
}): DeliveryMemory {
  const { noteServerTime, refresh } = deps;
  const [memory, setMemory] = useState<Memory>(EMPTY);
  const ref = useRef<Memory>(EMPTY);
  const [sending, setSending] = useState(false);
  const busy = useRef(false);

  const update = useCallback((change: (m: Memory) => Memory) => {
    ref.current = change(ref.current);
    setMemory(ref.current);
  }, []);

  const retry = useCallback(async () => {
    if (busy.current || ref.current.pending.length === 0) return;
    busy.current = true;
    setSending(true);
    try {
      for (const item of [...ref.current.pending]) {
        let outcome;
        try {
          outcome = await missionPort().submitProof(item.missionId, item.parcelId, {
            ...item.request,
            clientSentAt: new Date().toISOString(),
          });
        } catch {
          break;
        }
        noteServerTime(outcome.serverNow);
        // No network or a server that does not answer: keep it, and do not try the others.
        if (!outcome.ok && (outcome.reason === "offline" || outcome.reason === "unavailable"))
          break;
        update((m) => {
          const pending = m.pending.filter((p) => p.parcelId !== item.parcelId);
          const problems = without(m.problems, item.parcelId);
          if (outcome.ok && outcome.status === "verified") {
            return {
              ...m,
              pending,
              problems,
              settled: { ...m.settled, [item.parcelId]: "handedOver" },
              finished:
                outcome.missionStatus === "finished"
                  ? {
                      ...m.finished,
                      [item.missionId]: {
                        trackingCode: item.trackingCode,
                        at: item.request.occurredAt,
                      },
                    }
                  : m.finished,
            };
          }
          // Refused for good: the parcel is still to be handed over, and the screen says why.
          const problem: ParcelProblem = outcome.ok
            ? { kind: "rejected", reason: outcome.reason ?? "stateChanged" }
            : { kind: "refusal", reason: outcome.reason };
          return { ...m, pending, problems: { ...problems, [item.parcelId]: problem } };
        });
      }
    } finally {
      busy.current = false;
      setSending(false);
    }
    await refresh();
  }, [noteServerTime, refresh, update]);

  useEffect(() => {
    const again = () => void retry();
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [retry]);

  return useMemo<DeliveryMemory>(
    () => ({
      parcelState(parcelId) {
        if (memory.pending.some((p) => p.parcelId === parcelId)) return "pendingCheck";
        return memory.settled[parcelId] ?? "inTransit";
      },
      wrongCount: (parcelId) => memory.wrong[parcelId] ?? 0,
      addWrong(parcelId) {
        const next = (ref.current.wrong[parcelId] ?? 0) + 1;
        update((m) => ({ ...m, wrong: { ...m.wrong, [parcelId]: next } }));
        return next;
      },
      settle(parcelId, state) {
        update((m) => {
          const problems = without(m.problems, parcelId);
          return { ...m, problems, settled: { ...m.settled, [parcelId]: state } };
        });
      },
      queue(proof) {
        update((m) => {
          const problems = without(m.problems, proof.parcelId);
          return {
            ...m,
            problems,
            pending: [...m.pending.filter((p) => p.parcelId !== proof.parcelId), proof],
          };
        });
      },
      pendingFor: (missionId) => memory.pending.filter((p) => p.missionId === missionId),
      problem: (parcelId) => memory.problems[parcelId] ?? null,
      clearProblem(parcelId) {
        update((m) => {
          const problems = without(m.problems, parcelId);
          return { ...m, problems };
        });
      },
      finish(missionId, finished) {
        update((m) => ({ ...m, finished: { ...m.finished, [missionId]: finished } }));
      },
      finished: (missionId) => memory.finished[missionId] ?? null,
      sending,
      retry,
    }),
    [memory, sending, retry, update],
  );
}
