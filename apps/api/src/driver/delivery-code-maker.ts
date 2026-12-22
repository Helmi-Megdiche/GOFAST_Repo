import { DELIVERY_CODE_DIGITS, offlineFingerprint } from "@fastgo/domain";
import { randomBytes, randomInt } from "node:crypto";
import type { Keys } from "../auth/crypto.ts";
import { PROVISIONAL } from "../provisional.ts";
import { DELIVERY_CODE_SEAL_INFO, sealDeliveryCode } from "./delivery-code-seal.ts";

/** The HMAC purpose of a delivery code: the key is the API's (AUTH_SECRET), the parcel is part of what is signed. */
export const DELIVERY_CODE_PURPOSE = "delivery-code";

/**
 * LIV-07, R401, R402: a code for each of these parcels, as the two `make_delivery_codes` definers store it (the driver's accept, and a delivery
 * assigned by phone). Every parcel has its own random 4-digit code and its own 16-byte salt (never shared). Only an HMAC of the code and its
 * offline fingerprint are stored; the code itself is kept only sealed (AES-256-GCM, `code_sealed`) for the recipient link. Nothing is logged.
 */
export async function makeDeliveryCodeEntries(keys: Keys, parcelIds: string[], at: Date) {
  const sealKey = keys.derive(DELIVERY_CODE_SEAL_INFO);
  const entries = await Promise.all(
    parcelIds.map(async (parcelId) => {
      const code = String(randomInt(0, 10 ** DELIVERY_CODE_DIGITS)).padStart(
        DELIVERY_CODE_DIGITS,
        "0",
      );
      const salt = randomBytes(16);
      return {
        parcel_id: parcelId,
        code_hash: keys.mac(DELIVERY_CODE_PURPOSE, `${parcelId}:${code}`),
        code_sealed: sealDeliveryCode(sealKey, code),
        salt_hex: salt.toString("hex"),
        iterations: PROVISIONAL.offlineIterations,
        fingerprint: await offlineFingerprint(code, salt, parcelId, PROVISIONAL.offlineIterations),
      };
    }),
  );
  const expiresAt = new Date(at.getTime() + PROVISIONAL.deliveryCodeDays * 24 * 3_600_000);
  return { entries, expiresAt };
}
