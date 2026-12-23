import type { ParcelProblem } from "./offline-queue";
import { checkOfflineCode, type ProofLevel } from "@fastgo/domain";
import type { OfflineCheck, ProofRejectReason } from "./data/ports";

/**
 * LIV-06, LIV-07, R401, R402: the pure rules of the delivery proof on the phone.
 * The kinds follow the contract (`POST /v1/parcels/{id}/proofs`): `code` at every level, `photo` at `codeOrPhotoWithPosition` only,
 * `signatureAndPhoto` at `codeOrPhotoWithPosition` and `codeOrSignatureAndPhoto`; at the cash-on-delivery level a proof without
 * the code needs an agent's validation by phone (`needsAgent`), then goes as `signatureAndPhoto`. The server stays the judge
 * (422 `proofKindNotAllowed`, `agentRequired`).
 */
export type ProofKind = "code" | "photo" | "signatureAndPhoto";

export function proofKinds(level: ProofLevel): ProofKind[] {
  switch (level) {
    case "codeOrPhotoWithPosition":
      return ["code", "photo", "signatureAndPhoto"];
    case "codeOrSignatureAndPhoto":
      return ["code", "signatureAndPhoto"];
    default:
      return ["code"];
  }
}

/**
 * LIV-07, R401: a proof without the code needs an agent's validation: at the cash-on-delivery level and for a parcel locked after wrong
 * codes. A parcel that already has a request stays on the agent's path (the phone may have forgotten its lock).
 */
export function needsAgent(level: ProofLevel, locked: boolean, asked: boolean): boolean {
  return locked || asked || !proofKinds(level).includes("signatureAndPhoto");
}

/** The contract's salt: 16 random bytes, base64url without padding (`OfflineCheck.salt`). Padding is tolerated. Null if it is not 16 bytes. */
export function base64urlToBytes(value: string): Uint8Array | null {
  const text = value.replace(/=+$/, "");
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const raw = atob(
      text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4),
    );
    const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    return bytes.length === 16 ? bytes : null;
  } catch {
    return null;
  }
}

export type OfflineCheckInput = {
  offlineCheck: OfflineCheck | null;
  parcelId: string;
  code: string;
  /** The wrong codes this phone already refused for the parcel (memory only). */
  wrongCount: number;
  /** The server's time (`lib/server-clock.ts`), epoch ms. */
  nowMs: number;
};

/**
 * `match`: the fingerprint of the typed code is the server's (a bucket of about 39 codes: the server's full check follows at reconnect).
 * `wrong`: it is not (the caller counts it). `locked`: the wrong count reached `maxAttempts`, no more entry (call the agent).
 * `expired`: after `validUntil`, the phone wipes the check. `none`: no usable check (null, unreadable salt): the code is checked online only.
 * Locked and expired are decided before any compare, so no answer tells more than it should.
 */
export type OfflineCheckResult = { result: "match" | "wrong" | "locked" | "expired" | "none" };

export async function checkOfflineProof(input: OfflineCheckInput): Promise<OfflineCheckResult> {
  const { offlineCheck, parcelId, code, wrongCount, nowMs } = input;
  if (offlineCheck === null) return { result: "none" };
  const salt = base64urlToBytes(offlineCheck.salt);
  if (salt === null) return { result: "none" };
  if (wrongCount >= offlineCheck.maxAttempts) return { result: "locked" };
  if (!(nowMs < Date.parse(offlineCheck.validUntil))) return { result: "expired" };
  try {
    const ok = await checkOfflineCode(
      code,
      offlineCheck.fingerprint,
      salt,
      parcelId,
      offlineCheck.iterations,
    );
    return { result: ok ? "match" : "wrong" };
  } catch {
    // A malformed parcel id or iteration count: nothing can be checked here.
    return { result: "none" };
  }
}

/** The `driverApp.delivery.problem` key that tells a driver why a 200 `rejected` answer left the parcel to hand over. */
export function rejectedKey(
  reason: ProofRejectReason | null,
): "rejected" | "timeOutOfWindow" | "clockUntrusted" | "missionEnded" | "stateChanged" | "other" {
  switch (reason) {
    case "codeInvalid":
      return "rejected";
    case "timeOutOfWindow":
    case "clockUntrusted":
    case "missionEnded":
    case "stateChanged":
      return reason;
    default:
      return "other";
  }
}

/**
 * The words of an action refused after it was sent later (`driverApp.delivery.problem.*`, AL09 and AL15). `proof` is the kind of the
 * refused proof: a photo proof has no code to enter again, so its time refusals say "do the delivery again" (unknown kind: a code).
 */
export function problemKey(problem: ParcelProblem, action: "proof" | "failure", proof?: ProofKind) {
  if (problem.kind === "photo") return problem.reason === "lost" ? "photoLost" : "photoRefused";
  if (problem.kind === "rejected") {
    const key = rejectedKey(problem.reason);
    return proof !== undefined &&
      proof !== "code" &&
      (key === "timeOutOfWindow" || key === "clockUntrusted")
      ? (`${key}Photo` as const)
      : key;
  }
  if (action === "failure") return "failureRefused";
  return problem.reason === "codeInvalid" || problem.reason === "agentRequired"
    ? problem.reason
    : "other";
}
