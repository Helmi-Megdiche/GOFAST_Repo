import { describe, expect, it } from "vitest";
import { isStagingPass, STAGING_PASS_ERROR, STAGING_PASS_HEADER } from "./staging-pass";

describe("APP-01 staging pass", () => {
  it("APP-01 is 64 lowercase hex characters and nothing else", () => {
    expect(isStagingPass("0f".repeat(32))).toBe(true);
    for (const value of [
      "",
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      "g".repeat(64),
      `${"a".repeat(64)}\n`,
      ` ${"a".repeat(64)}`,
    ])
      expect(isStagingPass(value)).toBe(false);
  });

  it("APP-01 names the variable and the header", () => {
    expect(STAGING_PASS_ERROR).toContain("FG_STAGING_PASS");
    expect(STAGING_PASS_HEADER).toBe("X-Gofast-Staging-Pass");
  });
});
