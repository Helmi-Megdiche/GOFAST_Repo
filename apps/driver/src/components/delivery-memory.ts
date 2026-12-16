import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  missionPort,
  type ProofOutcome,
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
  /** The wrong codes refused offline that no server answer has counted yet. */
  wrong: Record<string, number>;
  /** Parcels that go to an agent (R401): the code screen and the photo screen both show the agent message. */
  locked: Record<string, true>;
  finished: Record<string, FinishedDelivery>;
  problems: Record<string, ParcelProblem>;
};

const without = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

const EMPTY: Memory = {
  settled: {},
  pending: [],
  wrong: {},
  locked: {},
  finished: {},
  problems: {},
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
  problem(parcelId: string): ParcelProblem | null;
  clearProblem(parcelId: string): void;
  finish(missionId: string, finished: FinishedDelivery): void;
  finished(missionId: string): FinishedDelivery | null;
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
        const sent =
          item.request.proof.kind === "code" ? item.request.proof.offlineFailedAttempts : 0;
        const gate =
          (!outcome.ok && outcome.reason === "agentRequired") ||
          (outcome.ok && outcome.status === "rejected" && outcome.reason === "codeInvalid");
        update((m) => {
          const pending = m.pending.filter((p) => p.parcelId !== item.parcelId);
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
