import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import type * as AlertSoundModule from "@/lib/alert-sound";
import type { AlertSound, AlertSoundEnv } from "@/lib/alert-sound";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const platform = vi.hoisted(() => ({ native: false }));
let sound: AlertSound;

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => platform.native },
  registerPlugin: () => ({}),
}));
vi.mock("@/lib/alert-sound", async (original) => ({
  ...(await original<typeof AlertSoundModule>()),
  alertSound: () => sound,
}));

const { createAlertSound } = await import("@/lib/alert-sound");
const { EnableSound } = await import("./enable-sound");

/** A context that `resume()` starts, or that stays silent for good when the device blocks it. */
function contextThat(allows: boolean) {
  return class {
    state = "suspended";
    onstatechange: (() => void) | null = null;
    resume() {
      if (!allows) return new Promise<void>(() => {});
      this.state = "running";
      return Promise.resolve();
    }
  } as unknown as NonNullable<AlertSoundEnv["AudioContextCtor"]>;
}

let root: Root;
let host: HTMLElement;

const mount = async (native: boolean, allows: boolean) => {
  platform.native = native;
  sound = createAlertSound({ AudioContextCtor: contextThat(allows), vibrate: undefined });
  await act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <EnableSound />
      </IntlProvider>,
    );
  });
};
const button = () => host.querySelector("button");
const pass = async (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("LIV-03 the sound of the mission alert", () => {
  it("T21 Android: the sound is allowed with no tap and the button never shows", async () => {
    await mount(true, true);
    expect(button()).toBeNull();
    expect(sound.getSnapshot().unlocked).toBe(true);
    await pass(5000);
    expect(button()).toBeNull();
  });

  it("T21 Android: the button is offered when the sound does not start by itself", async () => {
    await mount(true, false);
    expect(button()).toBeNull();
    await pass(1000);
    expect(button()?.textContent).toBe(messages.fr.driverApp.sound.enable);
  });

  it("T21 browser and iPhone: the button waits for the tap, then goes", async () => {
    await mount(false, true);
    await pass(5000);
    expect(sound.getSnapshot().unlocked).toBe(false);
    expect(button()?.textContent).toBe(messages.fr.driverApp.sound.enable);
    await act(async () => button()?.click());
    expect(button()).toBeNull();
  });

  it("T21 the Android manifest asks for the vibration", () => {
    const manifest = readFileSync(
      path.resolve(import.meta.dirname, "../../android/app/src/main/AndroidManifest.xml"),
      "utf8",
    ).replace(/<!--[\s\S]*?-->/g, "");
    expect(manifest).toContain('<uses-permission android:name="android.permission.VIBRATE" />');
  });
});
