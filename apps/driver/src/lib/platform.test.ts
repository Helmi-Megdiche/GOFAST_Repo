import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ value: false }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => native.value } }));

const { signInTransport } = await import("./platform");

describe("signInTransport (contract: transport bearer for the Android app, cookie for the iPhone PWA)", () => {
  beforeEach(() => {
    native.value = false;
  });

  it("is bearer inside the native Android app", () => {
    native.value = true;
    expect(signInTransport()).toBe("bearer");
  });

  it("is cookie in the browser and in the iPhone PWA", () => {
    native.value = false;
    expect(signInTransport()).toBe("cookie");
  });
});
