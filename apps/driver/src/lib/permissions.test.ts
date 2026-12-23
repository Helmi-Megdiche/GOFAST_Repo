import { describe, expect, it, vi } from "vitest";
import { createAndroidPermissions, createWebPermissions, type WebEnv } from "./permissions";

function env(over: Partial<WebEnv> = {}): WebEnv {
  return {
    query: vi.fn(async () => "prompt" as const),
    getCurrentPosition: vi.fn((ok) => ok()),
    getUserMedia: vi.fn(async () => ({ getTracks: () => [] })),
    notification: undefined,
    ...over,
  };
}

describe("LIV-02 browser permissions", () => {
  it("LIV-02 maps the query states; no Notification means missing", async () => {
    const port = createWebPermissions(
      env({ query: async (name) => (name === "geolocation" ? "granted" : "denied") }),
    );
    expect(await port.check()).toEqual({
      location: "granted",
      camera: "blocked",
      notifications: "missing",
    });
    expect(port.openSettings).toBeUndefined();
  });

  it("LIV-02 a missing or throwing query is 'ask'", async () => {
    for (const query of [undefined, async () => Promise.reject(new TypeError("camera"))]) {
      const port = createWebPermissions(env({ query }));
      expect(await port.check()).toMatchObject({ location: "ask", camera: "ask" });
    }
  });

  it("LIV-02 a location grant is remembered even when the query keeps saying prompt", async () => {
    const e = env();
    const port = createWebPermissions(e);
    expect((await port.request("location")).location).toBe("granted");
    expect((await port.check()).location).toBe("granted");
    expect(e.getCurrentPosition).toHaveBeenCalledTimes(1);
  });

  it("LIV-02 a refused location is blocked; a position that cannot be found is not a refusal", async () => {
    const refused = createWebPermissions(env({ getCurrentPosition: (_ok, fail) => fail(1) }));
    expect((await refused.request("location")).location).toBe("blocked");
    const lost = createWebPermissions(env({ getCurrentPosition: (_ok, fail) => fail(2) }));
    expect((await lost.request("location")).location).toBe("ask");
  });

  it("LIV-05 the camera stream is stopped at once", async () => {
    const stop = vi.fn();
    const port = createWebPermissions(
      env({ getUserMedia: async () => ({ getTracks: () => [{ stop }, { stop }] }) }),
    );
    expect((await port.request("camera")).camera).toBe("granted");
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("LIV-05 a refused camera is blocked; no camera API is missing", async () => {
    const refused = createWebPermissions(
      env({
        getUserMedia: async () =>
          Promise.reject(Object.assign(new Error(), { name: "NotAllowedError" })),
      }),
    );
    expect((await refused.request("camera")).camera).toBe("blocked");
    const none = createWebPermissions(env({ getUserMedia: undefined }));
    expect((await none.check()).camera).toBe("missing");
  });

  it("LIV-03 notifications follow Notification.permission", async () => {
    const notification = {
      permission: "default" as NotificationPermission,
      requestPermission: vi.fn(async () => {
        notification.permission = "denied";
        return notification.permission;
      }),
    };
    const port = createWebPermissions(env({ notification }));
    expect((await port.check()).notifications).toBe("ask");
    expect((await port.request("notifications")).notifications).toBe("blocked");
  });
});

describe("LIV-02 Android permissions", () => {
  it("LIV-02 is the plugin", async () => {
    const states = { location: "approximate", notifications: "ask", camera: "granted" } as const;
    const plugin = {
      check: vi.fn(async () => states),
      request: vi.fn(async (_o: { name: string }) => states),
      openSettings: vi.fn(async () => {}),
    };
    const port = createAndroidPermissions(plugin);
    expect(await port.check()).toEqual(states);
    expect(await port.request("camera")).toEqual(states);
    expect(plugin.request).toHaveBeenCalledWith({ name: "camera" });
    await port.openSettings?.();
    expect(plugin.openSettings).toHaveBeenCalled();
  });
});
