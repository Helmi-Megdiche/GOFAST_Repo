import { beforeEach, describe, expect, it } from "vitest";
import { CONSENT_VALIDITY_MS } from "@fastgo/domain";
import { useBrokenStorage, useMemoryStorage } from "@/lib/storage";
import { CONSENT_KEY, readConsent, writeConsent } from "./consent";

const NOW = Date.parse("2026-12-17T10:00:00Z");

describe("FE-09 consent store", () => {
  let map: Map<string, string>;
  beforeEach(() => {
    map = useMemoryStorage();
  });

  it("is no choice when nothing is stored", () => {
    expect(readConsent(NOW)).toBe("none");
  });

  it("keeps an accept and a refuse, with the UTC time", () => {
    writeConsent(true, NOW);
    expect(readConsent(NOW)).toBe("accepted");
    expect(JSON.parse(map.get(CONSENT_KEY)!)).toEqual({
      analytics: true,
      at: "2026-12-17T10:00:00.000Z",
    });
    writeConsent(false, NOW);
    expect(readConsent(NOW)).toBe("refused");
  });

  it("counts a choice older than the validity as no choice", () => {
    writeConsent(true, NOW);
    expect(readConsent(NOW + CONSENT_VALIDITY_MS - 1)).toBe("accepted");
    expect(readConsent(NOW + CONSENT_VALIDITY_MS + 1)).toBe("none");
    writeConsent(false, NOW);
    expect(readConsent(NOW + CONSENT_VALIDITY_MS + 1)).toBe("none");
  });

  it.each([
    "not json",
    "null",
    "42",
    "{}",
    '{"analytics":"yes","at":"2026-12-17T10:00:00Z"}',
    '{"analytics":true}',
    '{"analytics":true,"at":"yesterday"}',
    '{"analytics":true,"at":12345}',
  ])("treats broken data %s as no choice", (raw) => {
    map.set(CONSENT_KEY, raw);
    expect(readConsent(NOW)).toBe("none");
  });

  it("never grants tracking when the storage itself is broken", () => {
    useBrokenStorage();
    expect(readConsent(NOW)).toBe("none");
    expect(() => writeConsent(true, NOW)).not.toThrow();
    expect(readConsent(NOW)).toBe("none");
  });
});
