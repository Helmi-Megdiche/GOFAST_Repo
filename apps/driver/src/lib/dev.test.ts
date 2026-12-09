import { afterEach, describe, expect, it, vi } from "vitest";
import { isDevEnabled } from "./dev";

afterEach(() => vi.unstubAllEnvs());

describe("dev-only switch", () => {
  it("is off in a production build without the flag", () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_FG_DEV", "");
    expect(isDevEnabled()).toBe(false);
  });

  it.each([["0"], ["true"], ["yes"], [" 1"]])("is off for the flag value %j", (value) => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_FG_DEV", value);
    expect(isDevEnabled()).toBe(false);
  });

  it("is on with VITE_FG_DEV=1 (the test build)", () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_FG_DEV", "1");
    expect(isDevEnabled()).toBe(true);
  });

  it("is on in the dev server", () => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_FG_DEV", "");
    expect(isDevEnabled()).toBe(true);
  });
});
