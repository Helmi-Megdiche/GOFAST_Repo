import { offlineFingerprint } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import {
  base64urlToBytes,
  checkOfflineProof,
  needsAgent,
  proofKinds,
  problemKey,
  rejectedKey,
  type OfflineCheckInput,
} from "./delivery-proof";

const PARCEL = "0c8d6f2a-9b3e-4d71-8f5a-1e2b3c4d5e6f";
/** The contract's test vector salt: bytes 00 01 02 ... 0f. */
const SALT_B64 = "AAECAwQFBgcICQoLDA0ODw";
const SALT = Uint8Array.from({ length: 16 }, (_, i) => i);
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

async function check(over: Partial<OfflineCheckInput> = {}): Promise<OfflineCheckInput> {
  return {
    offlineCheck: {
      alg: "pbkdf2-sha256-t8",
      salt: SALT_B64,
      iterations: 1000,
      fingerprint: await offlineFingerprint("4821", SALT, PARCEL, 1000),
      maxAttempts: 2,
      validUntil: new Date(NOW + 3_600_000).toISOString(),
    },
    parcelId: PARCEL,
    code: "4821",
    wrongCount: 0,
    nowMs: NOW,
    ...over,
  };
}

describe("R402 base64url salt", () => {
  it("R402 decodes the contract's example to bytes 00..0f, with or without padding", () => {
    expect([...base64urlToBytes(SALT_B64)!]).toEqual([...SALT]);
    expect([...base64urlToBytes(`${SALT_B64}==`)!]).toEqual([...SALT]);
  });
  it("R402 a salt that is not 16 bytes of base64url is null", () => {
    expect(base64urlToBytes("AAEC")).toBeNull();
    expect(base64urlToBytes("not base64!")).toBeNull();
  });
});

describe("LIV-07 R401 proof kinds by level", () => {
  it("code is always allowed; photo only at codeOrPhotoWithPosition", () => {
    expect(proofKinds("codeOrPhotoWithPosition")).toEqual(["code", "photo", "signatureAndPhoto"]);
    expect(proofKinds("codeOrSignatureAndPhoto")).toEqual(["code", "signatureAndPhoto"]);
    expect(proofKinds("codeOrAgentPhoneWithSignatureAndPhoto")).toEqual(["code"]);
  });
});

describe("T16 R402 offline code check", () => {
  it("T16 the right code offline matches", async () => {
    expect(await checkOfflineProof(await check())).toEqual({ result: "match" });
  });
  it("T16 a wrong code is refused (wrong) and the caller counts it", async () => {
    expect(await checkOfflineProof(await check({ code: "4822" }))).toEqual({ result: "wrong" });
  });
  it("T16 locked when the wrong count reaches maxAttempts, even for the right code", async () => {
    expect(await checkOfflineProof(await check({ wrongCount: 2 }))).toEqual({ result: "locked" });
    expect(await checkOfflineProof(await check({ wrongCount: 1 }))).toEqual({ result: "match" });
  });
  it("T16 expired after validUntil on the server clock", async () => {
    const input = await check();
    const at = Date.parse(input.offlineCheck!.validUntil);
    expect(await checkOfflineProof({ ...input, nowMs: at })).toEqual({ result: "expired" });
    expect(await checkOfflineProof({ ...input, nowMs: at - 1 })).toEqual({ result: "match" });
  });
  it("T16 no offline check (null, a bad salt or a bad code) is none: the code can only be checked online", async () => {
    expect(await checkOfflineProof(await check({ offlineCheck: null }))).toEqual({
      result: "none",
    });
    const input = await check();
    expect(
      await checkOfflineProof({ ...input, offlineCheck: { ...input.offlineCheck!, salt: "AAEC" } }),
    ).toEqual({ result: "none" });
    expect(await checkOfflineProof({ ...input, code: "12" })).toEqual({ result: "wrong" });
  });
});

describe("rejectedKey (what a 200 rejected tells the driver)", () => {
  it("T15 each rejected reason has its own message key, none gives the generic one", () => {
    expect(rejectedKey("codeInvalid")).toBe("rejected");
    expect(rejectedKey("timeOutOfWindow")).toBe("timeOutOfWindow");
    expect(rejectedKey("clockUntrusted")).toBe("clockUntrusted");
    expect(rejectedKey("missionEnded")).toBe("missionEnded");
    expect(rejectedKey("stateChanged")).toBe("stateChanged");
    expect(rejectedKey(null)).toBe("other");
  });
});

describe("needsAgent (LIV-07, R401, T15)", () => {
  it("T15 the COD level, a locked parcel or an asked one needs the agent, the others do not", () => {
    expect(needsAgent("codeOrAgentPhoneWithSignatureAndPhoto", false, false)).toBe(true);
    expect(needsAgent("codeOrPhotoWithPosition", false, false)).toBe(false);
    expect(needsAgent("codeOrSignatureAndPhoto", false, false)).toBe(false);
    expect(needsAgent("codeOrPhotoWithPosition", true, false)).toBe(true);
    expect(needsAgent("codeOrSignatureAndPhoto", false, true)).toBe(true);
  });
});

describe("problemKey (LIV-10, AL09 and AL15)", () => {
  it.each(["timeOutOfWindow", "clockUntrusted"] as const)(
    "T16 %s: a photo proof gets words that do not ask for the code; a code proof and an old row keep theirs",
    (reason) => {
      const problem = { kind: "rejected" as const, reason };
      expect(problemKey(problem, "proof", "photo")).toBe(`${reason}Photo`);
      expect(problemKey(problem, "proof", "signatureAndPhoto")).toBe(`${reason}Photo`);
      expect(problemKey(problem, "proof", "code")).toBe(reason);
      expect(problemKey(problem, "proof")).toBe(reason);
    },
  );
});
