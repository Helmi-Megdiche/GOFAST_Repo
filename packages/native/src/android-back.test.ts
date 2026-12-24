import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ value: true }));
const plugin = vi.hoisted(() => ({
  listener: null as null | (() => void),
  removed: vi.fn(),
  exitApp: vi.fn(() => Promise.resolve()),
  minimizeApp: vi.fn(() => Promise.resolve()),
}));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => native.value } }));
vi.mock("@capacitor/app", () => ({
  App: {
    addListener: vi.fn((_event: string, cb: () => void) => {
      plugin.listener = cb;
      return Promise.resolve({ remove: plugin.removed });
    }),
    exitApp: plugin.exitApp,
    minimizeApp: plugin.minimizeApp,
  },
}));

const { installAndroidBack } = await import("./android-back");
const { App } = await import("@capacitor/app");

const actions = { alertOpen: vi.fn(), canGoBack: vi.fn(), goBack: vi.fn() };
const press = () => plugin.listener?.();

beforeEach(() => {
  native.value = true;
  plugin.listener = null;
  vi.clearAllMocks();
  actions.alertOpen.mockReturnValue(false);
  actions.canGoBack.mockReturnValue(false);
});

describe("Android back button (native app only)", () => {
  it("listens to backButton", () => {
    installAndroidBack(actions);
    expect(App.addListener).toHaveBeenCalledWith("backButton", expect.any(Function));
  });

  it("an open AL05 alert: nothing happens (it is answered, like Escape does nothing)", () => {
    actions.alertOpen.mockReturnValue(true);
    actions.canGoBack.mockReturnValue(true);
    installAndroidBack(actions);
    press();
    expect(actions.goBack).not.toHaveBeenCalled();
    expect(plugin.exitApp).not.toHaveBeenCalled();
  });

  it("APP-01 with no alert rule, Back goes back", () => {
    actions.canGoBack.mockReturnValue(true);
    installAndroidBack({ canGoBack: actions.canGoBack, goBack: actions.goBack });
    press();
    expect(actions.goBack).toHaveBeenCalledTimes(1);
  });

  it("with a previous screen it goes back one screen and does not exit", () => {
    actions.canGoBack.mockReturnValue(true);
    installAndroidBack(actions);
    press();
    expect(actions.goBack).toHaveBeenCalledTimes(1);
    expect(plugin.exitApp).not.toHaveBeenCalled();
  });

  it("T13 LIV-02 on the first screen it minimizes: the app must not end, or the position of the duty period would", () => {
    installAndroidBack(actions);
    press();
    expect(plugin.minimizeApp).toHaveBeenCalledTimes(1);
    expect(plugin.exitApp).not.toHaveBeenCalled();
    expect(actions.goBack).not.toHaveBeenCalled();
  });

  it("the remover removes the listener", async () => {
    const remove = installAndroidBack(actions);
    remove();
    await Promise.resolve();
    await Promise.resolve();
    expect(plugin.removed).toHaveBeenCalledTimes(1);
  });

  it("not native (browser, iPhone PWA): no listener at all", () => {
    native.value = false;
    const remove = installAndroidBack(actions);
    expect(App.addListener).not.toHaveBeenCalled();
    expect(() => remove()).not.toThrow();
  });
});
