import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ value: false }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => native.value } }));

/** A fake of the browser's service worker objects. */
function browser({ waiting = false, controlled = true } = {}) {
  const worker = { postMessage: vi.fn() };
  const registration = Object.assign(new EventTarget(), {
    waiting: waiting ? worker : (null as typeof worker | null),
    installing: null as (EventTarget & { state: string }) | null,
    update: vi.fn(async () => {}),
  });
  const container = Object.assign(new EventTarget(), {
    controller: controlled ? { postMessage: vi.fn() } : null,
    register: vi.fn(async () => registration),
  });
  Object.defineProperty(navigator, "serviceWorker", { value: container, configurable: true });
  /** A new version finished installing. */
  const install = () => {
    const installing = Object.assign(new EventTarget(), { state: "installing" });
    registration.installing = installing;
    registration.dispatchEvent(new Event("updatefound"));
    installing.state = "installed";
    registration.waiting = worker;
    installing.dispatchEvent(new Event("statechange"));
  };
  const takeOver = () => container.dispatchEvent(new Event("controllerchange"));
  /** The worker asked for leaves "waiting" while it activates, before it takes the page over. */
  const activating = () => {
    registration.waiting = null;
    registration.installing!.state = "activating";
    registration.installing!.dispatchEvent(new Event("statechange"));
  };
  return { container, registration, worker, install, activating, takeOver };
}

const reload = vi.fn();
const load = async () => import("./app-update");
let root: Root | null = null;

async function mount(idle: boolean) {
  const { useAppUpdate } = await load();
  const Screen = ({ idle: value }: { idle: boolean }) => {
    useAppUpdate(value);
    return null;
  };
  root ??= createRoot(document.createElement("div"));
  await act(async () => root!.render(createElement(Screen, { idle })));
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("PROD", true);
  reload.mockReset();
  native.value = false;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  vi.unstubAllEnvs();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("ZC2 how a new version reaches the phone", () => {
  it("LIV-10 registers /sw.js past the HTTP cache", async () => {
    const b = browser();
    await (await load()).startServiceWorker(reload);
    expect(b.container.register).toHaveBeenCalledWith("/sw.js", { updateViaCache: "none" });
  });

  it.each(["the Android app", "a dev server"])("LIV-10 registers nothing in %s", async (where) => {
    const b = browser();
    if (where === "the Android app") native.value = true;
    else vi.stubEnv("PROD", false);
    await (await load()).startServiceWorker(reload);
    expect(b.container.register).not.toHaveBeenCalled();
  });

  it("LIV-10 a refused registration is silent", async () => {
    const b = browser();
    b.container.register.mockRejectedValueOnce(new Error("no"));
    await expect((await load()).startServiceWorker(reload)).resolves.toBeUndefined();
  });

  it("LIV-10 a version that waits at launch is activated and the page reloaded once", async () => {
    const b = browser({ waiting: true });
    await (await load()).startServiceWorker(reload);
    expect(b.worker.postMessage).toHaveBeenCalledWith({ type: "activate" });
    expect(reload).not.toHaveBeenCalled();
    b.takeOver();
    b.takeOver();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each(["pointerdown", "keydown"])(
    "LIV-10 a version that takes over late, after a %s, does not reload the app in service",
    async (type) => {
      const b = browser({ waiting: true });
      await (await load()).startServiceWorker(reload);
      window.dispatchEvent(new Event(type));
      b.takeOver();
      expect(reload).not.toHaveBeenCalled();
    },
  );

  it("LIV-10 a touch before the worker is registered: nothing is asked", async () => {
    const b = browser({ waiting: true });
    const started = (await load()).startServiceWorker(reload);
    window.dispatchEvent(new Event("pointerdown"));
    await started;
    b.takeOver();
    expect(reload).not.toHaveBeenCalled();
  });

  it.each([
    [false, 1],
    [true, 0],
  ])(
    "LIV-10 a version that takes over before the worker is registered (touched: %s): the old page never asks for its files to go, %i reload(s)",
    async (touch, reloads) => {
      const b = browser();
      const next = { postMessage: vi.fn() };
      b.container.register.mockImplementationOnce(async () => {
        b.container.controller = next;
        b.takeOver();
        return b.registration;
      });
      const started = (await load()).startServiceWorker(reload);
      if (touch) window.dispatchEvent(new Event("pointerdown"));
      await started;
      expect(next.postMessage).not.toHaveBeenCalled();
      expect(reload).toHaveBeenCalledTimes(reloads);
    },
  );

  it("LIV-10 a version already installing at launch is applied on the idle PIN screen", async () => {
    const b = browser();
    const installing = Object.assign(new EventTarget(), { state: "installing" });
    b.registration.installing = installing;
    await (await load()).startServiceWorker(reload);
    await mount(true);
    b.registration.waiting = b.worker;
    await act(async () => installing.dispatchEvent(new Event("statechange")));
    expect(b.worker.postMessage).toHaveBeenCalledWith({ type: "activate" });
  });

  it("LIV-10 a launch with nothing waiting asks the worker to remove the older versions", async () => {
    const b = browser();
    await (await load()).startServiceWorker(reload);
    expect(b.container.controller!.postMessage).toHaveBeenCalledWith({ type: "clean" });
  });

  it("LIV-10 the first install claims the page without a reload", async () => {
    const b = browser({ waiting: true, controlled: false });
    await (await load()).startServiceWorker(reload);
    b.takeOver();
    expect(b.worker.postMessage).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("LIV-10 looks for a new version when the app is shown or the network is back", async () => {
    const b = browser();
    b.registration.update.mockRejectedValue(new Error("offline"));
    await (await load()).startServiceWorker(reload);
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(b.registration.update).toHaveBeenCalledTimes(2);
  });

  it("LIV-10 a version that arrives in service waits: no reload", async () => {
    const b = browser();
    await (await load()).startServiceWorker(reload);
    b.install();
    b.takeOver();
    expect(b.worker.postMessage).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("LIV-10 on an idle PIN screen it is applied by itself", async () => {
    const b = browser();
    await (await load()).startServiceWorker(reload);
    await mount(true);
    expect(b.registration.update).toHaveBeenCalled();
    await act(async () => b.install());
    expect(b.worker.postMessage).toHaveBeenCalledWith({ type: "activate" });
    await act(async () => b.activating());
    b.takeOver();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("LIV-10 not while a digit is typed, and not after one was", async () => {
    const b = browser();
    await (await load()).startServiceWorker(reload);
    await mount(false);
    await act(async () => b.install());
    expect(b.worker.postMessage).not.toHaveBeenCalled();
    await mount(true);
    expect(b.worker.postMessage).toHaveBeenCalledTimes(1);
    await mount(false);
    b.takeOver();
    expect(reload).not.toHaveBeenCalled();
  });
});
