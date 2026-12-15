import { describe, expect, it } from "vitest";
import { createContactKey } from "./contact-key";

describe("FE-06 the contact Idempotency-Key", () => {
  it("is kept for a retry and new after forget", () => {
    let n = 0;
    const key = createContactKey(() => `k${++n}`);
    expect(key.current()).toBe("k1");
    expect(key.current()).toBe("k1");
    key.forget();
    expect(key.current()).toBe("k2");
  });
});
