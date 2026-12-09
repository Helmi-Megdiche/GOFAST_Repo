import { describe, expect, it } from "vitest";
import config from "../capacitor.config";

describe("capacitor.config (GH-49: app id of the driver app)", () => {
  it("uses the ruled app id, the dist web dir and no server override", () => {
    expect(config.appId).toBe("tn.gofast.driver");
    expect(config.appName).toBe("GOFAST Livreur");
    expect(config.webDir).toBe("dist");
    expect(config.server).toBeUndefined();
  });
});
