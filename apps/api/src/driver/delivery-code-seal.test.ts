import { describe, expect, it } from "vitest";
import { Keys } from "../auth/crypto.ts";
import {
  DELIVERY_CODE_SEAL_INFO,
  openDeliveryCode,
  sealDeliveryCode,
} from "./delivery-code-seal.ts";

const keys = new Keys("k".repeat(40));
const key = keys.derive(DELIVERY_CODE_SEAL_INFO);

describe("SUI-02 the sealed delivery code", () => {
  it("round-trips, with iv | ciphertext | tag in base64 and a new IV each time", () => {
    const a = sealDeliveryCode(key, "4821");
    const b = sealDeliveryCode(key, "4821");
    expect(a).not.toBe(b);
    expect(openDeliveryCode(key, a)).toBe("4821");
    expect(openDeliveryCode(key, b)).toBe("4821");
    expect(Buffer.from(a, "base64")).toHaveLength(12 + 4 + 16);
    expect(a).not.toContain("4821");
  });

  it("is refused with another key, another use of the secret, or a changed value", () => {
    const sealed = sealDeliveryCode(key, "0042");
    expect(() =>
      openDeliveryCode(new Keys("z".repeat(40)).derive(DELIVERY_CODE_SEAL_INFO), sealed),
    ).toThrow();
    expect(() => openDeliveryCode(keys.derive("fastgo/other"), sealed)).toThrow();
    const raw = Buffer.from(sealed, "base64");
    raw[13] = raw[13]! ^ 1;
    expect(() => openDeliveryCode(key, raw.toString("base64"))).toThrow();
    expect(() => openDeliveryCode(key, "AAAA")).toThrow();
  });

  it("derives a 32-byte key that is not the secret, one per use", () => {
    expect(key).toHaveLength(32);
    expect(key.toString()).not.toContain("kkkk");
    expect(keys.derive("a").equals(keys.derive("b"))).toBe(false);
    expect(keys.derive("a").equals(keys.derive("a"))).toBe(true);
  });
});
