import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PWA_THEME_COLOR, PWA_THEME_COLOR_DARK, THEME_SCRIPT, THEME_STORAGE_KEY } from "../index";
import { ThemeButton, ThemeChips, ThemeSync } from "./theme";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The setting of the device, that a test can change. */
const device = {
  dark: false,
  listeners: new Set<() => void>(),
  set(dark: boolean) {
    device.dark = dark;
    device.listeners.forEach((listener) => listener());
  },
};
const html = document.documentElement;
const mode = () => html.dataset.theme;
const stored = () => localStorage.getItem(THEME_STORAGE_KEY);

let root: Root;
const host = document.createElement("div");
const render = () => {
  root = createRoot(host);
  act(() =>
    root.render(
      <>
        <ThemeSync />
        <ThemeButton toDarkLabel="to dark" toLightLabel="to light" />
        <ThemeChips label="Theme" labels={{ auto: "Auto", light: "Light", dark: "Dark" }} />
      </>,
    ),
  );
};
const button = () => host.querySelector<HTMLButtonElement>("[data-theme-button]")!;
const chip = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("[role=group] button")].find(
    (item) => item.textContent === name,
  )!;
const pressed = () =>
  [...host.querySelectorAll("[aria-pressed=true]")].map((item) => item.textContent);
const press = (item: HTMLButtonElement) => act(() => item.click());

beforeEach(() => {
  localStorage.clear();
  delete html.dataset.theme;
  device.dark = false;
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return device.dark;
    },
    addEventListener: (_: string, listener: () => void) => device.listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => device.listeners.delete(listener),
  }));
  document.head.innerHTML = `<meta name="theme-color" content="${PWA_THEME_COLOR}">`;
  document.body.append(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("T35 light and dark mode (ESP-07)", () => {
  it("follows the device, also when it changes, until the person chooses", () => {
    render();
    expect([mode(), pressed()]).toEqual(["light", ["Auto"]]);
    act(() => device.set(true));
    expect([mode(), button().ariaLabel ?? button().getAttribute("aria-label")]).toEqual([
      "dark",
      "to light",
    ]);
    press(chip("Light"));
    expect([mode(), stored(), pressed()]).toEqual(["light", "light", ["Light"]]);
    act(() => device.set(false));
    act(() => device.set(true));
    expect(mode()).toBe("light");
    press(chip("Auto"));
    expect([mode(), stored()]).toEqual(["dark", null]);
  });

  it("the button turns the mode around, and back on the mode of the device it is automatic again", () => {
    render();
    press(button());
    expect([mode(), stored()]).toEqual(["dark", "dark"]);
    press(button());
    expect([mode(), stored()]).toEqual(["light", null]);
  });

  it("follows a choice made in another tab", () => {
    render();
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY }));
    });
    expect([mode(), pressed()]).toEqual(["dark", ["Dark"]]);
  });

  it("colours the browser bar", () => {
    const bar = () => document.querySelector("meta[name=theme-color]")!.getAttribute("content");
    render();
    press(chip("Dark"));
    expect(bar()).toBe(PWA_THEME_COLOR_DARK);
    press(chip("Light"));
    expect(bar()).toBe(PWA_THEME_COLOR);
  });

  it("still works when the storage is blocked", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    render();
    press(chip("Dark"));
    expect([mode(), pressed()]).toEqual(["dark", ["Dark"]]);
    press(chip("Auto"));
    expect(mode()).toBe("light");
  });

  it.each([
    [null, false, "light"],
    [null, true, "dark"],
    ["light", true, "light"],
    ["dark", false, "dark"],
    ["nonsense", true, "dark"],
  ])("the first script: stored %s, device dark %s, gives %s", (value, dark, expected) => {
    render();
    delete html.dataset.theme;
    device.dark = dark;
    if (value) localStorage.setItem(THEME_STORAGE_KEY, value);
    new Function(THEME_SCRIPT)();
    expect(mode()).toBe(expected);
  });
});
