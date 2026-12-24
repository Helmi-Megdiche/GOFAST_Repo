import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setApiTransport } from "./client";
import { connectAccountLive } from "./live";

const sockets: FakeSocket[] = [];
class FakeSocket {
  onopen = null;
  onmessage = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror = null;
  close = vi.fn();
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    sockets.push(this);
  }
}
const handlers = { onSync: vi.fn(), onEvent: vi.fn(), onSessionEnded: vi.fn() };
let token: string | null;
const app = () =>
  setApiTransport({
    baseUrl: "https://api.test",
    fetch: vi.fn(),
    live: {
      url: "wss://api.test/v1/live",
      protocols: () => (token ? ["fastgo.live.v1", `fastgo.bearer.${token}`] : null),
    },
  });

beforeEach(() => {
  vi.useFakeTimers();
  sockets.length = 0;
  token = "tok-1";
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("window", { location: { protocol: "https:", host: "site.test" } });
});
afterEach(() => {
  setApiTransport(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const lose = async () => {
  sockets.at(-1)!.onclose?.({ code: 1006 });
  // past the first retry (1 s at most), before the silence watchdog
  await vi.advanceTimersByTimeAsync(1_500);
};

describe("APP-05 the live channel", () => {
  it("APP-05 on the website: the page's origin, no token", () => {
    connectAccountLive(handlers).close();
    expect(sockets.map((s) => [s.url, s.protocols])).toEqual([
      ["wss://site.test/v1/live", ["fastgo.live.v1"]],
    ]);
  });

  it("APP-05 in the app: the API's origin with the token, and again after a loss", async () => {
    app();
    const channel = connectAccountLive(handlers);
    await lose();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toBe("wss://api.test/v1/live");
    expect(sockets[1]!.protocols).toEqual(["fastgo.live.v1", "fastgo.bearer.tok-1"]);
    channel.close();
  });

  it.each([null, "tok-2"])(
    "APP-05 in the app: no new socket once the token is %s",
    async (next) => {
      app();
      connectAccountLive(handlers);
      token = next;
      await lose();
      token = "tok-1";
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sockets).toHaveLength(1);
    },
  );

  it("APP-05 in the app: no token, no socket", async () => {
    app();
    token = null;
    connectAccountLive(handlers);
    token = "tok-1";
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveLength(0);
  });
});
