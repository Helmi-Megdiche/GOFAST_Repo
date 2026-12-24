import { createECDH } from "node:crypto";

/** A VAPID public key: an uncompressed point of P-256, 65 bytes in base64url. */
export function isVapidPublicKey(key: string): boolean {
  if (!/^B[A-Za-z0-9_-]{86}$/.test(key)) return false;
  try {
    const e = createECDH("prime256v1");
    e.generateKeys();
    e.computeSecret(Buffer.from(key, "base64url")); // refuses a point that is not on the curve
    return true;
  } catch {
    return false;
  }
}

/** Is `privateKey` (32 bytes in base64url) the private half of `publicKey`? */
export function isVapidPair(publicKey: string, privateKey: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(privateKey)) return false;
  try {
    const e = createECDH("prime256v1");
    e.setPrivateKey(Buffer.from(privateKey, "base64url"));
    return e.getPublicKey().toString("base64url") === publicKey;
  } catch {
    return false;
  }
}
