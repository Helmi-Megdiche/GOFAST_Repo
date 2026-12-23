import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LIVE_EXPIRED,
  LIVE_HEARTBEAT,
  LIVE_OFFER,
  LIVE_OTHER,
  LIVE_READY,
  LIVE_RESYNC,
} from "./data/fixtures/live-frames";
import {
  BACKOFF_MAX_MS,
  CLOSE_SESSION_ENDED,
  LIVE_PROTOCOL,
  backoffMs,
  connectLive,
  liveUrl,
  parseFrame,
  type LiveSocket,
} from "./live";

class FakeSocket implements LiveSocket {
  onopen: LiveSocket["onopen"] = null;
  onmessage: LiveSocket["onmessage"] = null;
  onclose: LiveSocket["onclose"] = null;
  onerror: LiveSocket["onerror"] = null;
  closed = false;
  constructor(
    public url: string,
    public protocols: string[],
  ) {}
  close() {
    this.closed = true;
  }
  receive(data: string) {
    this.onmessage?.({ data });
  }
  drop(code: number) {
    this.onclose?.({ code });
  }
}

let sockets: FakeSocket[];
const last = () => sockets[sockets.length - 1]!;
const start = (over: Partial<Parameters<typeof connectLive>[0]> = {}) => {
  const calls = {
    onSync: vi.fn(),
    onEvent: vi.fn(),
    onSessionEnded: vi.fn(),
    onConnectedChange: vi.fn(),
  };
  const channel = connectLive({
    url: "wss://livreur.gofast.example/v1/live",
    createSocket: (url, protocols) => {
      const s = new FakeSocket(url, protocols);
      sockets.push(s);
      return s;
    },
    random: () => 1,
    ...calls,
    ...over,
  });
  return { channel, ...calls };
};

beforeEach(() => {
  sockets = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("LIVE3 the driver app on /v1/live", () => {
  it("LIVE3 opens /v1/live on the app's origin with the fastgo.live.v1 subprotocol (the cookie signs in, as REST)", () => {
    expect(liveUrl({ protocol: "https:", host: "livreur.gofast.example" })).toBe(
      "wss://livreur.gofast.example/v1/live",
    );
    expect(liveUrl({ protocol: "http:", host: "127.0.0.1:3010" })).toBe(
      "ws://127.0.0.1:3010/v1/live",
    );
    start();
    expect([last().url, last().protocols]).toEqual([
      "wss://livreur.gofast.example/v1/live",
      [LIVE_PROTOCOL],
    ]);
  });

  it("T42 LIV-03: ready reads the missions again; an offer and its expiry each read them again at once; a heartbeat does not", () => {
    const { onSync, onEvent, onConnectedChange } = start();
    last().receive(LIVE_READY);
    expect(onSync).toHaveBeenCalledTimes(1);
    expect(onConnectedChange).toHaveBeenLastCalledWith(true);
    last().receive(LIVE_HEARTBEAT);
    last().receive(LIVE_OFFER);
    expect(onEvent).toHaveBeenCalledWith(
      "driver.mission",
      expect.objectContaining({ status: "proposed", expires_at: "2026-12-18T20:32:05.120Z" }),
    );
    last().receive(LIVE_EXPIRED);
    expect(onEvent.mock.calls.map((c) => c[1].status)).toEqual(["proposed", "expired"]);
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it("LIVE3 an event already seen (at least once) is ignored; resync reads again; a broken or unknown frame is ignored", () => {
    const { onSync, onEvent } = start();
    last().receive(LIVE_READY);
    last().receive(LIVE_OFFER);
    last().receive(LIVE_OFFER);
    expect(onEvent).toHaveBeenCalledTimes(1);
    last().receive(LIVE_RESYNC);
    expect(onSync).toHaveBeenCalledTimes(2);
    last().receive("{nope");
    last().receive(JSON.stringify({ type: "event", id: "x" }));
    last().receive(JSON.stringify({ type: "hello" }));
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(parseFrame(LIVE_OTHER)).toMatchObject({ name: "order.status" });
  });

  it("LIVE3 close 4401: the session ended, no retry, the app asks for its session", () => {
    const { onSessionEnded, onConnectedChange } = start();
    last().receive(LIVE_READY);
    last().drop(CLOSE_SESSION_ENDED);
    expect(onSessionEnded).toHaveBeenCalledTimes(1);
    expect(onConnectedChange).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(10 * BACKOFF_MAX_MS);
    expect(sockets).toHaveLength(1);
  });

  it("LIVE3 any other close reconnects after 1 s doubling to 30 s with jitter; ready resets the wait", () => {
    expect([0, 1, 2, 5, 9].map((n) => backoffMs(n, () => 1))).toEqual([
      1000, 2000, 4000, 30000, 30000,
    ]);
    expect(backoffMs(0, () => 0)).toBe(500);
    start();
    last().drop(1006);
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    last().drop(1006);
    vi.advanceTimersByTime(1999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    last().receive(LIVE_READY);
    last().drop(1001);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(4);
  });

  it("LIVE3 nothing heard for two heartbeats: the socket is dropped and opened again", () => {
    const { onConnectedChange } = start();
    last().receive(LIVE_READY);
    vi.advanceTimersByTime(49_000);
    last().receive(LIVE_HEARTBEAT);
    vi.advanceTimersByTime(49_999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets[0]!.closed).toBe(true);
    expect(onConnectedChange).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
  });

  it("LIVE3 close() stops the channel for good", () => {
    const { channel } = start();
    last().receive(LIVE_READY);
    channel.close();
    expect(last().closed).toBe(true);
    vi.advanceTimersByTime(10 * BACKOFF_MAX_MS);
    expect(sockets).toHaveLength(1);
  });
});

describe("LIV-01 A1b the live channel with a bearer token", () => {
  it("LIV-01 A1b reads the protocols at each connection; no token: no socket, retry with the backoff", () => {
    let token: string | null = "tok-1";
    start({ protocols: () => (token ? [LIVE_PROTOCOL, `fastgo.bearer.${token}`] : null) });
    expect(last().protocols).toEqual(["fastgo.live.v1", "fastgo.bearer.tok-1"]);
    expect(last().url).not.toContain("tok-1");
    token = null;
    last().drop(1006);
    vi.advanceTimersByTime(BACKOFF_MAX_MS);
    expect(sockets).toHaveLength(1);
    token = "tok-2";
    vi.advanceTimersByTime(BACKOFF_MAX_MS);
    expect(sockets).toHaveLength(2);
    expect(last().protocols).toEqual(["fastgo.live.v1", "fastgo.bearer.tok-2"]);
  });
});
