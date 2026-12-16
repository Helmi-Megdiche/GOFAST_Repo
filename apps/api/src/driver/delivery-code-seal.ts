import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** HKDF `info` of the key that seals the delivery codes (derive it with `Keys.derive`). The version is part of the name. */
export const DELIVERY_CODE_SEAL_INFO = "fastgo/delivery-code-seal/v1";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * SUI-02 (Helmi, 16 Dec 2026): the delivery code is kept, sealed, for the recipient link (not built). AES-256-GCM, a new random 12-byte IV for
 * each code; the result is base64 of iv | ciphertext | tag. The code is never logged and never leaves the API in clear except through `open`.
 */
export function sealDeliveryCode(key: Buffer, code: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
}

/** The code of a sealed value. Throws when the key is wrong or the value was changed (the GCM tag does not match). */
export function openDeliveryCode(key: Buffer, sealed: string): string {
  const raw = Buffer.from(sealed, "base64");
  if (raw.length <= IV_BYTES + TAG_BYTES) throw new Error("sealed code is too short");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
  decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
  return Buffer.concat([
    decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)),
    decipher.final(),
  ]).toString("utf8");
}
