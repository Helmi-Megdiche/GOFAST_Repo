import { afterEach, describe, expect, it, vi } from "vitest";

const load = async (platform: string, domains: string) => {
  vi.resetModules();
  vi.stubEnv("VITE_FG_API_DOMAINS", domains);
  vi.doMock("@capacitor/core", () => ({
    Capacitor: { getPlatform: () => platform, isNativePlatform: () => platform !== "web" },
    CapacitorHttp: {},
    registerPlugin: () => ({}),
  }));
  vi.doMock("./api/native-positions", () => ({ createNativePositions: () => "native" }));
  vi.doMock("./api/positions", () => ({ createApiPositions: () => "browser" }));
  return (await import("./index")).positionPort() as unknown;
};

describe("T13 LIV-02 which positions adapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("T13 LIV-02 missions on the API: native on Android, browser elsewhere", async () => {
    expect(await load("android", "missions")).toBe("native");
    expect(await load("web", "missions")).toBe("browser");
    expect(await load("android", "")).toHaveProperty("send");
  });
});
