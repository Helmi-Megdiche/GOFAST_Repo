import { afterEach, describe, expect, it, vi } from "vitest";
import config, { resolveWebDir } from "../capacitor.config";

describe("capacitor.config (GH-49: app id of the driver app)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses the ruled app id and no server override", () => {
    expect(config.appId).toBe("tn.gofast.driver");
    expect(config.appName).toBe("GOFAST Livreur");
    expect(config.server).toBeUndefined();
  });

  it("SystemBars writes the Android insets into CSS variables (phone test, 10 Dec: the default left the top bar under the status bar)", () => {
    expect(config.plugins?.SystemBars).toEqual({ insetsHandling: "css" });
  });

  it("T13 LIV-02 uses the legacy bridge: the message one stops after about 5 minutes in the background", () => {
    expect(config.android?.useLegacyBridge).toBe(true);
  });

  it("T13 LIV-02 no Capacitor log: the debug one would print every position", () => {
    expect(config.loggingBehavior).toBe("none");
  });

  it("the web dir is dist when FG_CAP_WEBDIR is not set, or empty (RV-43)", () => {
    expect(resolveWebDir(undefined)).toBe("dist");
    expect(resolveWebDir("")).toBe("dist");
    vi.stubEnv("FG_CAP_WEBDIR", "");
    expect(config.webDir).toBe("dist");
  });

  it("accepts only dist and dist-devapk", () => {
    expect(resolveWebDir("dist")).toBe("dist");
    expect(resolveWebDir("dist-devapk")).toBe("dist-devapk");
  });

  it.each([
    "dist-e2e",
    "dist/",
    "./dist",
    "../dist",
    "build",
    "DIST",
    " dist",
    "dist-devapk/",
    "/tmp/x",
  ])("refuses %j with an error that names the allowed values", (value) => {
    expect(() => resolveWebDir(value)).toThrow(/FG_CAP_WEBDIR.*dist.*dist-devapk/);
  });

  it("the config itself reads the variable: dist-devapk is used, a wrong value stops the load", async () => {
    vi.stubEnv("FG_CAP_WEBDIR", "dist-devapk");
    vi.resetModules();
    expect((await import("../capacitor.config")).default.webDir).toBe("dist-devapk");
    vi.stubEnv("FG_CAP_WEBDIR", "dist-e2e");
    vi.resetModules();
    await expect(import("../capacitor.config")).rejects.toThrow(/FG_CAP_WEBDIR/);
  });
});
