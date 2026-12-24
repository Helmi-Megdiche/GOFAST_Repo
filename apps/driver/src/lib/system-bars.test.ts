import { beforeEach, expect, it, vi } from "vitest";
import { chooseTheme, watchTheme } from "@fastgo/ui";

const native = vi.hoisted(() => ({ on: true, setStyle: vi.fn(async () => undefined) }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => native.on },
  SystemBars: { setStyle: native.setStyle },
  SystemBarsStyle: { Dark: "DARK", Light: "LIGHT" },
}));
import { followThemeOnSystemBars } from "./system-bars";

const phone = { dark: false, change: () => undefined as void };
const styles = () => native.setStyle.mock.calls.map((call) => (call as unknown[])[0]);

beforeEach(() => {
  native.setStyle.mockClear();
  phone.dark = false;
  window.matchMedia = vi.fn(() => ({
    get matches() {
      return phone.dark;
    },
    addEventListener: (_: string, listener: () => void) => (phone.change = listener),
    removeEventListener: () => undefined,
  })) as never;
});

it("ESP-07: nothing on the web; on Android the bars follow the choice, and the phone while it is automatic", () => {
  native.on = false;
  followThemeOnSystemBars();
  chooseTheme("dark");
  expect(native.setStyle).not.toHaveBeenCalled();
  chooseTheme("auto");

  native.on = true;
  followThemeOnSystemBars();
  const stop = watchTheme();
  expect(styles()).toEqual([{ style: "LIGHT" }]);
  phone.dark = true;
  phone.change();
  expect(styles().at(-1)).toEqual({ style: "DARK" });
  chooseTheme("dark");
  expect(styles()).toHaveLength(2);
  chooseTheme("light");
  expect(styles().at(-1)).toEqual({ style: "LIGHT" });
  chooseTheme("auto");
  expect(styles().at(-1)).toEqual({ style: "DARK" });
  stop();
});
