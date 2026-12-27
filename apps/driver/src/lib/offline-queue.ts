import type {
  DeliveryFailure,
  MissionRefusal,
  PickupFailure,
  ProofRefusal,
  ProofRejectReason,
  ProofRequest,
} from "@/lib/data";
import { readItem, writeItem } from "./storage";

/**
 * LIV-10: what the phone keeps until the server has the answer, in localStorage, one row per driver (`fg.driver.queue.<driverId>`).
 * A list of actions (arrivals, parcel proofs, pickups, failed pickups and deliveries, mission cash entries), sent as one chain per mission
 * (`lib/delivery-sender.ts`), each with its own event id or idempotency key kept in the item, so a resend is a replay. Also the wrong codes counted offline, the parcels sent to an agent (R401), the finished
 * deliveries that wait for their cash entry (AL12) and why an action sent later was refused. Photo bytes are not here: they are in
 * IndexedDB (`lib/photo-store.ts`), an item only names them.
 *
 * RULING (LIV-10, R402): a queued proof keeps the recipient code on the device until it is sent; the server rechecks it. It is removed
 * when the item is dropped, never logged, and it is the one allowed exception to "no code in storage". Salt and offline check are never stored here (#612: the Keystore copy of the missions holds them).
 * Anything damaged reads as missing and never throws.
 */
export const QUEUE_KEY_PREFIX = "fg.driver.queue.";
export const queueKey = (driverId: string) => `${QUEUE_KEY_PREFIX}${driverId}`;

export type MissionCashReasonCode = "paidLess" | "paidMore" | "noChange" | "other";

/**
 * One image of a queued proof or failed delivery. Until it is uploaded, the request holds `key` where the server's photo id goes.
 * `key` is the Idempotency-Key of the upload, `file` the id in the photo store (two parcels of a failed delivery share it).
 */
export type QueuedPhoto = { key: string; file: string; bytes: number; photoId: string | null };

export type QueuedProof = {
  kind: "proof";
  missionId: string;
  parcelId: string;
  trackingCode: string;
  /** The request as built at the capture; `clientSentAt` is made again at every send. */
  request: ProofRequest;
  photos?: QueuedPhoto[];
  /**
   * LIV-08, #490: the cash the mission collects (null: none), kept so that whichever tab sends the last proof still asks for it (AL12).
   * Absent in rows of an older app.
   */
  cashMillimes?: number | null;
  /** A parcel of the mission had failed at the press: kept for a proof sent with no screen after a reload. */
  someFailed?: true;
  queuedAt: string;
  /** Written at the press, while its images are stored and its position read (`lib/delivery-sender.ts`). */
  saving?: boolean;
  /** #582: its event left once, so the server may hold it with this time: it is not dated again (`dateAhead`). */
  sent?: boolean;
};

export type QueuedFailure = {
  kind: "failure";
  missionId: string;
  trackingCode: string;
  /** `parcels[].photoId` holds the key of the entry in `photos` until the upload. */
  failure: DeliveryFailure;
  photos: QueuedPhoto[];
  queuedAt: string;
  saving?: boolean;
  sent?: boolean;
};

export type QueuedCash = {
  kind: "cash";
  missionId: string;
  trackingCode: string;
  /** The Idempotency-Key of the entry, made once when it is queued. */
  idempotencyKey: string;
  /** Null: received as expected. */
  collectedMillimes: number | null;
  /** What the mission was to collect, for the AL15 line. */
  expectedMillimes: number;
  reason?: MissionCashReasonCode;
  reasonNote?: string;
  queuedAt: string;
};

/** "Je suis arrivé": it always leaves first in its mission's chain, everything after it needs the mission `arrived`. */
export type QueuedArrival = {
  kind: "arrival";
  missionId: string;
  trackingCode: string;
  event: { eventId: string; occurredAt: string };
  queuedAt: string;
  saving?: boolean;
  sent?: boolean;
};

/** "Colis récupéré" (R502). */
export type QueuedPickup = {
  kind: "pickup";
  missionId: string;
  trackingCode: string;
  event: { eventId: string; occurredAt: string; barcodes: string[] };
  /** The cash the pickup collects (null: none), for AL12 whichever tab sends it. */
  cashMillimes: number | null;
  queuedAt: string;
  saving?: boolean;
  sent?: boolean;
};

/** "Collecte impossible" (R502). `failure.photoId` holds the key of the entry in `photos` until the upload. */
export type QueuedPickupFailure = {
  kind: "pickupFailure";
  missionId: string;
  trackingCode: string;
  failure: PickupFailure;
  photos: QueuedPhoto[];
  queuedAt: string;
  saving?: boolean;
  sent?: boolean;
};

/** Everything but the cash. */
export type QueuedAction =
  QueuedArrival | QueuedPickup | QueuedPickupFailure | QueuedProof | QueuedFailure;
export type QueueItem = QueuedAction | QueuedCash;

export const photosOf = (item: QueueItem): QueuedPhoto[] =>
  "photos" in item ? (item.photos ?? []) : [];

/** What identifies an item across rewrites of the queue (an item is replaced when a photo of it is uploaded). */
export const itemId = (item: QueueItem): string => {
  switch (item.kind) {
    case "proof":
      return `p:${item.request.eventId}`;
    case "failure":
      return `f:${item.failure.eventId}`;
    case "arrival":
      return `a:${item.event.eventId}`;
    case "pickup":
      return `k:${item.event.eventId}`;
    case "pickupFailure":
      return `x:${item.failure.eventId}`;
    case "cash":
      return `c:${item.idempotencyKey}`;
  }
};

/** Why an action sent later did not go through. */
export type ParcelProblem =
  | { kind: "rejected"; reason: ProofRejectReason }
  | { kind: "refusal"; reason: ProofRefusal | MissionRefusal }
  | { kind: "photo"; reason: "refused" | "lost" }
  /** Not a refusal: something the driver must still read (R304). */
  | { kind: "notice"; reason: "deliveryNotOffered" };

export type StoredProblem = {
  missionId: string;
  /** A parcel id, or `#arrival` / `#pickup` for what is about the whole mission. */
  parcelId: string;
  trackingCode: string;
  action: QueuedAction["kind"];
  /** The kind of the refused proof, for its words. Absent for a failed delivery and in older rows. */
  proof?: ProofRequest["proof"]["kind"];
  problem: ParcelProblem;
};

export type StoredFinished = {
  trackingCode: string;
  at: string;
  /** Cash to collect of the mission, null when none; AL12 follows a finish with cash. */
  cashMillimes: number | null;
  /** Which kind of mission ended: a pickup goes back to the list, a delivery to AL13. */
  kind: "pickup" | "delivery";
  /** The AL12 entry was made (queued or sent): AL12 is not shown again. */
  cashEntered: boolean;
  /** R304: the delivery of this pickup was not offered; the driver keeps the parcels. Absent in rows of an older app. */
  deliveryOffered?: false;
  /**
   * A parcel of the delivery failed earlier (`some`), or the failure ended it (`last`). `cashMillimes` is then the total of the mission,
   * not what is due: AL12 asks the server. Absent in older rows.
   */
  failed?: "some" | "last";
};

/** A cash entry the server refused for good (409, 422, 400): kept until the driver has read why (AL15), never sent again. */
export type StoredRefusedCash = {
  missionId: string;
  trackingCode: string;
  /** Null: received as expected. */
  collectedMillimes: number | null;
  expectedMillimes: number;
  reason: "notFinished" | "notOpen" | "alreadyEntered" | "noCash" | "reasonRequired" | "other";
  at: string;
};

/**
 * The key of what the phone knows about one try: the mission and the parcel. A parcel gets a second delivery mission with a new code
 * (R501), and what happened on the first one must not lock or settle it.
 */
export const tryKey = (missionId: string, parcelId: string) => `${missionId}:${parcelId}`;

export type StoredState = {
  items: QueueItem[];
  /** By mission id. */
  refused: Record<string, StoredRefusedCash>;
  /** By `tryKey`, like `locked`. */
  wrong: Record<string, number>;
  locked: Record<string, true>;
  finished: Record<string, StoredFinished>;
  /** By `tryKey`. */
  problems: Record<string, StoredProblem>;
};

export const EMPTY_STORED: StoredState = {
  items: [],
  refused: {},
  wrong: {},
  locked: {},
  finished: {},
  problems: {},
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isStr = (v: unknown): v is string => typeof v === "string";
const REASONS = ["paidLess", "paidMore", "noChange", "other"];

const ACTIONS = ["proof", "failure", "arrival", "pickup", "pickupFailure"];
const PROBLEMS = ["rejected", "refusal", "photo", "notice"];

function isProofRequest(v: unknown): v is ProofRequest {
  if (!isObject(v) || !isStr(v.eventId) || !isStr(v.occurredAt) || !isObject(v.proof)) return false;
  const k = v.proof.kind;
  return k === "code" || k === "photo" || k === "signatureAndPhoto";
}

const isPhoto = (v: unknown): v is QueuedPhoto =>
  isObject(v) &&
  isStr(v.key) &&
  isStr(v.file) &&
  typeof v.bytes === "number" &&
  (v.photoId === null || isStr(v.photoId));
const isPhotos = (v: unknown): v is QueuedPhoto[] => Array.isArray(v) && v.every(isPhoto);

const isEvent = (v: unknown): v is Record<string, unknown> & QueuedArrival["event"] =>
  isObject(v) && isStr(v.eventId) && isStr(v.occurredAt);

const isCash = (v: unknown): boolean =>
  v === null || (typeof v === "number" && Number.isSafeInteger(v));

const isPickupFailure = (v: unknown): v is PickupFailure =>
  isEvent(v) &&
  isStr(v.reasonCode) &&
  isStr(v.photoId) &&
  (v.reasonNote === undefined || isStr(v.reasonNote));

const isFailure = (v: unknown): v is DeliveryFailure =>
  isObject(v) &&
  isStr(v.eventId) &&
  isStr(v.occurredAt) &&
  Array.isArray(v.parcels) &&
  v.parcels.length > 0 &&
  v.parcels.every(
    (p) =>
      isObject(p) &&
      isStr(p.parcelId) &&
      isStr(p.reasonCode) &&
      isStr(p.photoId) &&
      typeof p.offlineFailedAttempts === "number",
  );

const isProblem = (v: unknown): v is StoredProblem =>
  isObject(v) &&
  isStr(v.missionId) &&
  isStr(v.parcelId) &&
  isStr(v.trackingCode) &&
  isStr(v.action) &&
  ACTIONS.includes(v.action) &&
  isObject(v.problem) &&
  isStr(v.problem.kind) &&
  PROBLEMS.includes(v.problem.kind) &&
  isStr(v.problem.reason);

function isItem(v: unknown): v is QueueItem {
  if (!isObject(v) || !isStr(v.missionId) || !isStr(v.trackingCode) || !isStr(v.queuedAt))
    return false;
  if (v.kind === "proof")
    return (
      isStr(v.parcelId) &&
      isProofRequest(v.request) &&
      (v.photos === undefined || isPhotos(v.photos)) &&
      (v.cashMillimes === undefined || isCash(v.cashMillimes))
    );
  if (v.kind === "failure") return isFailure(v.failure) && isPhotos(v.photos);
  if (v.kind === "arrival") return isEvent(v.event);
  if (v.kind === "pickup")
    return (
      isEvent(v.event) &&
      Array.isArray(v.event.barcodes) &&
      v.event.barcodes.every(isStr) &&
      isCash(v.cashMillimes)
    );
  if (v.kind === "pickupFailure") return isPickupFailure(v.failure) && isPhotos(v.photos);
  if (v.kind === "cash")
    return (
      isStr(v.idempotencyKey) &&
      typeof v.expectedMillimes === "number" &&
      (v.collectedMillimes === null ||
        (typeof v.collectedMillimes === "number" &&
          Number.isSafeInteger(v.collectedMillimes) &&
          v.collectedMillimes >= 1)) &&
      (v.reason === undefined || (isStr(v.reason) && REASONS.includes(v.reason))) &&
      (v.reasonNote === undefined || isStr(v.reasonNote))
    );
  return false;
}

const isFinished = (v: unknown): v is StoredFinished =>
  isObject(v) &&
  isStr(v.trackingCode) &&
  isStr(v.at) &&
  (v.cashMillimes === null || typeof v.cashMillimes === "number") &&
  (v.kind === "pickup" || v.kind === "delivery") &&
  typeof v.cashEntered === "boolean";

const REFUSED = ["notFinished", "notOpen", "alreadyEntered", "noCash", "reasonRequired", "other"];
const isRefused = (v: unknown): v is StoredRefusedCash =>
  isObject(v) &&
  isStr(v.missionId) &&
  isStr(v.trackingCode) &&
  isStr(v.at) &&
  typeof v.expectedMillimes === "number" &&
  (v.collectedMillimes === null || typeof v.collectedMillimes === "number") &&
  isStr(v.reason) &&
  REFUSED.includes(v.reason);

/** Rows of an older app are keyed by the parcel alone: which try they belong to is unknown, so they are dropped (the server keeps the gate). */
const perTry = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key.includes(":")));

function pick<T>(v: unknown, ok: (x: unknown) => x is T): Record<string, T> {
  const out: Record<string, T> = {};
  if (isObject(v)) for (const [k, x] of Object.entries(v)) if (ok(x)) out[k] = x;
  return out;
}

/** `keepDone`: for a read in the middle of a session, which must not forget that the cash of a delivery was entered (not asked twice). */
export function loadQueue(driverId: string, { keepDone = false } = {}): StoredState {
  const raw = readItem(queueKey(driverId));
  if (raw === null) return EMPTY_STORED;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_STORED;
  }
  if (!isObject(parsed)) return EMPTY_STORED;
  const items = Array.isArray(parsed.items) ? parsed.items.filter(isItem) : [];
  // A finished delivery whose cash is entered and sent is of no use any more (AL12 and AL13 only read the ones still open): dropped at
  // load, so the row does not grow for ever. One whose entry still waits in the queue stays.
  const finished = Object.fromEntries(
    Object.entries(pick(parsed.finished, isFinished)).filter(
      ([id, f]) => keepDone || !f.cashEntered || items.some((i) => i.missionId === id),
    ),
  );
  return {
    items,
    refused: pick(parsed.refused, isRefused),
    finished,
    problems: pick(parsed.problems, isProblem),
    wrong: perTry(pick(parsed.wrong, (x): x is number => typeof x === "number" && x > 0)),
    locked: perTry(pick(parsed.locked, (x): x is true => x === true)),
  };
}

/** True when stored. A write that fails leaves the memory as it was: the screen keeps working from memory. */
export function saveQueue(driverId: string, state: StoredState): boolean {
  return writeItem(queueKey(driverId), JSON.stringify(state));
}
