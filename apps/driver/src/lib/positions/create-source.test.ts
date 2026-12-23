import { describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ value: "web" }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => platform.value },
  registerPlugin: () => ({}),
}));
vi.mock("./android-source", () => ({ createAndroidPositionSource: () => "android" }));

const { createPositionSource } = await import("./source");

describe("T13 LIV-02 createPositionSource", () => {
  it("T13 the Android app reads natively, everything else from the browser", () => {
    platform.value = "android";
    expect(createPositionSource({ title: "a", body: "b" })).toBe("android");
    for (const value of ["web", "ios"]) {
      platform.value = value;
      expect(createPositionSource({ title: "a", body: "b" })).toHaveProperty("start");
    }
  });
});
