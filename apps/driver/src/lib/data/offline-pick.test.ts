import { afterEach, describe, expect, it, vi } from "vitest";

const load = async (platform: string, domains: string) => {
  vi.resetModules();
  vi.stubEnv("VITE_FG_API_DOMAINS", domains);
  vi.doMock("@capacitor/core", () => ({
    Capacitor: { getPlatform: () => platform, isNativePlatform: () => platform !== "web" },
    CapacitorHttp: {},
    registerPlugin: () => ({}),
  }));
  return (await import("./index")).offlineMissions();
};

describe("LIV-10 #612 where the offline copy exists", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("LIV-10 #612 in the Android app signed in on the API, not in the browser nor on the mock", async () => {
    expect(await load("android", "auth,missions")).not.toBeNull();
    expect(await load("web", "auth,missions")).toBeNull();
    expect(await load("android", "")).toBeNull();
  });
});
