import { describe, expect, it } from "vitest";
import { isInstalledApp, type InstallEnv } from "./standalone";

const env = (
  over: Partial<{ standaloneMedia: boolean; navigatorStandalone: boolean }>,
): InstallEnv => ({
  matchMedia: (query) => ({
    matches: query === "(display-mode: standalone)" && !!over.standaloneMedia,
  }),
  navigator: { standalone: over.navigatorStandalone },
});

describe("FE-13 isInstalledApp", () => {
  it("is false in a normal browser tab", () => {
    expect(isInstalledApp(env({}))).toBe(false);
  });

  it("is true when display-mode is standalone (Android, desktop)", () => {
    expect(isInstalledApp(env({ standaloneMedia: true }))).toBe(true);
  });

  it("is true when navigator.standalone is true (iPhone home screen)", () => {
    expect(isInstalledApp(env({ navigatorStandalone: true }))).toBe(true);
  });

  it("is false when navigator.standalone is false", () => {
    expect(isInstalledApp(env({ navigatorStandalone: false }))).toBe(false);
  });

  it("asks for the standalone display mode, nothing else", () => {
    const asked: string[] = [];
    isInstalledApp({
      matchMedia: (query) => (asked.push(query), { matches: false }),
      navigator: {},
    });
    expect(asked).toEqual(["(display-mode: standalone)"]);
  });

  it("is false when matchMedia is missing", () => {
    expect(isInstalledApp({ navigator: {} })).toBe(false);
  });
});
