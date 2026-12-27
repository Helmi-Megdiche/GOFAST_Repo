import {
  cashPort,
  missionPort,
  type CashRefusal,
  type DeliveryFailure,
  type MissionCashReason,
  type MissionRefusal,
  type MissionResult,
  type PhotoRefusal,
  type PhotoResult,
  type ProofInput,
  type ProofOutcome,
  type ProofPosition,
  type ProofRefusal,
  type ProofRejectReason,
} from "@/lib/data";
import type { OfflineCheckResult } from "./delivery-proof";
import {
  EMPTY_STORED,
  itemId,
  loadQueue,
  photosOf,
  queueKey,
  saveQueue,
  tryKey,
  type ParcelProblem,
  type QueueItem,
  type QueuedAction,
  type QueuedArrival,
  type QueuedCash,
  type QueuedFailure,
  type QueuedPhoto,
  type QueuedPickup,
  type QueuedPickupFailure,
  type QueuedProof,
  type StoredFinished,
  type StoredRefusedCash,
  type StoredState,
} from "./offline-queue";
import { photoStore } from "./photo-store";
import { AHEAD_MAX_MS, serverClock, type DriverClock } from "./server-clock";
import { readItem } from "./storage";

/**
 * LIV-10, R402: the only code that sends arrivals, pickups, failed pickups, proofs, failed deliveries and mission cash, one sender per driver, outside the screens (it
 * lives through them and through a sign-out of the same driver).
 *
 * The server refuses a proof dated before an earlier-recorded proof, failed delivery, arrival or acceptance of the SAME mission, and a
 * cash entry before the mission is finished; it needs the mission `arrived` for everything else. So each mission is a chain (its arrival
 * first, then proofs, failures and pickups by time of press, its cash last), sent one
 * item at a time and stopped at the first item without an answer; missions never wait for each other, and no other action of the
 * driver waits for any of this. Event ids and Idempotency-Keys make a second send harmless.
 *
 * An item is written in the driver's row at the press, before anything is awaited: a phone killed right after keeps it.
 */

/** The longest a screen waits for its answer before the action counts as kept. Provisional, not in the cahier. */
export const DRAIN_CAP_MS = 15_000;
/** While items wait, the queue is tried again this long after the end of the last run (#448). Provisional, not in the cahier. */
export const RETRY_MS = 30_000;
/** From this many sends without a usable answer an item counts as set aside (`isStuck`). It is never given up. Provisional. */
export const STUCK_TRIES = 5;
/** An item another tab (or a killed app) still marks `saving` is waited for this long, then sent as it is. Provisional. */
export const SAVING_MS = 60_000;

export type ParcelState = "inTransit" | "handedOver" | "pendingCheck" | "pendingFailure" | "failed";

export type PendingProof = Omit<QueuedProof, "kind" | "queuedAt" | "saving">;
type Pressed<T> = T extends unknown ? Omit<T, "queuedAt" | "saving"> : never;
export type PendingAction = Pressed<QueuedAction>;
/** A file of a queued action, by the file id of its `photos` entries. */
export type PhotoFile = { id: string; blob: Blob };

/** The cash entry the driver typed on AL12 (`collectedMillimes` null: received as expected). */
export type CashEntryInput = {
  missionId: string;
  trackingCode: string;
  collectedMillimes: number | null;
  expectedMillimes: number;
  reason?: MissionCashReason;
  reasonNote?: string;
};

/** A delivery or pickup that ended: when, and the cash to enter (AL12) if the mission collects some. */
export type FinishedDelivery = {
  trackingCode: string;
  at: string;
  cashMillimes?: number | null;
  /** Default `delivery`. */
  kind?: "pickup" | "delivery";
  /** R304: see `StoredFinished.deliveryOffered`. */
  deliveryOffered?: false;
  /** See `StoredFinished.failed`. */
  failed?: "some" | "last";
};

/** What the sender must know of the mission to record its end (AL12) in the same step as the answer. */
export type MissionEnd = {
  parcelIds: string[];
  cashMillimes: number | null;
  /** A parcel of the mission has failed. */
  someFailed: boolean;
};

export type SubmitOptions = {
  files?: PhotoFile[];
  /** Read while the item already waits in the row; the request gets it before it is sent. */
  position?: Promise<ProofPosition | null>;
  /** A code only: the phone's own check (R402), for when the server cannot be asked. */
  check?: {
    run(wrongCount: number): Promise<OfflineCheckResult>;
    maxAttempts: number | null;
  };
  /** Aborted when the screen is left: from then on the item shows as waiting and a refusal is stored for the parcel. */
  left?: AbortSignal;
  mission?: MissionEnd;
};

export type Outcome =
  /**
   * Such an action (the arrival, the pickup or its failure, one of these parcels) already waits: nothing was added. `parcelIds`: the
   * parcels of the mission that wait.
   */
  | { kind: "waiting"; parcelIds: string[] }
  /** `deliveryOffered`: see `StoredFinished.deliveryOffered`. */
  | { kind: "done"; missionStatus: string; due: boolean; deliveryOffered?: false }
  /** No answer yet, the sending goes on behind. `due`: the last parcel of a mission with cash, AL12 is to be entered now. */
  | {
      kind: "kept";
      id: string;
      durable: boolean;
      last: boolean;
      due: boolean;
      /** Not durable only: what became of it, for a screen that stayed: "no room" must not outlive the proof. */
      later?: Promise<Outcome>;
    }
  /** Refused for good. `photos`: what was uploaded, so that the next event does not upload it again. */
  | ({ kind: "refused"; photos: QueuedPhoto[] } & (
      | { stage: "upload"; reason: Exclude<PhotoRefusal, "unavailable"> | "lost" }
      | { stage: "rejected"; reason: ProofRejectReason }
      | { stage: "refusal"; reason: ProofRefusal | MissionRefusal }
    ))
  | { kind: "wrong"; left: number | null }
  | { kind: "locked" }
  /** The code was not judged and the phone cannot check it: after a request with no network, or without any request. */
  | { kind: "cannotCheck" }
  | { kind: "held" }
  | { kind: "unavailable" }
  /** The item left the row without an answer for this screen: another tab took it. */
  | { kind: "gone" };

export type SenderSnapshot = {
  state: StoredState & {
    /** By `tryKey`, memory only: the server's `illegalMove` answers after a reload. */
    settled: Record<string, "handedOver" | "failed">;
    /** By mission, memory only: how far the server's answers took it, for a list read before them (`lib/mission-view.ts`). */
    moved: Record<string, "arrived" | "ended">;
  };
  /** The items a screen waits for: they do not show as waiting yet. */
  watched: ReadonlySet<string>;
  sending: boolean;
  /** #490: the last write of the row failed and something waits to be sent, so it lives in memory only. */
  unsaved: boolean;
  /** Counts the finished runs: the retry timer is armed again after each. */
  runs: number;
};

export type SenderDeps = { noteServerTime(iso: string): void; refresh(): Promise<void> };

/**
 * `offline` and `unavailable` end this mission's turn only: an upload that times out reads as `offline`, so it must not end the run.
 * `stop` is not an answer at all.
 */
type RunResult = "empty" | "stop" | "offline" | "unavailable";
type Sent = "next" | Exclude<RunResult, "empty">;

type Waiter = {
  resolve(outcome: Outcome): void;
  options: SubmitOptions;
  /** Undefined: the screen was told "kept, not stored" and stays; it is answered once there is more to say. */
  timer?: ReturnType<typeof setTimeout>;
  checking: boolean;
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

type Action = QueuedAction;

/** What an action takes up: its parcels, or a slot of its mission (`#`, never a parcel id). One waiting action per slot. */
const parcelsOf = (item: PendingAction | Action): string[] => {
  switch (item.kind) {
    case "proof":
      return [item.parcelId];
    case "failure":
      return item.failure.parcels.map((p) => p.parcelId);
    case "arrival":
      return ["#arrival"];
    default:
      // A pickup and a failed pickup exclude each other.
      return ["#pickup"];
  }
};
const pressedAt = (i: PendingAction | Action): string => {
  switch (i.kind) {
    case "proof":
      return i.request.occurredAt;
    case "failure":
    case "pickupFailure":
      return i.failure.occurredAt;
    default:
      return i.event.occurredAt;
  }
};
/** The same action with another time of press. */
function datedAt(item: Action, occurredAt: string): Action {
  switch (item.kind) {
    case "proof":
      return { ...item, request: { ...item.request, occurredAt } };
    case "arrival":
      return { ...item, event: { ...item.event, occurredAt } };
    case "pickup":
      return { ...item, event: { ...item.event, occurredAt } };
    case "failure":
      return { ...item, failure: { ...item.failure, occurredAt } };
    case "pickupFailure":
      return { ...item, failure: { ...item.failure, occurredAt } };
  }
}
const isCode = (item: QueueItem): boolean =>
  item.kind === "proof" && item.request.proof.kind === "code";

const filesOf = (items: QueueItem[]): Set<string> =>
  new Set(
    items.flatMap((i) =>
      photosOf(i)
        .filter((p) => p.photoId === null)
        .map((p) => p.file),
    ),
  );

/**
 * One mission's items in the order they are sent: its arrival first whatever the clock says (a phone clock set back must not send a
 * proof ahead of it), then by time of press, its cash always last (even when queued earlier).
 */
function chainOf(items: QueueItem[], missionId: string): QueueItem[] {
  const mine = items.filter((i) => i.missionId === missionId);
  return [
    ...mine
      .filter((i): i is Action => i.kind !== "cash")
      .sort(
        (a, b) =>
          Number(b.kind === "arrival") - Number(a.kind === "arrival") ||
          Date.parse(pressedAt(a)) - Date.parse(pressedAt(b)),
      ),
    ...mine.filter((i) => i.kind === "cash"),
  ];
}

export function parcelStateIn(
  state: SenderSnapshot["state"],
  missionId: string,
  parcelId: string,
  watched: ReadonlySet<string> = new Set(),
): ParcelState {
  const waiting = state.items.filter(
    (i): i is Action =>
      i.kind !== "cash" &&
      i.missionId === missionId &&
      !watched.has(itemId(i)) &&
      parcelsOf(i).includes(parcelId),
  );
  if (waiting.some((i) => i.kind === "proof")) return "pendingCheck";
  if (waiting.length > 0) return "pendingFailure";
  return state.settled[tryKey(missionId, parcelId)] ?? "inTransit";
}

const without = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

const STORED_REASONS: CashRefusal[] = [
  "notFinished",
  "notOpen",
  "alreadyEntered",
  "noCash",
  "reasonRequired",
];

export class DeliverySender {
  private state: SenderSnapshot["state"];
  private snapshot: SenderSnapshot;
  private listeners = new Set<() => void>();
  private deps: SenderDeps | null = null;
  private alive = true;
  /** A write failed: the memory is the base until one works again. */
  private dirty = false;
  /** The row as this tab last read or wrote it: what differs from it in the stored row was written by another tab. */
  private base: StoredState;
  /** While this tab cannot write: the new items of another tab, which sends them itself. */
  private foreign: QueueItem[] = [];
  private watched = new Map<string, AbortSignal | undefined>();
  private waiters = new Map<string, Waiter>();
  /** The images of the items, also here so that a phone whose photo store is full still sends. */
  private blobs = new Map<string, Blob>();
  private unstored = new Set<string>();
  /** By file, the release of the Web Lock that says "this tab holds that image in memory" (the store refused it). */
  private claims = new Map<string, () => void>();
  /** What an item still waits for before it can be sent: its images and position, or the phone's check of its code. */
  private preparing = new Map<string, Promise<void>>();
  private inFlight = new Set<string>();
  private tries = new Map<string, number>();
  /**
   * #582: by event id, the time it was sent with. A code whose answer was no use leaves the row, and its screen sends the same event
   * again: the server may hold it, so it leaves with that time.
   */
  private sentWith = new Map<string, string>();
  /** The events dated again with the server's time, until their next answer (`dateAgain`). */
  private redated = new Set<string>();
  /** By mission, when it was last tried (a counter: two tries can share a millisecond). */
  private lastTried = new Map<string, number>();
  private turn = 0;
  private chains = new Map<string, Promise<RunResult>>();
  private flushing: Promise<void> | null = null;
  private runs = 0;

  constructor(
    readonly driverId: string,
    /** #582: every time the server reads is its own time, as the phone keeps it. */
    private readonly clock: DriverClock = serverClock,
  ) {
    const loaded = loadQueue(driverId);
    // Written back: what a load forgets (a finished delivery whose cash is sent) must not come back with the next read.
    if (readItem(queueKey(driverId)) !== null) saveQueue(driverId, loaded);
    this.base = loaded;
    this.state = { ...loaded, settled: {}, moved: {} };
    this.snapshot = this.shot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): SenderSnapshot => this.snapshot;

  start(deps: SenderDeps): void {
    this.deps = deps;
    this.alive = true;
    window.addEventListener("storage", this.onStorage);
    this.sync();
    this.publish();
    void photoStore.sweep(
      this.driverId,
      (file) => this.blobs.has(file) || filesOf(this.state.items).has(file),
    );
  }

  /** No new request from now on; the answer of one already sent is still applied to this driver's row. No screen is told anything. */
  stop(): void {
    this.alive = false;
    window.removeEventListener("storage", this.onStorage);
    for (const waiter of this.waiters.values()) clearTimeout(waiter.timer);
    this.waiters.clear();
    this.watched.clear();
    this.publish();
  }

  isStuck(item: QueueItem): boolean {
    return (this.tries.get(itemId(item)) ?? 0) >= STUCK_TRIES;
  }

  /** Called at the press. Resolves with what became of the action; never, once the driver signed out. */
  submit(action: PendingAction, options: SubmitOptions = {}): Promise<Outcome> {
    this.sync();
    const parcelIds = parcelsOf(action);
    const waiting = [...this.state.items, ...this.foreign].flatMap((i) =>
      i.kind !== "cash" && i.missionId === action.missionId ? parcelsOf(i) : [],
    );
    if (waiting.some((id) => parcelIds.includes(id))) {
      // Another tab may have added them since the last look: the screen reads them from here.
      this.publish();
      return Promise.resolve({
        kind: "waiting",
        parcelIds: waiting.filter((id) => !id.startsWith("#")),
      });
    }
    const cash = options.mission?.cashMillimes;
    // Only what has images or a position to wait for is `saving`.
    const slow = action.kind !== "arrival" && action.kind !== "pickup";
    const made: Action = {
      ...action,
      ...(action.kind === "proof" && cash !== undefined ? { cashMillimes: cash } : {}),
      ...(action.kind === "proof" && this.someFailed(action.missionId, options.mission)
        ? { someFailed: true as const }
        : {}),
      queuedAt: pressedAt(action),
      ...(slow ? { saving: true } : {}),
    };
    const id = itemId(made);
    const before = this.sentWith.get(id);
    const item: Action =
      before === undefined ? made : { ...datedAt(made, before), queuedAt: before, sent: true };
    const at = pressedAt(item);
    const files = options.files ?? [];
    for (const file of files) this.blobs.set(file.id, file.blob);
    const outcome = this.watch(id, options);
    // #582: the server set the clock back since an earlier press of this mission, still waiting: it was dated ahead, and this one
    // would be refused behind it. It takes this time, so the two keep the order they were pressed in. Only a time still to come: a code
    // sent again keeps its first press, and what was pressed since then is right.
    const ahead =
      this.clock.certain() === "unknown" ? Infinity : Math.max(Date.parse(at), this.clock.nowMs());
    this.update((s) => {
      const items = s.items.map((i) =>
        i.kind !== "cash" &&
        i.missionId === action.missionId &&
        !i.sent &&
        Date.parse(pressedAt(i)) > ahead
          ? datedAt(i, at)
          : i,
      );
      let problems = s.problems;
      for (const parcelId of parcelIds)
        problems = without(problems, tryKey(action.missionId, parcelId));
      // AL15 lists the oldest first; a cash entry stays where it is (`chainOf` sends it last anyway).
      const later = items.findIndex(
        (i) => i.kind !== "cash" && Date.parse(pressedAt(i)) > Date.parse(at),
      );
      // Never ahead of an earlier action of its mission, whatever another mission's item dated ahead says.
      const behind = items.reduce(
        (last, i, index) =>
          i.kind !== "cash" &&
          i.missionId === action.missionId &&
          Date.parse(pressedAt(i)) <= Date.parse(at)
            ? index + 1
            : last,
        0,
      );
      const place = later === -1 ? items.length : Math.max(later, behind);
      return { ...s, problems, items: [...items.slice(0, place), item, ...items.slice(place)] };
    });
    if (slow) this.prepare(id, this.save(id, files, options.position));
    if (this.alive) void this.runChain(action.missionId);
    return outcome;
  }

  /** Waits again for an item that was kept: the button of a screen whose phone could not store it. */
  wait(id: string, options: SubmitOptions = {}): Promise<Outcome> {
    this.sync();
    const item = this.find(id);
    if (item === undefined) return Promise.resolve({ kind: "gone" });
    const outcome = this.watch(id, options);
    this.publish();
    if (this.alive) void this.runChain(item.missionId);
    return outcome;
  }

  queueCash(entry: CashEntryInput): void {
    this.sync();
    if (
      [...this.state.items, ...this.foreign].some(
        (i) => i.kind === "cash" && i.missionId === entry.missionId,
      )
    )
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
      queuedAt: new Date(this.clock.nowMs()).toISOString(),
    };
    this.update((s) => {
      const done = s.finished[entry.missionId];
      return {
        ...s,
        items: [...s.items, item],
        refused: without(s.refused, entry.missionId),
        finished:
          done === undefined
            ? s.finished
            : { ...s.finished, [entry.missionId]: { ...done, cashEntered: true } },
      };
    });
    if (this.alive) void this.runChain(entry.missionId);
  }

  /** The delivery ended. False when its cash is entered already: there is nothing more to ask. */
  finish(missionId: string, finished: FinishedDelivery): boolean {
    this.sync();
    if (this.state.finished[missionId]?.cashEntered) return false;
    this.update((s) => ({
      ...s,
      finished: {
        ...s.finished,
        [missionId]: {
          trackingCode: finished.trackingCode,
          at: finished.at,
          cashMillimes: finished.cashMillimes ?? null,
          kind: finished.kind ?? "delivery",
          cashEntered: false,
          ...(finished.deliveryOffered === false ? { deliveryOffered: false as const } : {}),
          ...(finished.failed === undefined ? {} : { failed: finished.failed }),
        },
      },
    }));
    return true;
  }

  /**
   * The server holds no cash for this finished mission: AL12 has nothing to enter, nothing is queued. Not while an action of either tab
   * waits: the mission may not be finished there yet.
   */
  noCash(missionId: string): void {
    const waits = [...this.state.items, ...this.foreign].some(
      (i) => i.kind !== "cash" && i.missionId === missionId,
    );
    if (waits) return;
    this.update((s) => {
      const done = s.finished[missionId];
      if (done === undefined) return s;
      return { ...s, finished: { ...s.finished, [missionId]: { ...done, cashEntered: true } } };
    });
  }

  dismissRefusedCash(missionId: string): void {
    this.update((s) => ({ ...s, refused: without(s.refused, missionId) }));
  }

  clearProblem(missionId: string, parcelId: string): void {
    this.update((s) => ({ ...s, problems: without(s.problems, tryKey(missionId, parcelId)) }));
  }

  /** Sends every pending item again: the triggers and the retry button. */
  async retry(): Promise<void> {
    this.sync();
    // Nothing to send, but a row that could not be written (a cash entered, a cash still due) is tried again too.
    const idle = this.flushing === null && this.chains.size === 0 && this.state.items.length === 0;
    if (idle && !this.dirty) return;
    await this.flush();
    if (this.alive) await this.deps?.refresh();
  }

  /** All chains one after the other, the one tried longest ago first (never tried before all), then the oldest. */
  flush(): Promise<void> {
    this.flushing ??= this.flushAll().finally(() => {
      this.flushing = null;
      this.publish();
    });
    this.publish();
    return this.flushing;
  }

  private async flushAll(): Promise<void> {
    // The row could not be written (no room): try again before sending, so that freed space heals it.
    if (this.dirty) {
      this.update((s) => s);
      this.settleGone();
    }
    const done = new Set<string>();
    // Read again each time: an action made meanwhile goes too.
    while (this.alive) {
      this.sync();
      const heads = [...new Set(this.state.items.map((i) => i.missionId))]
        .filter((id) => !done.has(id))
        .map((id) => chainOf(this.state.items, id)[0] as QueueItem)
        .sort(
          (a, b) =>
            (this.lastTried.get(a.missionId) ?? 0) - (this.lastTried.get(b.missionId) ?? 0) ||
            Date.parse(a.queuedAt) - Date.parse(b.queuedAt),
        );
      const next = heads[0];
      if (next === undefined) return;
      done.add(next.missionId);
      await this.runChain(next.missionId);
    }
  }

  /** At most one run per mission: a second call joins it. */
  private runChain(missionId: string): Promise<RunResult> {
    let run = this.chains.get(missionId);
    if (run === undefined) {
      run = this.drive(missionId);
      this.chains.set(missionId, run);
      this.publish();
    }
    return run;
  }

  private async drive(missionId: string): Promise<RunResult> {
    let result: RunResult;
    try {
      // An item added after the last look and before the lock was let go gets its own pass.
      do result = await this.locked(missionId);
      while (result === "empty" && this.alive && chainOf(this.state.items, missionId).length > 0);
    } catch {
      result = "stop";
    }
    // No await from here: an action made now must start a new run, not join this finished one.
    this.chains.delete(missionId);
    this.runs += 1;
    this.sync();
    this.settleGone();
    this.stopped(missionId, result);
    this.publish();
    return result;
  }

  /** One tab at a time per mission, where the browser can say so. */
  private async locked(missionId: string): Promise<RunResult> {
    await Promise.resolve();
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (!locks) return this.pass(missionId);
    return locks.request(
      `fg.driver.send.${this.driverId}.${missionId}`,
      { ifAvailable: true },
      async (lock) => (lock === null ? "stop" : this.pass(missionId)),
    );
  }

  /** Sends the chain's first item until there is none or one gets no usable answer. */
  private async pass(missionId: string): Promise<RunResult> {
    while (this.alive) {
      this.sync();
      const item = chainOf(this.state.items, missionId)[0];
      if (item === undefined) return "empty";
      // The other tab holds an earlier action of this mission, and sends it: the cash waits behind it, and everything behind an arrival.
      if (
        this.foreign.some(
          (i) =>
            i.missionId === missionId &&
            (item.kind === "cash" ? i.kind !== "cash" : i.kind === "arrival"),
        )
      )
        return "stop";
      const id = itemId(item);
      const before = this.preparing.get(id);
      if (before !== undefined) {
        await before;
        continue;
      }
      // Either side of now: a clock set back must not hold the chain for as long as it was set back.
      if (
        item.kind !== "cash" &&
        item.saving &&
        Math.abs(this.clock.nowMs() - Date.parse(item.queuedAt)) < SAVING_MS
      )
        return "stop";
      this.inFlight.add(id);
      this.lastTried.set(missionId, (this.turn += 1));
      let sent: Sent;
      try {
        sent = item.kind === "cash" ? await this.sendCash(item) : await this.sendAction(id);
      } finally {
        this.inFlight.delete(id);
      }
      // `offline` on a phone that says it has network: a send too slow to ever pass. Airplane mode does not count.
      const failed =
        sent === "unavailable" ||
        (sent === "offline" && typeof navigator !== "undefined" && navigator.onLine !== false);
      if (failed) this.tries.set(id, (this.tries.get(id) ?? 0) + 1);
      if (sent !== "next") return sent;
    }
    return "stop";
  }

  private async sendAction(id: string): Promise<Sent> {
    const uploaded = await this.upload(id);
    if (uploaded !== null) return uploaded;
    // #582: the phone's clock moved, the phone slept (during the upload too), or the app was reopened: the server is asked first, its
    // answer sets the clock. Without it nothing leaves, as a request that found no network: `clockUntrusted` is for good.
    if (this.clock.certain() === "no" && this.deps !== null) {
      // The first answer is enough, the rest of the read is not waited for.
      await Promise.race([this.clock.heard(), this.deps.refresh()]);
      if (!this.alive) return "stop";
      if (this.clock.certain() === "no") return "offline";
    }
    this.dateAhead(id);
    this.leaves(id);
    const item = this.find(id);
    if (item === undefined || item.kind === "cash") return "next";
    if (!this.alive) return "stop";
    switch (item.kind) {
      case "proof":
        return this.sendProof(item);
      case "failure":
        return this.sendFailure(item);
      default:
        return this.sendMove(item);
    }
  }

  /** Uploads what is not uploaded yet. Null: the item holds every photo id. */
  private async upload(id: string): Promise<Sent | null> {
    for (;;) {
      const item = this.find(id);
      if (item === undefined || item.kind === "cash") return "next";
      const entry = photosOf(item).find((p) => p.photoId === null);
      if (entry === undefined) return null;
      const blob = this.blobs.get(entry.file) ?? (await photoStore.get(entry.file));
      if (!this.alive) return "stop";
      if (blob === "unreadable") return "unavailable";
      if (blob === null) {
        // #490: another tab may hold the image in memory because its store refused it: that tab sends it, nothing is dropped here.
        if (await this.heldElsewhere(entry.file)) return "stop";
        if (!this.alive) return "stop";
        this.refused(item, { stage: "upload", reason: "lost" }, { kind: "photo", reason: "lost" });
        return "next";
      }
      let result: PhotoResult;
      try {
        result = await missionPort().uploadPhoto(item.missionId, blob, entry.key);
      } catch {
        return "unavailable";
      }
      if (!result.ok) {
        if (result.reason === "unavailable") return result.offline ? "offline" : "unavailable";
        this.refused(
          this.find(id) as Action,
          { stage: "upload", reason: result.reason },
          uploadProblem(result.reason),
        );
        return "next";
      }
      const { photoId } = result;
      const stored = this.update((s) => ({
        ...s,
        items: s.items.map((i) =>
          itemId(i) === id && "photos" in i && i.photos !== undefined
            ? { ...i, photos: i.photos.map((p) => (p.key === entry.key ? { ...p, photoId } : p)) }
            : i,
        ),
      }));
      // Removed only once the row no longer names it.
      if (stored && !filesOf(this.state.items).has(entry.file)) this.forget(entry.file);
    }
  }

  private async sendProof(item: QueuedProof): Promise<Sent> {
    const id = itemId(item);
    const key = tryKey(item.missionId, item.parcelId);
    let outcome: ProofOutcome;
    try {
      outcome = await missionPort().submitProof(item.missionId, item.parcelId, {
        ...item.request,
        proof: withPhotoIds(item.request.proof, item.photos),
        clientSentAt: new Date(this.clock.nowMs()).toISOString(),
      });
    } catch {
      return this.noAnswer(item, "unavailable");
    }
    if (this.alive) this.deps?.noteServerTime(outcome.serverNow);
    if (!outcome.ok && (outcome.reason === "offline" || outcome.reason === "unavailable"))
      return this.noAnswer(item, outcome.reason);
    const sent = item.request.proof.kind === "code" ? item.request.proof.offlineFailedAttempts : 0;
    const gate =
      (!outcome.ok && outcome.reason === "agentRequired") ||
      (outcome.ok && outcome.status === "rejected" && outcome.reason === "codeInvalid");
    const processed = proofProcessed(outcome);
    // The server processed the event (200, 422 codeInvalid or agentRequired): it counted these wrongs.
    const counted = (s: SenderSnapshot["state"]): SenderSnapshot["state"] => ({
      ...s,
      wrong: processed ? { ...s.wrong, [key]: Math.max(0, (s.wrong[key] ?? 0) - sent) } : s.wrong,
      locked: gate ? { ...s.locked, [key]: true } : s.locked,
    });
    if (outcome.ok && outcome.status === "verified") {
      this.verified(item, outcome.missionStatus, counted);
    } else if (outcome.ok) {
      const reason = outcome.reason ?? "stateChanged";
      this.refused(item, { stage: "rejected", reason }, { kind: "rejected", reason }, counted);
    } else {
      const problem: ParcelProblem = { kind: "refusal", reason: outcome.reason };
      // The code screen words these two itself.
      const told: Outcome | undefined = !isCode(item)
        ? undefined
        : outcome.reason === "codeInvalid"
          ? { kind: "wrong", left: outcome.attemptsLeft ?? null }
          : outcome.reason === "agentRequired"
            ? { kind: "locked" }
            : undefined;
      this.refused(item, { stage: "refusal", reason: outcome.reason }, problem, counted, told);
    }
    this.tries.delete(id);
    return "next";
  }

  /** A proof with no usable answer stays. A code on `unavailable` with its screen there leaves: the screen sends it again. */
  private noAnswer(item: QueuedProof, reason: "offline" | "unavailable"): Sent {
    const id = itemId(item);
    if (reason === "unavailable" && isCode(item) && this.attached(id)) {
      this.remove(item);
      this.settle(id, { kind: "unavailable" });
    }
    return reason;
  }

  private verified(
    item: QueuedProof,
    missionStatus: string,
    also: (s: SenderSnapshot["state"]) => SenderSnapshot["state"],
  ): void {
    const id = itemId(item);
    const key = tryKey(item.missionId, item.parcelId);
    const waiter = this.waiters.get(id);
    const done = missionStatus === "finished";
    let due = false;
    this.remove(item, (s) => {
      const next = also({
        ...s,
        problems: without(s.problems, key),
        settled: { ...s.settled, [key]: "handedOver" },
      });
      if (!done) return next;
      const end = this.ended(next, item, waiter);
      due = end.due;
      return end.state;
    });
    this.settle(id, { kind: "done", missionStatus, due });
    this.changed();
  }

  /**
   * The end of a mission whose last proof or pickup the server took, in the row: what AL12 and AL13 read. `due`: the screen that waits
   * goes to AL12.
   */
  private ended(
    state: SenderSnapshot["state"],
    item: QueuedProof | QueuedPickup,
    waiter: Waiter | undefined,
  ): { state: SenderSnapshot["state"]; due: boolean } {
    const known = state.finished[item.missionId];
    // The driver may have entered the cash behind this action already (AL12 right after it was kept): that row stays.
    if ((waiter === undefined && known !== undefined) || known?.cashEntered)
      return { state, due: false };
    // AL12 asks for the cash when a screen waits, or when the item holds the mission's cash (#490: this may be another tab). With
    // neither, the server's "collected as expected" (0052) stands.
    const cashMillimes = waiter?.options.mission?.cashMillimes ?? item.cashMillimes ?? null;
    const failed =
      item.kind === "proof" &&
      (item.someFailed === true || this.someFailed(item.missionId, waiter?.options.mission, state));
    return {
      due: waiter !== undefined,
      state: {
        ...state,
        finished: {
          ...state.finished,
          [item.missionId]: {
            trackingCode: item.trackingCode,
            at: pressedAt(item),
            cashMillimes,
            kind: item.kind === "pickup" ? "pickup" : "delivery",
            cashEntered: waiter === undefined && cashMillimes === null,
            ...(failed ? { failed: "some" as const } : {}),
          },
        },
      },
    };
  }

  /** The arrival, the pickup or its failure. */
  private async sendMove(item: QueuedArrival | QueuedPickup | QueuedPickupFailure): Promise<Sent> {
    let result: MissionResult;
    try {
      const port = missionPort();
      result = await (item.kind === "arrival"
        ? port.arrived(item.missionId, item.event)
        : item.kind === "pickup"
          ? port.pickedUp(item.missionId, item.event)
          : port.pickupFailed(item.missionId, {
              ...item.failure,
              photoId: serverId(item.photos, item.failure.photoId),
            }));
    } catch {
      return "unavailable";
    }
    if (this.alive) this.deps?.noteServerTime(result.serverNow);
    if (!result.ok && (result.reason === "offline" || result.reason === "unavailable"))
      return result.reason;
    const id = itemId(item);
    const again =
      !result.ok && result.reason === "invalidTime" ? this.dateAgain(item, result.serverNow) : null;
    if (again !== null) return again;
    this.redated.delete(id);
    this.tries.delete(id);
    // The id is ours alone: the server took this event with the time another tab gave it (`dateAgain`, a row that could not be written).
    const taken = !result.ok && result.reason === "eventReused";
    if (!result.ok && !taken) {
      this.refused(
        item,
        { stage: "refusal", reason: result.reason },
        { kind: "refusal", reason: result.reason },
      );
      return "next";
    }
    const waiter = this.waiters.get(id);
    const attached = this.attached(id);
    const offered = result.ok ? result.deliveryOffered : undefined;
    const slot = tryKey(item.missionId, parcelsOf(item)[0] as string);
    let due = false;
    this.remove(item, (s) => {
      // An arrival answered after the end of the mission (another tab) takes nothing back.
      const step = item.kind === "arrival" ? (s.moved[item.missionId] ?? "arrived") : "ended";
      let next: SenderSnapshot["state"] = {
        ...s,
        problems: without(s.problems, slot),
        moved: { ...s.moved, [item.missionId]: step },
      };
      if (item.kind !== "pickup") return next;
      if (item.cashMillimes !== null) {
        const end = this.ended(next, item, waiter);
        due = end.due;
        next = end.state;
      }
      if (offered !== false) return next;
      // R304: the driver keeps the parcels. On the row AL12 reads while its cash is still to enter; else the screen says it, and
      // with no screen it waits on AL15.
      const row = next.finished[item.missionId];
      if (row !== undefined && !row.cashEntered && row.cashMillimes !== null)
        return {
          ...next,
          finished: { ...next.finished, [item.missionId]: { ...row, deliveryOffered: false } },
        };
      return attached
        ? next
        : withProblem(next, item, { kind: "notice", reason: "deliveryNotOffered" });
    });
    this.settle(id, {
      kind: "done",
      missionStatus: result.ok
        ? result.mission.status
        : item.kind === "arrival"
          ? "arrived"
          : "finished",
      due,
      ...(offered === false ? { deliveryOffered: false as const } : {}),
    });
    this.changed();
    return "next";
  }

  /**
   * An event refused only for its time: the phone's clock was wrong at the press (before the acceptance, or over 5 minutes ahead). Final,
   * it would take the proofs, the photos and the cash behind it. The server wrote nothing, so the same event id leaves again at once with
   * another time. PROVISIONAL (lead; the cahier is silent): an arrival takes the earliest press behind it that can fit (a proof dated
   * before its arrival is refused), everything else the server's time. Refused again with the server's time: that time was not
   * known yet, the event stays for the next try. Null: an arrival dated before the acceptance with nothing behind it is refused and the
   * driver presses again; dated now, it would have the next proofs of the slow clock refused.
   */
  private dateAgain(
    item: QueuedArrival | QueuedPickup | QueuedPickupFailure,
    serverNow: string,
  ): Sent | null {
    const id = itemId(item);
    if (this.redated.delete(id)) return "unavailable";
    // What the other tab added during the request counts too.
    this.sync();
    const behind = chainOf([...this.state.items, ...this.foreign], item.missionId).filter(
      (i): i is Action => i.kind !== "cash" && itemId(i) !== id,
    );
    const [pressed, now] = [Date.parse(pressedAt(item)), Date.parse(serverNow)];
    let occurredAt = serverNow;
    if (item.kind === "arrival") {
      if (behind.length === 0 && pressed <= now) return null;
      // Each refusal moves on to the next press, so that a proof itself dated before the acceptance does not take the others with it.
      const next = behind.map(pressedAt).find((at) => {
        const time = Date.parse(at);
        return time <= now && (time > pressed || pressed > now);
      });
      if (next !== undefined) occurredAt = next;
    }
    if (occurredAt === serverNow) this.redated.add(id);
    this.date(id, occurredAt);
    return "next";
  }

  /**
   * #582: the phone's clock was set forward without network, so the press is dated ahead of the server, which would refuse it and write
   * nothing: the event id is free for another time. An item that was sent once keeps its time: the server may have taken it and the
   * answer been lost, and an event is replayed by id and time.
   */
  private dateAhead(id: string): void {
    const item = this.find(id);
    if (item === undefined || item.kind === "cash" || item.sent) return;
    if (this.clock.certain() !== "yes") return;
    if (Date.parse(pressedAt(item)) <= this.clock.nowMs() + AHEAD_MAX_MS) return;
    let time = this.clock.press();
    // An arrival goes first whatever its time: it must not be dated after what is behind it.
    if (item.kind === "arrival")
      for (const other of chainOf([...this.state.items, ...this.foreign], item.missionId))
        if (other.kind !== "cash" && Date.parse(pressedAt(other)) < Date.parse(time))
          time = pressedAt(other);
    this.date(id, time);
  }

  /** In the row before the request, so that a killed app and the other tab know it too. */
  private leaves(id: string): void {
    const item = this.find(id);
    if (item === undefined || item.kind === "cash" || item.sent) return;
    this.clock.leaves(pressedAt(item));
    this.sentWith.set(id, pressedAt(item));
    this.update((s) => ({
      ...s,
      items: s.items.map((i) => (itemId(i) === id ? { ...i, sent: true } : i)),
    }));
  }

  /** Gives a waiting action another time, in the row. */
  private date(id: string, occurredAt: string): void {
    this.update((s) => ({
      ...s,
      items: s.items.map((i) =>
        i.kind !== "cash" && itemId(i) === id ? datedAt(i, occurredAt) : i,
      ),
    }));
  }

  private async sendFailure(item: QueuedFailure): Promise<Sent> {
    let result: MissionResult;
    try {
      result = await missionPort().deliveryFailed(
        item.missionId,
        withFailurePhotoIds(item.failure, item.photos),
      );
    } catch {
      return "unavailable";
    }
    if (this.alive) this.deps?.noteServerTime(result.serverNow);
    if (!result.ok && (result.reason === "offline" || result.reason === "unavailable"))
      return result.reason;
    const id = itemId(item);
    this.tries.delete(id);
    if (!result.ok) {
      this.refused(
        item,
        { stage: "refusal", reason: result.reason },
        { kind: "refusal", reason: result.reason },
      );
      return "next";
    }
    const { mission } = result;
    // The last parcel failed after one was handed over: the server recorded the cash of that one, AL12 asks for it.
    const cash =
      mission.status === "finished" && mission.items.some((i) => i.outcome === "delivered")
        ? mission.cashMillimes
        : null;
    let due = false;
    this.remove(item, (s) => {
      const wrong = { ...s.wrong };
      const settled = { ...s.settled };
      let problems = s.problems;
      for (const p of item.failure.parcels) {
        const key = tryKey(item.missionId, p.parcelId);
        wrong[key] = Math.max(0, (wrong[key] ?? 0) - p.offlineFailedAttempts);
        settled[key] = "failed";
        problems = without(problems, key);
      }
      const next = { ...s, wrong, settled, problems };
      if (cash === null || s.finished[item.missionId]?.cashEntered) return next;
      due = true;
      const done: StoredFinished = {
        trackingCode: item.trackingCode,
        at: pressedAt(item),
        cashMillimes: cash,
        kind: "delivery",
        cashEntered: false,
        failed: "last",
      };
      return { ...next, finished: { ...next.finished, [item.missionId]: done } };
    });
    this.settle(id, { kind: "done", missionStatus: mission.status, due });
    this.changed();
    return "next";
  }

  /** Sends one cash entry with its key. Final answers drop it (a replay or a refusal gets the same answer again). */
  private async sendCash(item: QueuedCash): Promise<Sent> {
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
      return "unavailable";
    }
    if (!result.ok && (result.reason === "offline" || result.reason === "unavailable"))
      return result.reason;
    const refusal = result.ok ? null : result.reason;
    this.tries.delete(itemId(item));
    this.update((s) => ({
      ...s,
      items: s.items.filter((i) => itemId(i) !== itemId(item)),
      // notFinished: the mission is not finished, so the AL12 row must not send the driver to AL13.
      finished: refusal === "notFinished" ? without(s.finished, item.missionId) : s.finished,
      // Refused for good: kept for AL15 with the reason, never dropped without a word.
      refused:
        refusal === null
          ? without(s.refused, item.missionId)
          : {
              ...s.refused,
              [item.missionId]: {
                missionId: item.missionId,
                trackingCode: item.trackingCode,
                collectedMillimes: item.collectedMillimes,
                expectedMillimes: item.expectedMillimes,
                reason: STORED_REASONS.includes(refusal)
                  ? (refusal as StoredRefusedCash["reason"])
                  : "other",
                at: new Date(this.clock.nowMs()).toISOString(),
              },
            },
    }));
    this.changed();
    return "next";
  }

  /**
   * Drops an action refused for good. Its screen says why when it is there, otherwise each parcel does (AL09, AL15). What counted on
   * it (AL12, a cash entry behind it) is taken back.
   */
  private refused(
    item: Action,
    why: Extract<Outcome, { kind: "refused" }> extends infer R
      ? R extends { stage: string; reason: unknown }
        ? Pick<R, "stage" | "reason">
        : never
      : never,
    problem: ParcelProblem,
    also: (s: SenderSnapshot["state"]) => SenderSnapshot["state"] = (s) => s,
    told?: Outcome,
  ): void {
    const id = itemId(item);
    const attached = this.attached(id);
    this.remove(item, (s) => {
      const next = also(attached ? s : withProblem(s, item, problem));
      // A refused arrival or failed pickup takes nothing with it: the server judges what is behind.
      if (item.kind === "arrival" || item.kind === "pickupFailure") return next;
      // The mission did not finish: the AL12 row has nothing to enter. A cash entry queued behind this item is withdrawn on
      // purpose, into `refused` (not silently removed): the server would only answer 409 notFinished.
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
                  at: new Date(this.clock.nowMs()).toISOString(),
                },
              }
            : next.refused,
        finished: without(next.finished, item.missionId),
      };
    });
    this.tries.delete(id);
    this.settle(id, told ?? ({ kind: "refused", photos: photosOf(item), ...why } as Outcome));
    this.changed();
  }

  /** Takes the item out of the row, then its files: a reload must never find an item without its photos. */
  private remove(
    item: Action,
    also: (s: SenderSnapshot["state"]) => SenderSnapshot["state"] = (s) => s,
  ): void {
    const stored = this.update((s) =>
      also({ ...s, items: s.items.filter((i) => itemId(i) !== itemId(item)) }),
    );
    for (const photo of photosOf(item)) {
      this.blobs.delete(photo.file);
      this.unstored.delete(photo.file);
      this.release(photo.file);
      if (stored) void photoStore.remove(photo.file);
    }
  }

  private forget(file: string): void {
    this.blobs.delete(file);
    this.unstored.delete(file);
    this.release(file);
    void photoStore.remove(file);
  }

  private photoLock(file: string): string {
    return `fg.driver.photo.${this.driverId}.${file}`;
  }

  /** Resolves once the lock is held (at once without Web Locks). Held until `release`; a stop keeps the image, so it keeps the lock. */
  private claim(file: string): Promise<void> {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (!locks || this.claims.has(file)) return Promise.resolve();
    return new Promise((held) => {
      void locks
        .request(
          this.photoLock(file),
          () =>
            new Promise<void>((release) => {
              this.claims.set(file, release);
              held();
            }),
        )
        .catch(() => held());
    });
  }

  private release(file: string): void {
    this.claims.get(file)?.();
    this.claims.delete(file);
  }

  /** Only another tab counts: this one has the image of its own claims in memory. */
  private async heldElsewhere(file: string): Promise<boolean> {
    if (this.claims.has(file)) return false;
    try {
      const { held } = await navigator.locks.query();
      return held?.some((lock) => lock.name === this.photoLock(file)) ?? false;
    } catch {
      // No Web Locks: the file is taken as gone.
      return false;
    }
  }

  /** Tests only, through `resetSenders`: a closed tab loses its locks. */
  releaseAll(): void {
    for (const file of [...this.claims.keys()]) this.release(file);
  }

  /** A run ended: the screens still waiting on this mission get their answer, without one from the server. */
  private stopped(missionId: string, result: RunResult): void {
    const chain = chainOf(this.state.items, missionId);
    for (const [index, item] of chain.entries()) {
      const id = itemId(item);
      const waiter = this.waiters.get(id);
      if (waiter === undefined) continue;
      // R402: the phone judges a code only for lack of a network or of a request, never for a server that answered badly.
      const answeredBadly = index === 0 && result === "unavailable";
      if (isCode(item) && waiter.options.check !== undefined && !answeredBadly)
        // An arrival ahead of it found no network: that is the code's case too, it is not a delivery that goes first.
        this.checkCode(
          id,
          result === "offline" && chain.slice(0, index).every((i) => i.kind === "arrival"),
        );
      else this.keepWhenStored(id);
    }
  }

  /** Only once stored (or not) can the screen be told whether the phone keeps it. The photo store has its own time limit. */
  private keepWhenStored(id: string): void {
    const storing = this.preparing.get(id);
    if (storing === undefined) this.keep(id);
    else void storing.then(() => this.keep(id));
  }

  private settleGone(): void {
    for (const id of [...this.waiters.keys()])
      if (this.find(id) === undefined) this.settle(id, { kind: "gone" });
  }

  /** R402: the phone judges a code the server could not. `tried`: a request left and found no network. */
  private checkCode(id: string, tried: boolean): void {
    const waiter = this.waiters.get(id);
    if (waiter === undefined || waiter.checking) return;
    const { check } = waiter.options;
    if (check === undefined) return;
    waiter.checking = true;
    const before = this.preparing.get(id);
    this.prepare(
      id,
      (async () => {
        await before;
        this.sync();
        const item = this.find(id);
        if (item === undefined) return this.settle(id, { kind: "gone" });
        if (item.kind !== "proof") return;
        const key = tryKey(item.missionId, item.parcelId);
        const { result } = await check
          .run(this.state.wrong[key] ?? 0)
          .catch((): OfflineCheckResult => ({ result: "none" }));
        if (this.waiters.get(id) !== waiter) return;
        // Another tab sent it during the check: the server judged it, nothing is counted here.
        this.sync();
        if (this.find(id) === undefined) return this.settle(id, { kind: "gone" });
        if (result === "match") {
          this.update((s) => ({
            ...s,
            items: s.items.map((i) =>
              itemId(i) === id && i.kind === "proof" && i.request.proof.kind === "code"
                ? {
                    ...i,
                    request: { ...i.request, proof: { ...i.request.proof, checkedOffline: true } },
                  }
                : i,
            ),
          }));
          return this.keep(id);
        }
        const attached = this.attached(id);
        // Nobody to tell that it cannot be checked: it stays and the server judges it later.
        if (!attached && (result === "expired" || result === "none")) return this.keep(id);
        let outcome: Outcome = tried ? { kind: "cannotCheck" } : { kind: "held" };
        let lock = result === "locked";
        const count = (this.state.wrong[key] ?? 0) + 1;
        if (result === "wrong") {
          const max = check.maxAttempts ?? count;
          lock = count >= max;
          outcome = { kind: "wrong", left: max - count };
        }
        if (lock) outcome = { kind: "locked" };
        this.remove(item, (s) => {
          const next = {
            ...s,
            wrong: result === "wrong" ? { ...s.wrong, [key]: count } : s.wrong,
            locked: lock ? { ...s.locked, [key]: true as const } : s.locked,
          };
          return attached || (result !== "wrong" && !lock)
            ? next
            : withProblem(next, item, {
                kind: "refusal",
                reason: lock ? "agentRequired" : "codeInvalid",
              });
        });
        this.settle(id, outcome);
      })(),
    );
  }

  /** The answer did not come: the action is kept and shows as waiting. */
  private keep(id: string): void {
    const waiter = this.waiters.get(id);
    const item = this.find(id);
    if (waiter === undefined || item === undefined || item.kind === "cash") return;
    const own = parcelsOf(item);
    const { mission } = waiter.options;
    // A pickup or its failure ends the mission. For a delivery, as the phone knows it now, not at the press.
    const last =
      item.kind === "pickup" ||
      item.kind === "pickupFailure" ||
      (mission !== undefined &&
        mission.parcelIds.every(
          (p) => own.includes(p) || parcelStateIn(this.state, item.missionId, p) !== "inTransit",
        ));
    const photos = photosOf(item);
    const durable =
      !this.dirty && photos.every((p) => p.photoId !== null || !this.unstored.has(p.file));
    // Without images the screen never stays: the shell warns that nothing is stored (`UnsavedWarning`).
    const leaves = durable || photos.length === 0;
    let due = false;
    // LIV-08: the cash of the last parcel, or of the pickup, is in the driver's hands now; its entry waits behind the action. A screen
    // whose phone could not keep its photos stays instead.
    const cash =
      item.kind === "pickup"
        ? item.cashMillimes
        : item.kind === "proof" && last
          ? (mission?.cashMillimes ?? null)
          : null;
    if (cash !== null && leaves)
      due = this.finish(item.missionId, {
        trackingCode: item.trackingCode,
        at: pressedAt(item),
        cashMillimes: cash,
        kind: item.kind === "pickup" ? "pickup" : "delivery",
        ...(item.kind === "proof" && this.someFailed(item.missionId, mission)
          ? { failed: "some" as const }
          : {}),
      });
    const kept = { kind: "kept" as const, id, durable, last, due };
    if (leaves) return this.settle(id, kept);
    // This screen stays and was told already.
    if (waiter.timer === undefined) return;
    let resolve: Waiter["resolve"] = () => {};
    const later = new Promise<Outcome>((done) => (resolve = done));
    this.settle(id, { ...kept, later }, true);
    this.waiters.set(id, { resolve, options: waiter.options, checking: false });
  }

  /** Did a parcel of this mission fail: an answer, a waiting failure of either tab, or the mission as the screen read it. */
  private someFailed(
    missionId: string,
    mission: MissionEnd | undefined,
    state: SenderSnapshot["state"] = this.state,
  ): boolean {
    return (
      mission?.someFailed === true ||
      Object.entries(state.settled).some(
        ([key, settled]) => settled === "failed" && key.startsWith(`${missionId}:`),
      ) ||
      [...state.items, ...this.foreign].some(
        (i) => i.kind === "failure" && i.missionId === missionId,
      )
    );
  }

  private watch(id: string, options: SubmitOptions): Promise<Outcome> {
    // Signed out while the screen prepared the action: it is kept, and nobody is told anything.
    if (!this.alive) return new Promise<Outcome>(() => {});
    this.watched.set(id, options.left);
    options.left?.addEventListener("abort", () => this.publish(), { once: true });
    return new Promise<Outcome>((resolve) => {
      const timer = setTimeout(() => this.late(id), DRAIN_CAP_MS);
      this.waiters.set(id, { resolve, options, timer, checking: false });
    });
  }

  /** 15 s passed. A code already sent waits for its answer (the request has its own time limit). */
  private late(id: string): void {
    const item = this.find(id);
    if (item === undefined) return;
    if (!isCode(item) || this.waiters.get(id)?.options.check === undefined) this.keepWhenStored(id);
    else if (!this.inFlight.has(id)) this.checkCode(id, false);
  }

  private settle(id: string, outcome: Outcome, stayWatched = false): void {
    const waiter = this.waiters.get(id);
    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      this.waiters.delete(id);
    }
    if (!stayWatched) this.watched.delete(id);
    this.publish();
    waiter?.resolve(outcome);
  }

  /** A screen is there to say what happened. */
  private attached(id: string): boolean {
    const waiter = this.waiters.get(id);
    return waiter !== undefined && !waiter.options.left?.aborted;
  }

  /** A final answer changed something on the server. */
  private changed(): void {
    if (this.alive) void this.deps?.refresh();
  }

  private prepare(id: string, work: Promise<void>): void {
    const done: Promise<void> = work
      .catch(() => {})
      .then(() => {
        if (this.preparing.get(id) === done) this.preparing.delete(id);
      });
    this.preparing.set(id, done);
  }

  private async save(
    id: string,
    files: PhotoFile[],
    position: Promise<ProofPosition | null> | undefined,
  ): Promise<void> {
    const read = position?.catch(() => null);
    for (const file of files) {
      if (await photoStore.put(this.driverId, file.id, file.blob)) continue;
      this.unstored.add(file.id);
      // Held before the item stops being `saving`, which is what keeps another tab off it until then.
      await this.claim(file.id);
      if (!this.blobs.has(file.id)) this.release(file.id);
    }
    const here = (await read) ?? null;
    this.update((s) => ({
      ...s,
      items: s.items.map((i): QueueItem => {
        if (itemId(i) !== id || i.kind === "cash") return i;
        const item = { ...i };
        delete item.saving;
        if (here === null) return item;
        if (item.kind === "proof") return { ...item, request: { ...item.request, position: here } };
        return item.kind === "failure"
          ? { ...item, failure: { ...item.failure, position: here } }
          : item;
      }),
    }));
  }

  private find(id: string): QueueItem | undefined {
    return this.state.items.find((i) => itemId(i) === id);
  }

  private onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== queueKey(this.driverId)) return;
    this.sync();
    this.settleGone();
    this.publish();
  };

  /** Reads the row again: another tab may have written it. While a write failed the memory is the base, with what the other tab changed. */
  private sync(): void {
    const stored = loadQueue(this.driverId, { keepDone: true });
    this.foreign = [];
    if (!this.dirty) {
      this.base = stored;
      this.state = { ...stored, ...this.memory() };
      return;
    }
    // No row, or a damaged one (`loadQueue` answers this very object): that says nothing about what waits here.
    if (stored === EMPTY_STORED) {
      this.base = EMPTY_STORED;
      return;
    }
    const { row, added } = mergeRows(this.base, this.state, stored);
    this.foreign = added;
    this.state = { ...row, ...this.memory() };
    // What was taken over is no change of this tab: the next read compares with this one. `added` is not taken over.
    this.base = { ...stored, items: stored.items.filter((i) => !added.includes(i)) };
  }

  /** What the row does not hold. */
  private memory(): Pick<SenderSnapshot["state"], "settled" | "moved"> {
    return { settled: this.state.settled, moved: this.state.moved };
  }

  /** Read, change and write in one synchronous step, so that two tabs do not overwrite each other. False: not written. */
  private update(change: (s: SenderSnapshot["state"]) => SenderSnapshot["state"]): boolean {
    this.sync();
    this.state = change(this.state);
    const { items, refused, wrong, locked, finished, problems } = this.state;
    const next = { items: [...items, ...this.foreign], refused, wrong, locked, finished, problems };
    this.dirty = !saveQueue(this.driverId, next);
    if (!this.dirty) {
      this.base = next;
      this.state = { ...next, ...this.memory() };
      this.foreign = [];
    }
    this.publish();
    return !this.dirty;
  }

  private shot(): SenderSnapshot {
    return {
      state: this.state,
      watched: new Set([...this.watched].filter(([, left]) => !left?.aborted).map(([id]) => id)),
      sending: this.flushing !== null || this.chains.size > 0,
      unsaved: this.dirty && this.state.items.length > 0,
      runs: this.runs,
    };
  }

  private publish(): void {
    this.snapshot = this.shot();
    for (const listener of [...this.listeners]) listener();
  }
}

function withProblem(
  s: SenderSnapshot["state"],
  item: Action,
  problem: ParcelProblem,
): SenderSnapshot["state"] {
  let problems = s.problems;
  for (const parcelId of parcelsOf(item))
    problems = {
      ...problems,
      [tryKey(item.missionId, parcelId)]: {
        missionId: item.missionId,
        parcelId,
        trackingCode: item.trackingCode,
        action: item.kind,
        ...(item.kind === "proof" ? { proof: item.request.proof.kind } : {}),
        problem,
      },
    };
  return { ...s, problems };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Key by key: what the other tab changed since `base`, else what this one has. `both` settles a key the two changed. */
function mergeKeys<T>(
  base: Record<string, T>,
  mine: Record<string, T>,
  theirs: Record<string, T>,
  both: (mine: T | undefined, theirs: T | undefined) => T | undefined = (m) => m,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const [was, here, there] = [base[key], mine[key], theirs[key]];
    const value = same(there, was) ? here : same(here, was) ? there : both(here, there);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** An item both tabs hold: the other tab's when only it changed. Changed on both sides: this one's, with every photo id either has. */
function mergeItem(before: QueueItem, mine: QueueItem, theirs: QueueItem): QueueItem {
  if (same(mine, before)) return theirs;
  if (!("photos" in mine) || mine.photos === undefined) return mine;
  const photos = mine.photos.map((p) =>
    p.photoId === null ? (photosOf(theirs).find((x) => x.key === p.key) ?? p) : p,
  );
  return { ...mine, photos };
}

/**
 * #490: writes of this tab failed while another tab went on writing (`theirs`). An item the other tab took out had its answer there.
 * `added`: its new items, apart, because it sends them itself while this tab cannot write.
 */
function mergeRows(
  base: StoredState,
  mine: StoredState,
  theirs: StoredState,
): { row: StoredState; added: QueueItem[] } {
  const find = (items: QueueItem[], id: string) => items.find((i) => itemId(i) === id);
  return {
    row: {
      items: mine.items.flatMap((i) => {
        const before = find(base.items, itemId(i));
        const stored = find(theirs.items, itemId(i));
        if (before === undefined) return [i];
        return stored === undefined ? [] : [mergeItem(before, i, stored)];
      }),
      refused: mergeKeys(base.refused, mine.refused, theirs.refused),
      problems: mergeKeys(base.problems, mine.problems, theirs.problems),
      wrong: mergeKeys(base.wrong, mine.wrong, theirs.wrong, (a, b) => Math.max(a ?? 0, b ?? 0)),
      locked: mergeKeys(base.locked, mine.locked, theirs.locked, (a, b) => a ?? b),
      // A cash entered in the other tab is not asked again.
      finished: mergeKeys(base.finished, mine.finished, theirs.finished, (a, b) =>
        b?.cashEntered ? b : a,
      ),
    },
    added: theirs.items.filter(
      (i) =>
        find(base.items, itemId(i)) === undefined &&
        find(mine.items, itemId(i)) === undefined &&
        // One cash entry per mission: the one typed here goes.
        !(
          i.kind === "cash" &&
          mine.items.some((m) => m.kind === "cash" && m.missionId === i.missionId)
        ),
    ),
  };
}

const senders = new Map<string, DeliverySender>();

export function senderFor(driverId: string): DeliverySender {
  let sender = senders.get(driverId);
  if (sender === undefined) senders.set(driverId, (sender = new DeliverySender(driverId)));
  return sender;
}

/** Tests only: the app starting again (a reload forgets everything but the stored row and files). */
export function resetSenders(): void {
  for (const sender of senders.values()) {
    sender.stop();
    sender.releaseAll();
  }
  senders.clear();
}
