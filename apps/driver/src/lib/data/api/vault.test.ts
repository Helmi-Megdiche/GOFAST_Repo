import { Capacitor } from "@capacitor/core";
import { createSessionToken } from "@fastgo/native/session-token";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDriverVault } from "./vault";

const plugin = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), remove: vi.fn() }));
vi.mock("@capgo/capacitor-secure-storage", () => ({ SecureStorage: plugin }));

afterEach(() => vi.restoreAllMocks());

describe("LIV-01 A1b the driver's stored session", () => {
  it("LIV-01 A1b keeps the same key and format", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    await createSessionToken({ vault: createDriverVault(), deviceId: () => "dev-1" }).set("tok-1");
    expect(plugin.set).toHaveBeenCalledWith({
      key: "session",
      prefix: "gofast.driver.",
      value: '{"token":"tok-1","deviceId":"dev-1"}',
    });
  });
});
