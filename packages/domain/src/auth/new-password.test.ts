import { afterEach, describe, expect, it, vi } from "vitest";
import * as domain from "../index";
import { newPasswordProblem } from "./new-password";

describe("SEC4 R101 the rule of a new password, for a form", () => {
  afterEach(() => {
    vi.doUnmock("./password");
    vi.resetModules();
  });

  it("SEC4 R101 answers as the rule does", async () => {
    expect(await newPasswordProblem("court")).toBe("passwordTooShort");
    expect(await newPasswordProblem("1234567890")).toBe("passwordTooEasy");
    expect(await newPasswordProblem("20 123 456", { phone: "+21620123456" })).toBe(
      "passwordTooEasy",
    );
    expect(await newPasswordProblem("correct horse battery")).toBeNull();
  });

  it("SEC4 R101 the list cannot be fetched: the length still counts, the rest is for the API", async () => {
    vi.doMock("./password", () => {
      throw new Error("offline");
    });
    vi.resetModules();
    const form = await import("./new-password");
    expect(await form.newPasswordProblem("court")).toBe("passwordTooShort");
    expect(await form.newPasswordProblem("1234567890")).toBeNull();
  });

  it("SEC4 R101 the package's main entry does not give the rule that brings the list", () => {
    expect(Object.keys(domain)).not.toContain("passwordProblem");
  });
});
