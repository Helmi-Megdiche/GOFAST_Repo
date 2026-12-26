import { afterEach, describe, expect, it, vi } from "vitest";
import { isInstalledApp } from "./installed";

const native = vi.hoisted(() => ({ value: false }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => native.value } }));

const standaloneDisplay = (matches: boolean) =>
  vi
    .spyOn(window, "matchMedia")
    .mockImplementation(
      (query) => ({ matches: matches && query.includes("standalone") }) as MediaQueryList,
    );

afterEach(() => {
  native.value = false;
  Reflect.deleteProperty(navigator, "standalone");
  vi.restoreAllMocks();
});

describe("LIV-01 ZC2 the app installed on the home screen", () => {
  it("LIV-01 not in a browser tab", () => {
    standaloneDisplay(false);
    expect(isInstalledApp()).toBe(false);
  });

  it("LIV-01 an iPhone home-screen app (navigator.standalone)", () => {
    standaloneDisplay(false);
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
    expect(isInstalledApp()).toBe(true);
  });

  it("LIV-01 display-mode standalone", () => {
    standaloneDisplay(true);
    expect(isInstalledApp()).toBe(true);
  });

  it("LIV-01 never the Android app", () => {
    standaloneDisplay(true);
    native.value = true;
    expect(isInstalledApp()).toBe(false);
  });
});
