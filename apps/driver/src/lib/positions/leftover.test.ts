import { describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ value: "android" }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => platform.value },
  registerPlugin: () => ({}),
}));

const { stopLeftoverDutyService } = await import("./leftover");

describe("T13 LIV-02 a reloaded page leaves no service running", () => {
  it("T13 LIV-02 the Android app stops it once at start, and a refusal is silent", async () => {
    platform.value = "android";
    const plugin = { stop: vi.fn(() => Promise.reject(new Error("no"))) };
    stopLeftoverDutyService(plugin);
    await Promise.resolve();
    expect(plugin.stop).toHaveBeenCalledTimes(1);
  });

  it("T13 elsewhere nothing is called", () => {
    platform.value = "web";
    const plugin = { stop: vi.fn(async () => {}) };
    stopLeftoverDutyService(plugin);
    expect(plugin.stop).not.toHaveBeenCalled();
  });
});
