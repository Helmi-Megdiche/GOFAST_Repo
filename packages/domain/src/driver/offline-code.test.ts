import { describe, expect, it } from "vitest";
import { MAX_ITERATIONS } from "./constants";
import { checkOfflineCode, offlineFingerprint } from "./offline-code";

const SALT = Uint8Array.from({ length: 16 }, (_, i) => i);
const PARCEL = "0c8d6f2a-9b3e-4d71-8f5a-1e2b3c4d5e6f";
const OTHER = "0c8d6f2a-9b3e-4d71-8f5a-1e2b3c4d5e70";
const ITER = 100_000;

/** The full 32-byte key, derived independently in the test (salt bytes then the UUID bytes), as hex. */
async function fullKey(code: string, parcelId: string): Promise<string> {
  const uuid = parcelId
    .replace(/-/g, "")
    .match(/../g)!
    .map((h) => parseInt(h, 16));
  const salt = Uint8Array.from([...SALT, ...uuid]);
  const password = Uint8Array.from(code, (c) => c.charCodeAt(0));
  const base = await crypto.subtle.importKey("raw", password, "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: ITER },
    base,
    256,
  );
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("R402 offline fingerprint", () => {
  it("R402 gives the contract vector b6", async () => {
    expect(await offlineFingerprint("4821", SALT, PARCEL, ITER, 8)).toBe("b6");
  });

  it("R402 matches the full derived key of the contract", async () => {
    const key = await fullKey("4821", PARCEL);
    expect(key).toBe("b6c0da8d254d64e9524d0e82b64029110928469c7fc6eaaf7de97089478140ed");
    expect(await offlineFingerprint("4821", SALT, PARCEL, ITER, 8)).toBe(key.slice(0, 2));
  });

  it("R402 gives a different key for a different parcel", async () => {
    expect(await fullKey("4821", OTHER)).not.toBe(await fullKey("4821", PARCEL));
    expect(await offlineFingerprint("4821", SALT, OTHER, ITER, 8)).toBe(
      (await fullKey("4821", OTHER)).slice(0, 2),
    );
  });

  it("R402 gives the fixed vector 46 for the other parcel", async () => {
    expect(await offlineFingerprint("4821", SALT, OTHER, ITER, 8)).toBe("46");
  });

  it("R402 accepts upper-case parcel ids the same way", async () => {
    expect(await offlineFingerprint("4821", SALT, PARCEL.toUpperCase(), ITER, 8)).toBe("b6");
  });

  it("R402 rejects bad inputs", async () => {
    await expect(offlineFingerprint("4821", SALT, PARCEL, ITER, 16)).rejects.toThrow(RangeError);
    await expect(offlineFingerprint("4821", SALT, PARCEL, ITER, 0)).rejects.toThrow(RangeError);
    await expect(offlineFingerprint("482", SALT, PARCEL, ITER, 8)).rejects.toThrow(RangeError);
    await expect(offlineFingerprint("48a1", SALT, PARCEL, ITER, 8)).rejects.toThrow(RangeError);
    await expect(offlineFingerprint("4821", SALT.slice(0, 15), PARCEL, ITER, 8)).rejects.toThrow(
      RangeError,
    );
    await expect(offlineFingerprint("4821", SALT, "not-a-uuid", ITER, 8)).rejects.toThrow(
      RangeError,
    );
    await expect(offlineFingerprint("4821", SALT, PARCEL, 0, 8)).rejects.toThrow(RangeError);
    await expect(offlineFingerprint("4821", SALT, PARCEL, 1.5, 8)).rejects.toThrow(RangeError);
    await expect(offlineFingerprint("4821", SALT, PARCEL, MAX_ITERATIONS + 1, 8)).rejects.toThrow(
      RangeError,
    );
  });

  it("R402 checkOfflineCode is true for the right code and false otherwise", async () => {
    expect(await checkOfflineCode("4821", "b6", SALT, PARCEL, ITER)).toBe(true);
    expect(await checkOfflineCode("4821", "B6", SALT, PARCEL, ITER)).toBe(true);
    expect(await checkOfflineCode("4821", "b7", SALT, PARCEL, ITER)).toBe(false);
    expect(await checkOfflineCode("abcd", "b6", SALT, PARCEL, ITER)).toBe(false);
    expect(await checkOfflineCode("", "b6", SALT, PARCEL, ITER)).toBe(false);
  });
});
