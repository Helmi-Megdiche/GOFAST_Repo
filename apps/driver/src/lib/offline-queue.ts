import type { ProofRequest } from "@/lib/data";
import { readItem, writeItem } from "./storage";

/**
 * LIV-10: what the phone keeps until the server has the answer, in localStorage, one row per driver (`fg.driver.queue.<driverId>`).
 * A FIFO list of actions (parcel proofs and mission cash entries), each with its own event id or idempotency key kept in the item, so a
 * resend is a replay. Also the wrong codes counted offline, the parcels sent to an agent (R401) and the finished deliveries that
 * wait for their cash entry (AL12).
 *
 * RULING (LIV-10, R402): a queued proof keeps the recipient code on the device until it is sent; the server rechecks it. It is removed
 * when the item is dropped, never logged, and it is the one allowed exception to "no code in storage". Salt and offline check are never stored.
 * Anything damaged reads as missing and never throws.
 */
export const QUEUE_KEY_PREFIX = "fg.driver.queue.";
export const queueKey = (driverId: string) => `${QUEUE_KEY_PREFIX}${driverId}`;

export type MissionCashReasonCode = "paidLess" | "paidMore" | "noChange" | "other";

export type QueuedProof = {
  kind: "proof";
  missionId: string;
  parcelId: string;
  trackingCode: string;
  /** The request as built at the capture; `clientSentAt` is made again at every send. */
  request: ProofRequest;
  queuedAt: string;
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

export type QueueItem = QueuedProof | QueuedCash;

export type StoredFinished = {
  trackingCode: string;
  at: string;
  /** Cash to collect of the mission, null when none; AL12 follows a finish with cash. */
  cashMillimes: number | null;
  /** Which kind of mission ended: a pickup goes back to the list, a delivery to AL13. */
  kind: "pickup" | "delivery";
  /** The AL12 entry was made (queued or sent): AL12 is not shown again. */
  cashEntered: boolean;
};

export type StoredState = {
  items: QueueItem[];
  wrong: Record<string, number>;
  locked: Record<string, true>;
  finished: Record<string, StoredFinished>;
};

export const EMPTY_STORED: StoredState = { items: [], wrong: {}, locked: {}, finished: {} };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isStr = (v: unknown): v is string => typeof v === "string";
const REASONS = ["paidLess", "paidMore", "noChange", "other"];

function isProofRequest(v: unknown): v is ProofRequest {
  if (!isObject(v) || !isStr(v.eventId) || !isStr(v.occurredAt) || !isObject(v.proof)) return false;
  const k = v.proof.kind;
  return k === "code" || k === "photo" || k === "signatureAndPhoto";
}

function isItem(v: unknown): v is QueueItem {
  if (!isObject(v) || !isStr(v.missionId) || !isStr(v.trackingCode) || !isStr(v.queuedAt))
    return false;
  if (v.kind === "proof") return isStr(v.parcelId) && isProofRequest(v.request);
  if (v.kind === "cash")
    return (
      isStr(v.idempotencyKey) &&
      typeof v.expectedMillimes === "number" &&
      (v.collectedMillimes === null ||
        (typeof v.collectedMillimes === "number" && Number.isSafeInteger(v.collectedMillimes))) &&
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

function pick<T>(v: unknown, ok: (x: unknown) => x is T): Record<string, T> {
  const out: Record<string, T> = {};
  if (isObject(v)) for (const [k, x] of Object.entries(v)) if (ok(x)) out[k] = x;
  return out;
}

export function loadQueue(driverId: string): StoredState {
  const raw = readItem(queueKey(driverId));
  if (raw === null) return EMPTY_STORED;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_STORED;
  }
  if (!isObject(parsed)) return EMPTY_STORED;
  return {
    items: Array.isArray(parsed.items) ? parsed.items.filter(isItem) : [],
    wrong: pick(parsed.wrong, (x): x is number => typeof x === "number" && x > 0),
    locked: pick(parsed.locked, (x): x is true => x === true),
    finished: pick(parsed.finished, isFinished),
  };
}

/** True when stored. A write that fails leaves the memory as it was: the screen keeps working from memory. */
export function saveQueue(driverId: string, state: StoredState): boolean {
  return writeItem(queueKey(driverId), JSON.stringify(state));
}
