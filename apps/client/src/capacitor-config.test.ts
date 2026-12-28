import { afterEach, describe, expect, it, vi } from "vitest";
import config, { resolveWebDir } from "../capacitor.config";

afterEach(() => vi.unstubAllEnvs());

describe("APP-01 capacitor.config", () => {
  it("APP-01 app id and name, no server override, no log", () => {
    expect(config.appId).toBe("tn.gofast.client");
    expect(config.appName).toBe("Apex Delivery");
    expect(config.server).toBeUndefined();
    expect(config.android).toBeUndefined();
    expect(config.loggingBehavior).toBe("none");
    expect(config.plugins?.SystemBars).toEqual({ insetsHandling: "css" });
  });

  it("APP-01 only dist and dist-devapk can be copied into the app", () => {
    expect(resolveWebDir(undefined)).toBe("dist");
    expect(resolveWebDir("")).toBe("dist");
    expect(resolveWebDir("dist-devapk")).toBe("dist-devapk");
    expect(() => resolveWebDir("../dist")).toThrow(/FG_CAP_WEBDIR/);
  });
});
