// RFC 6238 code (HMAC-SHA1, 6 digits, 30-second steps) for the smoke tests of the fake staff (GH-224). The seed stores a fixed fake
// secret; the test computes the code the authenticator app would show. Independent of apps/api (the test checks the two agree),
// Node's crypto only. Fake data only.
import { createHmac } from "node:crypto";

/** The code of `secret` (a Buffer) at `nowMs` (UTC milliseconds), 6 digits. */
export function totpCode(secret, nowMs = Date.now(), { digits = 6, period = 30 } = {}) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / period)));
  const hmac = createHmac("sha1", secret).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = hmac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, "0");
}
