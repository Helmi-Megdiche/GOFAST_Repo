import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  on: true,
  names: [] as string[],
  plugin: { vibrate: vi.fn(() => Promise.resolve()), cancel: vi.fn(() => Promise.resolve()) },
}));
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => native.on },
  registerPlugin: (name: string) => {
    native.names.push(name);
    return native.plugin;
  },
}));

const { createNativeVibrate } = await import("./native-vibrate");
const java = (file: string) =>
  readFileSync(
    path.resolve(import.meta.dirname, "../../android/app/src/main/java/tn/gofast/driver", file),
    "utf8",
  );

beforeEach(() => {
  native.names = [];
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe("LIV-03 the native vibration of the mission alert", () => {
  it("T21 sends the pattern, and 0 cancels", () => {
    const vibrate = createNativeVibrate();
    vibrate([400, 200, 400]);
    expect(native.plugin.vibrate).toHaveBeenCalledExactlyOnceWith({ pattern: [400, 200, 400] });
    expect(native.plugin.cancel).not.toHaveBeenCalled();
    vibrate(0);
    expect(native.plugin.vibrate).toHaveBeenCalledTimes(1);
    expect(native.plugin.cancel).toHaveBeenCalledTimes(1);
  });

  it("T21 a phone that refuses the vibration raises nothing", async () => {
    // A plain object: `vi.fn` handles the rejection itself, so the test could not fail.
    const vibrate = createNativeVibrate({
      vibrate: () => Promise.reject(new Error("no vibrator")),
      cancel: () => Promise.resolve(),
    });
    expect(() => vibrate(400)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("T21 the plugin has the same name in Java, is registered, and vibrates as an alarm", () => {
    createNativeVibrate();
    expect(java("AlertVibrationPlugin.java")).toContain(
      `@CapacitorPlugin(name = "${native.names[0]}")`,
    );
    expect(java("AlertVibrationPlugin.java")).toContain("AudioAttributes.USAGE_ALARM");
    expect(java("AlertVibrationPlugin.java")).toMatch(
      /\.vibrate\(VibrationEffect\.createWaveform\([^)]*\), ALARM\);/,
    );
    const activity = java("MainActivity.java");
    const registered = activity.indexOf("registerPlugin(AlertVibrationPlugin.class)");
    expect(registered).toBeGreaterThan(-1);
    expect(registered).toBeLessThan(activity.indexOf("super.onCreate("));
  });

  it.each([
    [true, 1, 0],
    [false, 0, 1],
  ])("T21 the alert vibrates natively only in the app (native %s)", async (on, app, web) => {
    native.on = on;
    const webVibrate = vi.fn(() => true);
    vi.stubGlobal("navigator", { vibrate: webVibrate });
    vi.resetModules();
    const { alertSound } = await import("./alert-sound");
    alertSound().start();
    expect(native.plugin.vibrate).toHaveBeenCalledTimes(app);
    expect(webVibrate).toHaveBeenCalledTimes(web);
    alertSound().stop();
  });
});
