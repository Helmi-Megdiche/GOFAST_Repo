import { afterEach, describe, expect, it, vi } from "vitest";
import { Capacitor } from "@capacitor/core";
import { phonePlatform } from "./platform";

afterEach(() => vi.restoreAllMocks());

const agent = (ua: string, touch = 0) => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
  Object.defineProperty(navigator, "maxTouchPoints", { value: touch, configurable: true });
};

describe("LIV-01 phonePlatform", () => {
  it.each([
    ["android", "android"],
    ["ios", "ios"],
  ] as const)("LIV-01 the native %s app says %s", (native, expected) => {
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue(native);
    agent("Mozilla/5.0 (Windows)");
    expect(phonePlatform()).toBe(expected);
  });

  it.each([
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", 0, "ios"],
    ["Mozilla/5.0 (iPad)", 0, "ios"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5, "ios"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0, "android"],
    ["Mozilla/5.0 (Linux; Android 15)", 5, "android"],
  ])("LIV-01 web %s (%i touch points) is %s", (ua, touch, expected) => {
    agent(ua, touch);
    expect(phonePlatform()).toBe(expected);
  });
});
