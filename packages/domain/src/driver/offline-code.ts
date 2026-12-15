import { MAX_ITERATIONS, OFFLINE_FINGERPRINT_BITS } from "./constants";

/**
 * R402, offline check of the recipient's delivery code (design of 15 Dec, `OfflineCheck` in packages/contract). The phone
 * derives a truncated fingerprint of the typed code and compares it with the one the server sent. Only 8 bits are kept on
 * purpose (about 39 of the 10 000 codes match), so the fingerprint is a bucket, not the code; the server's full check at
 * reconnect is what catches a forger. Pure: the salt, parcel, iterations and bits are arguments, WebCrypto does the work.
 */

const SALT_BYTES = 16;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_PATTERN = /^[0-9]{4}$/;

function parcelUuidBytes(parcelId: string): Uint8Array {
  if (!UUID_PATTERN.test(parcelId)) throw new RangeError("parcelId must be a UUID");
  const hex = parcelId.replace(/-/g, "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * The first byte of PBKDF2-HMAC-SHA256(code as ASCII, salt = the 16 salt bytes then the 16 bytes of the parcel UUID,
 * `iterations`, 32 bytes), as two lowercase hex characters. Throws RangeError on a malformed input.
 */
export async function offlineFingerprint(
  code: string,
  saltBytes16: Uint8Array,
  parcelId: string,
  iterations: number,
  bits: number = OFFLINE_FINGERPRINT_BITS,
): Promise<string> {
  if (bits !== OFFLINE_FINGERPRINT_BITS)
    throw new RangeError("only 8 fingerprint bits are allowed");
  if (!CODE_PATTERN.test(code)) throw new RangeError("code must be 4 digits");
  if (saltBytes16.length !== SALT_BYTES) throw new RangeError("salt must be 16 bytes");
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_ITERATIONS) {
    throw new RangeError("iterations must be a positive integer");
  }
  const salt = new Uint8Array(SALT_BYTES * 2);
  salt.set(saltBytes16, 0);
  salt.set(parcelUuidBytes(parcelId), SALT_BYTES);
  const password = new Uint8Array(code.length);
  for (let i = 0; i < code.length; i++) password[i] = code.charCodeAt(i);
  const subtle = crypto?.subtle;
  if (!subtle) {
    throw new Error(
      "WebCrypto (crypto.subtle) is unavailable: it needs a secure context (HTTPS or localhost)",
    );
  }
  const key = await subtle.importKey("raw", password, "PBKDF2", false, ["deriveBits"]);
  const derived = await subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return (new Uint8Array(derived)[0] ?? 0).toString(16).padStart(2, "0");
}

/**
 * True when the fingerprint of the typed code equals the one sent by the server. A code that is not 4 digits is simply
 * false (a typing mistake, not an error); a malformed salt, parcel or iteration count still throws.
 */
export async function checkOfflineCode(
  typedCode: string,
  expectedFingerprint: string,
  saltBytes16: Uint8Array,
  parcelId: string,
  iterations: number,
  bits: number = OFFLINE_FINGERPRINT_BITS,
): Promise<boolean> {
  if (!CODE_PATTERN.test(typedCode)) return false;
  const got = await offlineFingerprint(typedCode, saltBytes16, parcelId, iterations, bits);
  return got === expectedFingerprint.toLowerCase();
}
