import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  cashPort,
  missionPort,
  type CashRefusal,
  type DeliveryFailure,
  type MissionCashReason,
  type MissionResult,
  type PhotoRefusal,
  type PhotoResult,
  type ProofInput,
  type ProofOutcome,
} from "@/lib/data";
import {
  itemId,
  loadQueue,
  saveQueue,
  tryKey,
  type ParcelProblem,
  type QueueItem,
  type QueuedCash,
  type QueuedFailure,
  type QueuedPhoto,
  type QueuedProof,
  type StoredFinished,
  type StoredProblem,
  type StoredRefusedCash,
  type StoredState,
} from "@/lib/offline-queue";
import { photoStore } from "@/lib/photo-store";

export type { ParcelProblem } from "@/lib/offline-queue";

/** The longest a live action waits for the queue ahead of it (`drain`). Provisional, not in the cahier. */
export const DRAIN_CAP_MS = 15_000;
/** How long a queue that makes no progress holds the live actions (`mayAct`). Provisional, not in the cahier. */
export const HOLD_MAX_MS = 10 * 60_000;
/** While items wait, the queue is tried again this long after the end of the last run (#448). Provisional, not in the cahier. */
export const RETRY_MS = 30_000;

/**
 * LIV-06, LIV-07, LIV-08, LIV-10, R402: what the phone knows about the deliveries. The contract's `MissionParcel` carries no state, so the
 * parcels settled by an answer are tracked here (verified: handed over, `deliveryFailed`: failed; memory only, the server's `illegalMove`
 * answers after a reload). What must survive a reload is stored per driver (`lib/offline-queue.ts`): the FIFO queue of the actions the
 * server has not answered (proofs, failed deliveries and cash entries), the wrong codes counted offline, the parcels that go to an
 * agent, the finished deliveries that wait for their cash entry and why an action sent later was refused. A queued proof keeps the
 * recipient code on the device until it is sent (LIV-10 ruling, R402); it is never logged and it leaves with the item. The photos of
 * an item are in the photo store (`lib/photo-store.ts`) until uploaded. Loaded when the provider starts and sent at start when online
 * (iPhone: on reopen), on the `online` event, when the app is shown or focused, every `RETRY_MS` while items wait, and by the retry
 * button; an item is dropped on a final answer and kept on `offline` or `unavailable`.
 */
export type ParcelState = "inTransit" | "handedOver" | "pendingCheck" | "pendingFailure" | "failed";

export type PendingProof = Omit<QueuedProof, "kind" | "queuedAt">;
export type PendingAction =
  | ({ kind: "proof" } & PendingProof)
  | ({ kind: "failure" } & Omit<QueuedFailure, "kind" | "queuedAt">);
/** A file of a queued action, by the file id of its `photos` entries. */
export type PhotoFile = { id: string; blob: Blob };

/** A delivery or pickup that ended: when, and the cash to enter (AL12) if the mission collects some. */
export type FinishedDelivery = {
  trackingCode: string;
  at: string;
  cashMillimes?: number | null;
  /** Default `delivery`. */
  kind?: "pickup" | "delivery";
};

type Memory = StoredState & {
  /** Keyed, like `wrong`, `locked` and `problems`, by `tryKey(missionId, parcelId)`: a parcel has a second delivery mission (R501). */
  settled: Record<string, "handedOver" | "failed">;
  /** Parcels whose screen was left while it still sends (memory only), with the state shown meanwhile. */
  left: Record<string, ParcelState>;
};

const isProofOf = (i: QueueItem, missionId: string, parcelId: string): boolean =>
  i.kind === "proof" && i.missionId === missionId && i.parcelId === parcelId;
const isFailureOf = (i: QueueItem, missionId: string, parcelId: string): boolean =>
  i.kind === "failure" &&
  i.missionId === missionId &&
  i.failure.parcels.some((p) => p.parcelId === parcelId);

const filesOf = (items: QueueItem[]): Set<string> =>
  new Set(
    items.flatMap((i) =>
      i.kind === "cash"
        ? []
        : (i.photos ?? []).filter((p) => p.photoId === null).map((p) => p.file),
    ),
  );
const hasProof = (items: QueueItem[]): boolean => items.some((i) => i.kind === "proof");
const stateIn = (m: Memory, missionId: string, parcelId: string): ParcelState => {
  if (m.items.some((i) => isProofOf(i, missionId, parcelId))) return "pendingCheck";
  if (m.items.some((i) => isFailureOf(i, missionId, parcelId))) return "pendingFailure";
  const key = tryKey(missionId, parcelId);
  return m.settled[key] ?? m.left[key] ?? "inTransit";
};
/** Removes the files of the items that left the queue without an answer (replaced by a newer proof of the same parcel). */
const removeReplaced = (before: QueueItem[], after: QueueItem[]) => {
  const kept = filesOf(after);
  for (const file of filesOf(before)) if (!kept.has(file)) void photoStore.remove(file);
};
const toStored = ({ settled: _settled, left: _left, ...stored }: Memory): StoredState => stored;

const without = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

const STORED_REASONS: CashRefusal[] = [
  "notFinished",
  "notOpen",
  "alreadyEntered",
  "noCash",
  "reasonRequired",
];

const fromStored = (driverId: string): Memory => ({
  ...loadQueue(driverId),
  settled: {},
  left: {},
});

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
  /**
   * The proof was accepted offline: the parcel counts as handed over for the screens, the server answers later. True when stored on
   * the phone; when not, the item stays in memory and is still sent.
   */
  queue(proof: PendingProof): boolean;
  /**
   * LIV-10: a proof or failed delivery with its images, to send later. False when the phone cannot keep it (no room): nothing is
   * queued and no file is left.
   */
  queueWithPhotos(action: PendingAction, files: PhotoFile[]): Promise<boolean>;
  pendingFor(missionId: string): PendingProof[];
  /** The parcels of the mission whose failed delivery waits to be sent. */
  pendingFailureCount(missionId: string): number;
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
  /** What was refused for the parcel: a proof or a failed delivery. */
  problemAction(missionId: string, parcelId: string): "proof" | "failure";
  /** The kind of the refused proof, when known. */
  problemProof(missionId: string, parcelId: string): StoredProblem["proof"];
  clearProblem(missionId: string, parcelId: string): void;
  /** Every refusal of an action sent later, until dismissed (AL15). */
  problems: StoredProblem[];
  /** The delivery ended. False when its cash is entered already: there is nothing more to ask. */
  finish(missionId: string, finished: FinishedDelivery): boolean;
  finished(missionId: string): StoredFinished | null;
  /**
   * Before a live action: the server refuses a proof dated before the driver's latest recorded action, so nothing may overtake a
   * waiting proof, queued or being sent live (`liveProof`, asked before this call). True at once when none waits; else runs the queue
   * (or joins the run in progress) and says true as soon as no proof waits. False when the run stopped with a proof still waiting, or
   * after `DRAIN_CAP_MS`. Failed deliveries and cash entries hold nothing back.
   */
  drain(): Promise<boolean>;
  /**
   * Counts `work` (the live upload and send of a proof, and its queueing) as a waiting proof until it ends. Call `drain()` for the
   * same proof first: a drain waits only for the work started before it.
   */
  liveProof<T>(at: string, work: () => Promise<T>): Promise<T>;
  /**
   * May a live action (accept, refuse, arrived, pickup) go out? `drain`, except that a queue stopped for `HOLD_MAX_MS` with no progress (the
   * photo scan is down, a file cannot be read) no longer blocks the driver's day.
   */
  mayAct(): Promise<boolean>;
  /** The driver left the screen that sends these parcels: they show `state` and cannot be started again until `done`. */
  leave(missionId: string, parcelIds: string[], state: ParcelState, done: Promise<unknown>): void;
  /** A final refusal that came after the driver left the screen: said on the parcel and on AL15. */
  noteProblem(problem: StoredProblem): void;
  /**
   * False once the driver signed out: the session may be another driver's, so a screen still sending stops, and keeps its action in
   * this driver's queue (a replay of what was sent gets the same answer).
   */
  active(): boolean;
  /** True when, apart from `parcelIds`, no parcel of the mission is left to hand over, as the phone knows it now (not at the press). */
  isLast(mission: { id: string; items: { parcelId: string }[] }, ...parcelIds: string[]): boolean;
  /** True while the pending items are being sent. */
  sending: boolean;
  /** Sends every pending item again (the retry button). */
  retry(): Promise<void>;
};

/** The server counted the offline wrongs of this answer: 200, or 422 `codeInvalid` / `agentRequired`. Anything else keeps them. */
export function proofProcessed(outcome: ProofOutcome): boolean {
  return outcome.ok || outcome.reason === "codeInvalid" || outcome.reason === "agentRequired";
}

/** The problem of an upload refused for good. */
export function uploadProblem(reason: Exclude<PhotoRefusal, "unavailable">): ParcelProblem {
  if (reason === "missionEnded") return { kind: "rejected", reason: "missionEnded" };
  if (reason === "invalidPhoto" || reason === "photoRefused")
    return { kind: "photo", reason: "refused" };
  return { kind: "refusal", reason };
}

const serverId = (photos: QueuedPhoto[] | undefined, key: string): string =>
  photos?.find((p) => p.key === key)?.photoId ?? key;

/** The request and the event as the server takes them: the upload keys swapped for its photo ids. */
function withPhotoIds(proof: ProofInput, photos: QueuedPhoto[] | undefined): ProofInput {
  if (proof.kind === "code") return proof;
  if (proof.kind === "photo") return { ...proof, photoId: serverId(photos, proof.photoId) };
  return {
    ...proof,
    signaturePhotoId: serverId(photos, proof.signaturePhotoId),
    photoId: serverId(photos, proof.photoId),
  };
}
const withFailurePhotoIds = (failure: DeliveryFailure, photos: QueuedPhoto[]): DeliveryFailure => ({
  ...failure,
  parcels: failure.parcels.map((p) => ({ ...p, photoId: serverId(photos, p.photoId) })),
});

const occurredAt = (i: QueuedProof | QueuedFailure): number =>
  Date.parse(i.kind === "proof" ? i.request.occurredAt : i.failure.occurredAt);

/** What a mounted memory offers to an older one of the same driver whose screen is still sending. */
type Owner = {
  update(change: (m: Memory) => Memory): boolean;
  commit(action: PendingAction): boolean;
};
/** One owner of a driver's row at a time, by driver id: a write of a signed-out instance goes through the one mounted since. */
const owners = new Map<string, Owner>();
/** Files written for an item that is not in the queue yet: the sweep leaves them, whichever instance wrote them. */
const reserved = new Set<string>();

/**
 * The memory with one more action; what was said about its parcels before is over. In the order of the presses, not of the arrivals in
 * the queue: a proof whose live send was lost goes before what the driver did meanwhile (the server refuses it after).
 */
function withAction(m: Memory, action: PendingAction): Memory {
  const parcelIds =
    action.kind === "proof" ? [action.parcelId] : action.failure.parcels.map((p) => p.parcelId);
  let problems = m.problems;
  for (const parcelId of parcelIds)
    problems = without(problems, tryKey(action.missionId, parcelId));
  const item: QueuedProof | QueuedFailure =
    action.kind === "proof"
      ? { ...action, queuedAt: action.request.occurredAt }
      : { ...action, queuedAt: action.failure.occurredAt };
  const others = m.items.filter((i) => !parcelIds.some((id) => isProofOf(i, action.missionId, id)));
  const later = others.findIndex((i) => i.kind !== "cash" && occurredAt(i) > occurredAt(item));
  const at = later === -1 ? others.length : later;
  return { ...m, problems, items: [...others.slice(0, at), item, ...others.slice(at)] };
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
  // Counts the finished runs: the retry timer is armed again after each.
  const [runs, setRuns] = useState(0);
  const running = useRef<Promise<boolean> | null>(null);
  const alive = useRef(true);
  const liveProofs = useRef(new Set<{ at: number; done: Promise<void> }>());
  // Drains that wait for the last proof to leave the queue.
  const watchers = useRef(new Set<() => void>());
  // Since when every run stops with a proof still waiting; null after any progress.
  const stuckSince = useRef<number | null>(null);
  // The last stop was for lack of a network, not for an answer: that time does not count as stuck.
  const noNetwork = useRef(false);

  /** Applies the change in memory and writes the row; false when the row could not be written. */
  const update = useCallback(
    (change: (m: Memory) => Memory): boolean => {
      // Signed out while a screen was still sending: the change goes to the memory mounted since for this driver, or on the row as it is
      // now, never on this old copy.
      const owner = alive.current ? undefined : owners.get(driverId);
      if (owner !== undefined) return owner.update(change);
      if (!alive.current) {
        const { settled, left } = ref.current;
        ref.current = { ...loadQueue(driverId), settled, left };
      }
      ref.current = change(ref.current);
      setMemory(ref.current);
      for (const watch of [...watchers.current]) watch();
      // A write that fails keeps the memory: the screens go on, the queue is then lost on a reload (storage full or blocked).
      // Two tabs of the same driver overwrite each other's row (the last write wins, nothing is merged): the app is one phone, one tab
      // (the PWA or the Android shell), and a second tab only reads the row at its start.
      return saveQueue(driverId, toStored(ref.current));
    },
    [driverId],
  );

  /**
   * Drops an item on a final answer, with its files. `problem` is null when the server took it; otherwise each of its parcels says why
   * (it is still to be handed over), and what counted on it (AL12, a cash entry behind it) is taken back.
   */
  const drop = useCallback(
    (
      item: QueuedProof | QueuedFailure,
      problem: ParcelProblem | null,
      also: (m: Memory) => Memory = (m) => m,
    ) => {
      const parcelIds =
        item.kind === "proof" ? [item.parcelId] : item.failure.parcels.map((p) => p.parcelId);
      const stored = update((m) => {
        const items = m.items.filter((i) => itemId(i) !== itemId(item));
        let problems = m.problems;
        for (const parcelId of parcelIds) {
          const key = tryKey(item.missionId, parcelId);
          problems =
            problem === null
              ? without(problems, key)
              : {
                  ...problems,
                  [key]: {
                    missionId: item.missionId,
                    parcelId,
                    trackingCode: item.trackingCode,
                    action: item.kind,
                    ...(item.kind === "proof" ? { proof: item.request.proof.kind } : {}),
                    problem,
                  },
                };
        }
        const next = also({ ...m, items, problems });
        if (problem === null) return next;
        // The mission did not finish: the AL12 row has nothing to enter, whatever `cashEntered` says (it would send the driver
        // to AL13 for a mission still in progress). A cash entry queued behind this item is withdrawn on purpose, into
        // `refused` (not silently removed): the driver sees on AL15 that the amount was never sent, and the server would
        // only answer 409 notFinished. An entry already in flight cannot be withdrawn: sendCash lands its own 409 there.
        const behind = next.items.find((i) => i.kind === "cash" && i.missionId === item.missionId);
        return {
          ...next,
          items: behind === undefined ? next.items : next.items.filter((i) => i !== behind),
          refused:
            behind?.kind === "cash"
              ? {
                  ...next.refused,
                  [behind.missionId]: {
                    missionId: behind.missionId,
                    trackingCode: behind.trackingCode,
                    collectedMillimes: behind.collectedMillimes,
                    expectedMillimes: behind.expectedMillimes,
                    reason: "notFinished" as const,
                    at: new Date().toISOString(),
                  },
                }
              : next.refused,
          finished: without(next.finished, item.missionId),
        };
      });
      // The files leave only once the row no longer names them: otherwise a reload would find an item without its photos.
      if (stored) for (const photo of item.photos ?? []) void photoStore.remove(photo.file);
    },
    [update],
  );

  /** Uploads what is not uploaded yet. `ready`: the item holds every photo id; `stop`: try later; `dropped`: refused for good. */
  const uploadPhotos = useCallback(
    async (id: string): Promise<"ready" | "stop" | "dropped"> => {
      for (;;) {
        const item = ref.current.items.find((i) => itemId(i) === id);
        if (item === undefined || item.kind === "cash") return "dropped";
        const entry = item.photos?.find((p) => p.photoId === null);
        if (entry === undefined) return "ready";
        const blob = await photoStore.get(entry.file);
        if (!alive.current || blob === "unreadable") return "stop";
        // Replaced meanwhile (a newer proof of the parcel): its files are gone on purpose, nothing to report.
        if (!ref.current.items.some((i) => itemId(i) === id)) return "dropped";
        if (blob === null) {
          drop(item, { kind: "photo", reason: "lost" });
          return "dropped";
        }
        let result: PhotoResult;
        try {
          result = await missionPort().uploadPhoto(item.missionId, blob, entry.key);
        } catch {
          return "stop";
        }
        if (!alive.current) return "stop";
        if (!result.ok) {
          if (result.reason === "unavailable") {
            noNetwork.current = result.offline === true;
            return "stop";
          }
          drop(item, uploadProblem(result.reason));
          return "dropped";
        }
        stuckSince.current = null;
        const { photoId } = result;
        const stored = update((m) => ({
          ...m,
          items: m.items.map((i) =>
            itemId(i) === id && i.kind !== "cash" && i.photos !== undefined
              ? {
                  ...i,
                  photos: i.photos.map((p) => (p.key === entry.key ? { ...p, photoId } : p)),
                }
              : i,
          ),
        }));
        if (stored && !filesOf(ref.current.items).has(entry.file))
          await photoStore.remove(entry.file);
      }
    },
    [drop, update],
  );

  /** Sends one proof. Returns false when the queue must stop (no network, a server that does not answer). */
  const sendProof = useCallback(
    async (item: QueuedProof): Promise<boolean> => {
      const key = tryKey(item.missionId, item.parcelId);
      let outcome: ProofOutcome;
      try {
        outcome = await missionPort().submitProof(item.missionId, item.parcelId, {
          ...item.request,
          proof: withPhotoIds(item.request.proof, item.photos),
          clientSentAt: new Date().toISOString(),
        });
      } catch {
        return false;
      }
      if (!alive.current) return false;
      noteServerTime(outcome.serverNow);
      noNetwork.current = !outcome.ok && outcome.reason === "offline";
      // No network or a server that does not answer: keep it, and do not try the others.
      if (!outcome.ok && (outcome.reason === "offline" || outcome.reason === "unavailable"))
        return false;
      const sent =
        item.request.proof.kind === "code" ? item.request.proof.offlineFailedAttempts : 0;
      const gate =
        (!outcome.ok && outcome.reason === "agentRequired") ||
        (outcome.ok && outcome.status === "rejected" && outcome.reason === "codeInvalid");
      const verified = outcome.ok && outcome.status === "verified";
      // Refused for good: the parcel is still to be handed over, and the screen says why.
      const problem: ParcelProblem | null = verified
        ? null
        : outcome.ok
          ? { kind: "rejected", reason: outcome.reason ?? "stateChanged" }
          : { kind: "refusal", reason: outcome.reason };
      const missionDone = outcome.ok && outcome.missionStatus === "finished";
      drop(item, problem, (m) => {
        // The server processed the event (200, 422 codeInvalid or agentRequired): it counted these wrongs.
        const counted = proofProcessed(outcome)
          ? { wrong: { ...m.wrong, [key]: Math.max(0, (m.wrong[key] ?? 0) - sent) } }
          : {};
        const next: Memory = {
          ...m,
          ...counted,
          locked: gate ? { ...m.locked, [key]: true } : m.locked,
        };
        if (!verified) return next;
        // The driver may have entered the cash behind this proof already (AL12 right after the offline handover): that row stays.
        const known = next.finished[item.missionId];
        return {
          ...next,
          settled: { ...next.settled, [key]: "handedOver" },
          finished:
            !missionDone || known !== undefined
              ? next.finished
              : {
                  ...next.finished,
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
      });
      return true;
    },
    [noteServerTime, drop],
  );

  /** Sends one failed delivery, like `FailStep` does online. Returns false when the queue must stop. */
  const sendFailure = useCallback(
    async (item: QueuedFailure): Promise<boolean> => {
      let result: MissionResult;
      try {
        result = await missionPort().deliveryFailed(
          item.missionId,
          withFailurePhotoIds(item.failure, item.photos),
        );
      } catch {
        return false;
      }
      if (!alive.current) return false;
      noteServerTime(result.serverNow);
      noNetwork.current = !result.ok && result.reason === "offline";
      if (!result.ok && (result.reason === "offline" || result.reason === "unavailable"))
        return false;
      drop(item, result.ok ? null : { kind: "refusal", reason: result.reason }, (m) => {
        if (!result.ok) return m;
        const wrong = { ...m.wrong };
        const settled = { ...m.settled };
        for (const p of item.failure.parcels) {
          const key = tryKey(item.missionId, p.parcelId);
          wrong[key] = Math.max(0, (wrong[key] ?? 0) - p.offlineFailedAttempts);
          settled[key] = "failed";
        }
        return { ...m, wrong, settled };
      });
      return true;
    },
    [noteServerTime, drop],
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
      if (!alive.current) return false;
      const lost: CashRefusal[] = ["offline", "unavailable"];
      if (!result.ok && lost.includes(result.reason)) return false;
      const refusal = result.ok ? null : result.reason;
      update((m) => ({
        ...m,
        items: m.items.filter((i) => itemId(i) !== itemId(item)),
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

  /** Runs the queue, or gives back the run in progress (never two at once). Resolves true when the queue is empty. */
  const flush = useCallback((): Promise<boolean> => {
    if (running.current !== null) return running.current;
    if (ref.current.items.length === 0) return Promise.resolve(true);
    const work = async () => {
      setSending(true);
      try {
        // FIFO: the first item that cannot be sent stops the run, so a cash entry never goes before the proof that finishes its
        // mission. An item queued while the run is sending (the driver goes on) is sent in the same run: look again for one not
        // tried yet, so none waits for the next one. Each item is tried once per run, so an offline phone ends at the first one.
        const tried = new Set<string>();
        while (alive.current) {
          const item = ref.current.items.find((i) => !tried.has(itemId(i)));
          if (item === undefined) break;
          // A proof being sent live that was pressed before this item goes first; then look again, it may have joined the queue.
          if (item.kind !== "cash") {
            const before = [...liveProofs.current].filter((p) => p.at < occurredAt(item));
            if (before.length > 0) {
              await Promise.all(before.map((p) => p.done));
              continue;
            }
          }
          tried.add(itemId(item));
          noNetwork.current = false;
          let go: boolean;
          if (item.kind === "cash") go = await sendCash(item);
          else {
            const uploaded = await uploadPhotos(itemId(item));
            if (uploaded === "stop" || !alive.current) break;
            if (uploaded === "dropped") {
              stuckSince.current = null;
              continue;
            }
            // The item as it is now, with the photo ids.
            const now = ref.current.items.find((i) => itemId(i) === itemId(item));
            if (now === undefined || now.kind === "cash") continue;
            go = now.kind === "proof" ? await sendProof(now) : await sendFailure(now);
          }
          if (!go) break;
          stuckSince.current = null;
        }
      } finally {
        running.current = null;
        if (!hasProof(ref.current.items) || noNetwork.current) stuckSince.current = null;
        else stuckSince.current ??= Date.now();
        setSending(false);
        setRuns((n) => n + 1);
      }
      return ref.current.items.length === 0;
    };
    const run = work();
    running.current = run;
    return run;
  }, [sendCash, sendProof, sendFailure, uploadPhotos]);

  const retry = useCallback(async () => {
    if (running.current === null && ref.current.items.length === 0) return;
    await flush();
    if (alive.current) await refresh();
  }, [flush, refresh]);

  const drain = useCallback(async (): Promise<boolean> => {
    // Taken now, before anything is awaited: the live proofs that came before this call.
    const ahead = [...liveProofs.current].map((p) => p.done);
    if (ahead.length === 0 && !hasProof(ref.current.items)) {
      if (ref.current.items.length > 0) void retry();
      return true;
    }
    let timer: number | undefined;
    const capped = new Promise<false>((resolve) => {
      timer = window.setTimeout(() => resolve(false), DRAIN_CAP_MS);
    });
    let unwatch = () => {};
    let over = false;
    const sent = async (): Promise<boolean> => {
      await Promise.all(ahead);
      if (over) return false;
      if (!hasProof(ref.current.items)) {
        if (ref.current.items.length > 0) void retry();
        return true;
      }
      const gone = new Promise<true>((resolve) => {
        const watch = () => {
          if (!hasProof(ref.current.items)) resolve(true);
        };
        watchers.current.add(watch);
        unwatch = () => watchers.current.delete(watch);
      });
      return Promise.race([gone, flush().then(() => !hasProof(ref.current.items))]);
    };
    const ok = await Promise.race([sent(), capped]);
    over = true;
    window.clearTimeout(timer);
    unwatch();
    if (alive.current) void refresh();
    return ok;
  }, [flush, refresh, retry]);

  const mayAct = useCallback(async (): Promise<boolean> => {
    if (await drain()) return true;
    // Stopped, not slow: a run that still goes on (an upload on a weak network) keeps holding.
    const since = stuckSince.current;
    return running.current === null && since !== null && Date.now() - since >= HOLD_MAX_MS;
  }, [drain]);

  const liveProof = useCallback(async <T>(at: string, work: () => Promise<T>): Promise<T> => {
    let end = () => {};
    const ticket = {
      at: Date.parse(at),
      done: new Promise<void>((resolve) => (end = resolve)),
    };
    liveProofs.current.add(ticket);
    try {
      return await work();
    } finally {
      liveProofs.current.delete(ticket);
      end();
    }
  }, []);

  /** Puts the action in the queue; false, and nothing changed, when the row cannot be written. */
  const commit = useCallback(
    (action: PendingAction): boolean => {
      const owner = alive.current ? undefined : owners.get(driverId);
      if (owner !== undefined) return owner.commit(action);
      const before = alive.current ? ref.current : fromStored(driverId);
      const after = withAction(before, action);
      // Written first: a row that cannot be written changes nothing, neither here nor on the screens.
      if (!saveQueue(driverId, toStored(after))) return false;
      update(() => after);
      removeReplaced(before.items, after.items);
      return true;
    },
    [driverId, update],
  );

  /** A retry nobody asked for: only when the app is shown and the phone does not say it is offline. */
  const again = useCallback(() => {
    if (document.visibilityState === "visible" && navigator.onLine !== false) void retry();
  }, [retry]);

  useEffect(() => {
    alive.current = true;
    const self: Owner = { update, commit };
    owners.set(driverId, self);
    void photoStore.sweep(
      driverId,
      (file) => reserved.has(file) || filesOf(ref.current.items).has(file),
    );
    return () => {
      alive.current = false;
      if (owners.get(driverId) === self) owners.delete(driverId);
    };
  }, [driverId, update, commit]);

  useEffect(() => {
    const online = () => void retry();
    window.addEventListener("online", online);
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    // At start (the iPhone reopens the app: no background sync), when the phone says it is online.
    if (navigator.onLine) queueMicrotask(online);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [retry, again]);

  const waiting = memory.items.length > 0;
  // Ticks when the timer fired but could not run (hidden or offline), so that it is armed again.
  const [ticks, setTicks] = useState(0);
  useEffect(() => {
    if (!waiting || sending) return;
    const timer = window.setTimeout(() => {
      setTicks((n) => n + 1);
      again();
    }, RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, sending, runs, ticks, again]);

  return useMemo<DeliveryMemory>(
    () => ({
      parcelState: (missionId, parcelId) => stateIn(memory, missionId, parcelId),
      isLast: (mission, ...parcelIds) =>
        mission.items.every(
          (i) =>
            parcelIds.includes(i.parcelId) ||
            stateIn(ref.current, mission.id, i.parcelId) !== "inTransit",
        ),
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
        const before = ref.current.items;
        const stored = update((m) => withAction(m, { kind: "proof", ...proof }));
        if (stored) removeReplaced(before, ref.current.items);
        return stored;
      },
      async queueWithPhotos(action, files) {
        const written: string[] = [];
        const undo = async () => {
          for (const id of written) await photoStore.remove(id);
          return false;
        };
        for (const file of files) reserved.add(file.id);
        try {
          for (const file of files) {
            if (!(await photoStore.put(driverId, file.id, file.blob))) return await undo();
            written.push(file.id);
          }
          return commit(action) || (await undo());
        } finally {
          for (const file of files) reserved.delete(file.id);
        }
      },
      pendingFor: (missionId) =>
        memory.items.filter(
          (i): i is QueuedProof => i.kind === "proof" && i.missionId === missionId,
        ),
      pendingFailureCount: (missionId) =>
        memory.items.reduce(
          (n, i) =>
            i.kind === "failure" && i.missionId === missionId ? n + i.failure.parcels.length : n,
          0,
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
      problem: (missionId, parcelId) =>
        memory.problems[tryKey(missionId, parcelId)]?.problem ?? null,
      problemAction: (missionId, parcelId) =>
        memory.problems[tryKey(missionId, parcelId)]?.action ?? "proof",
      problemProof: (missionId, parcelId) => memory.problems[tryKey(missionId, parcelId)]?.proof,
      problems: Object.values(memory.problems),
      clearProblem(missionId, parcelId) {
        update((m) => {
          const problems = without(m.problems, tryKey(missionId, parcelId));
          return { ...m, problems };
        });
      },
      finish(missionId, finished) {
        // The amount may be entered already (the last parcel was done while an earlier one was still being sent): not asked twice.
        if (ref.current.finished[missionId]?.cashEntered) return false;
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
        return true;
      },
      finished: (missionId) => memory.finished[missionId] ?? null,
      drain,
      mayAct,
      liveProof,
      leave(missionId, parcelIds, state, done) {
        const keys = parcelIds.map((id) => tryKey(missionId, id));
        const set = (change: (left: Memory["left"]) => Memory["left"]) => {
          ref.current = { ...ref.current, left: change(ref.current.left) };
          setMemory(ref.current);
        };
        set((left) => ({ ...left, ...Object.fromEntries(keys.map((k) => [k, state])) }));
        const back = () => set((left) => keys.reduce(without, left));
        void done.then(back, back);
      },
      noteProblem(problem) {
        update((m) => ({
          ...m,
          problems: { ...m.problems, [tryKey(problem.missionId, problem.parcelId)]: problem },
        }));
      },
      active: () => alive.current,
      sending,
      retry,
    }),
    [memory, sending, retry, drain, mayAct, liveProof, commit, update, driverId],
  );
}
