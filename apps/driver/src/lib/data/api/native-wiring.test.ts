import { Capacitor, type HttpOptions, type HttpResponse } from "@capacitor/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNativeWiring } from "./native-wiring";
import { createNativePositions } from "./native-positions";

const plugin = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), remove: vi.fn() }));
vi.mock("@capgo/capacitor-secure-storage", () => ({ SecureStorage: plugin }));

const DRIVER = "22222222-2222-4222-8222-222222222222";
const auth = {
  currentSession: () => ({ driverId: DRIVER, firstName: "S", deviceId: "d", managerPhone: null }),
};
const item = {
  eventId: "a",
  occurredAt: "2026-12-16T10:00:00.000Z",
  lat: 36.8,
  lng: 10.18,
  accuracyM: 10,
};
const request = () =>
  vi.fn(async (_o: HttpOptions): Promise<HttpResponse> => ({
    status: 200,
    data: { recorded: 1, ignored: 0 },
    headers: {},
    url: "",
  }));

afterEach(() => vi.restoreAllMocks());

describe("LIV-01 A1b native wiring", () => {
  it("LIV-01 A1b positions: bearer on the API origin, no redirect, token read on every send", async () => {
    let token: string | null = "tok-1";
    const http = request();
    const wiring = createNativeWiring({
      origin: "https://api.test",
      tokens: { current: () => token },
      http: { request: http },
    });
    const port = createNativePositions(auth, wiring.positions);
    await port.send(DRIVER, [item]);
    token = null;
    await port.send(DRIVER, [item]);
    expect(http.mock.calls[0]![0]).toMatchObject({
      url: "https://api.test/v1/positions",
      disableRedirects: true,
      headers: { Authorization: "Bearer tok-1" },
    });
    expect(http.mock.calls[1]![0].headers).not.toHaveProperty("Authorization");
  });

  it("LIV-01 A1b no origin: positions send nothing and no socket is opened", async () => {
    const http = request();
    const wiring = createNativeWiring({
      origin: null,
      tokens: { current: () => "tok-1" },
      http: { request: http },
    });
    const result = await createNativePositions(auth, wiring.positions).send(DRIVER, [item]);
    expect(result).not.toMatchObject({ kind: "ok" });
    expect(http).not.toHaveBeenCalled();
    expect(wiring.live.protocols()).toBeNull();
  });

  it("LIV-01 A1b live: wss on the API origin, the token in the subprotocols and never in the URL", () => {
    let token: string | null = "tok-1";
    const wiring = createNativeWiring({
      origin: "https://api.test",
      tokens: { current: () => token },
    });
    expect(wiring.live.url()).toBe("wss://api.test/v1/live");
    expect(wiring.live.protocols()).toEqual(["fastgo.live.v1", "fastgo.bearer.tok-1"]);
    token = "tok-2";
    expect(wiring.live.protocols()).toEqual(["fastgo.live.v1", "fastgo.bearer.tok-2"]);
    token = null;
    expect(wiring.live.protocols()).toBeNull();
    expect(createNativeWiring({ origin: "http://localhost:4000", tokens: null }).live.url()).toBe(
      "ws://localhost:4000/v1/live",
    );
  });

  it("LIV-01 A1b the mock app in the native shell calls no plugin and needs no origin", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    vi.resetModules();
    const data = await import("..");
    await data.driverAuthPort().restore();
    const { liveChannel } = await import("../live-channel");
    // The mock has no socket to open; the native channel has no origin, so it would open none.
    expect(liveChannel().protocols?.()).toBeNull();
    for (const call of Object.values(plugin)) expect(call).not.toHaveBeenCalled();
  });
});
