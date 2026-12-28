// @vitest-environment node
// APP-01: which build holds the staging pass (vite.config.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { STAGING_PASS_ERROR } from "@fastgo/native/staging-pass";
import viteConfig, { stagingPassDefine } from "../vite.config.ts";

const PASS = "a".repeat(64);

describe("APP-01 staging pass: the define", () => {
  afterEach(() => void vi.unstubAllEnvs());

  it("APP-01 a DEV build on the API holds it, or none when unset", () => {
    expect(stagingPassDefine({ dev: true, mock: false, value: PASS })).toBe(PASS);
    expect(stagingPassDefine({ dev: true, mock: false, value: undefined })).toBe("");
    expect(stagingPassDefine({ dev: true, mock: false, value: "" })).toBe("");
  });

  it.each([
    ["a release build", false, false],
    ["a mock build", true, true],
  ])("APP-01 %s never holds it, whatever it is", (_name, dev, mock) => {
    for (const value of [PASS, "not-a-pass", undefined])
      expect(stagingPassDefine({ dev, mock, value })).toBe("");
  });

  it("APP-01 a malformed value stops a DEV build without being printed", () => {
    const value = `Z${"b".repeat(63)}`;
    let message = "";
    try {
      stagingPassDefine({ dev: true, mock: false, value });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(STAGING_PASS_ERROR);
    expect(message).not.toContain("bbbb");
  });

  it.each([
    ["1", `"${PASS}"`],
    ["", '""'],
  ])("APP-01 vite build with VITE_FG_DEV=%j defines %s", (devFlag, defined) => {
    vi.stubEnv("FG_STAGING_PASS", PASS);
    vi.stubEnv("VITE_FG_DEV", devFlag);
    vi.stubEnv("VITE_FG_MOCK", "");
    const config = viteConfig({ command: "build", mode: "production" });
    expect(config.define?.__FG_STAGING_PASS__).toBe(defined);
  });
});
