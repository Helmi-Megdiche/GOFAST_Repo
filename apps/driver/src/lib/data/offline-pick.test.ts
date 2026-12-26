import { afterEach, describe, expect, it, vi } from "vitest";

const importIndex = async (platform: string, domains: string) => {
  vi.resetModules();
  vi.stubEnv("VITE_FG_API_DOMAINS", domains);
  vi.doMock("@capacitor/core", () => ({
    Capacitor: { getPlatform: () => platform, isNativePlatform: () => platform !== "web" },
    CapacitorHttp: {},
    registerPlugin: () => ({}),
  }));
  return import("./index");
};
const load = async (platform: string, domains: string) =>
  (await importIndex(platform, domains)).offlineMissions();

const vault = vi.hoisted(() => ({
  read: vi.fn(async () => null),
  write: vi.fn(async () => {}),
  clear: vi.fn(async () => {}),
}));
vi.mock("./api/web-vault", () => ({ createWebVault: () => vault }));

describe("LIV-10 #612 where the offline copy exists", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    Reflect.deleteProperty(navigator, "standalone");
  });

  it("LIV-10 #612 in the Android app signed in on the API, not in the browser nor on the mock", async () => {
    expect(await load("android", "auth,missions")).not.toBeNull();
    expect(await load("web", "auth,missions")).toBeNull();
    expect(await load("android", "")).toBeNull();
  });

  it("LIV-01 ZC2 in the web app installed on the home screen and signed in on the API, not on the mock", async () => {
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
    expect(await load("web", "auth,missions")).not.toBeNull();
    expect(await load("web", "")).toBeNull();
  });

  it("LIV-01 ZC2 a browser tab writes no copy, but wipes the installed app's at a sign-in and at a sign-out (they share the storage outside the iPhone)", async () => {
    const auth = (await importIndex("web", "auth,missions")).driverAuthPort();
    const answer = (status: number, body?: unknown) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(body ? JSON.stringify(body) : null, {
              status,
              headers: { "content-type": "application/json" },
            }),
        ),
      );
    answer(201, {
      driver_id: "d1",
      first_name: "Sami",
      on_duty: false,
      manager_phone: null,
      pin_changed_at: null,
    });
    expect((await auth.signIn("2468")).ok).toBe(true);
    expect(vault.clear).toHaveBeenCalledTimes(1);
    answer(204);
    expect(await auth.signOut()).toEqual({ ok: true });
    expect(vault.clear).toHaveBeenCalledTimes(2);
    expect(vault.write).not.toHaveBeenCalled();
  });
});
