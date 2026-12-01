import { CODE_VERIFIED_WINDOW_MS, normalizePhone } from "@fastgo/domain";
import { getSession, sessionEpoch } from "../data/session";
import { now } from "./clock";

/**
 * GH-125: the api proof of an order code (`phone_check_id`). Held in memory only; the one stored
 * copy is inside the pending request body of the draft and leaves with it (RV-18, R902).
 */
type Proof = {
  phone: string;
  checkId: string;
  verifiedAt: number;
  userId: string | undefined;
  epoch: number;
};

let proof: Proof | null = null;

export function rememberPhoneProof(phone: string, checkId: string): void {
  const normalized = normalizePhone(phone);
  proof = normalized
    ? {
        phone: normalized,
        checkId,
        verifiedAt: now(),
        userId: getSession()?.userId,
        epoch: sessionEpoch(),
      }
    : null;
}

/** The id for this phone, while the server still accepts it and the same account is signed in. */
export function phoneProofFor(phone: string): string | null {
  if (!proof || proof.phone !== normalizePhone(phone)) return null;
  if (now() - proof.verifiedAt >= CODE_VERIFIED_WINDOW_MS) return null;
  if (proof.userId !== getSession()?.userId || proof.epoch !== sessionEpoch()) return null;
  return proof.checkId;
}

export function forgetPhoneProof(): void {
  proof = null;
}
