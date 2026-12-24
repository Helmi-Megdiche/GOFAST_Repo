import { beforeEach, expect, it, vi } from "vitest";
import { chooseTheme } from "@fastgo/ui";

const native = vi.hoisted(() => ({ on: true, setStyle: vi.fn(async () => undefined) }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => native.on },
  SystemBars: { setStyle: native.setStyle },
  SystemBarsStyle: { Dark: "DARK", Light: "LIGHT", Default: "DEFAULT" },
}));
import { followThemeOnSystemBars } from "./system-bars";

beforeEach(() => {
  native.setStyle.mockClear();
  window.matchMedia = vi.fn(() => ({ matches: false })) as never;
});

it("ESP-07: nothing on the web, the choice reaches the phone's bars on Android", () => {
  native.on = false;
  followThemeOnSystemBars();
  chooseTheme("dark");
  expect(native.setStyle).not.toHaveBeenCalled();
  chooseTheme("auto");

  native.on = true;
  followThemeOnSystemBars();
  for (const choice of ["dark", "dark", "light", "auto"] as const) chooseTheme(choice);
  expect(native.setStyle.mock.calls).toEqual([
    [{ style: "DARK" }],
    [{ style: "LIGHT" }],
    [{ style: "DEFAULT" }],
  ]);
});
