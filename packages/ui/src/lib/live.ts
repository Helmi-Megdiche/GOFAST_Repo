/**
 * The client of the live channel `/v1/live` (packages/contract/live.md), shared by the driver app (LIVE3) and the website (XC4). The server
 * sends `ready`, `heartbeat`, `resync` and `event` frames; the client sends nothing. After `ready` and `resync`, and on each event it
 * knows, the app reads its state again by REST: what it shows comes from that read, never from the frame.
 *
 * Sign-in: the session cookie, as the REST calls (same origin); in the Android app, the bearer token in the subprotocols. Close 4401 = the session ended: no retry, the app asks its own session again.
 * Any other close, or nothing heard for two heartbeats: reconnect after 1 s doubling to 30 s, with jitter (provisional, live.md).
 */
/** `LiveMessage` of packages/contract/schemas/live.yaml (this package does not depend on the contract). */
export type LiveMessage =
  | { type: "ready"; at: string; heartbeat_seconds: number }
  | { type: "heartbeat"; at: string }
  | { type: "resync"; at: string }
  | { type: "event"; id: string; name: string; at: string; data: Record<string, unknown> };

/** The part of a browser WebSocket the channel uses (tests pass a fake). */
export type LiveSocket = {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(code?: number, reason?: string): void;
};

export const LIVE_PROTOCOL = "fastgo.live.v1";
export const CLOSE_SESSION_ENDED = 4401;
/** Before `ready` tells the real value. */
const DEFAULT_HEARTBEAT_S = 25;
export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;
/** How many event ids are kept to ignore a repeat (events are at least once). */
const SEEN_IDS = 200;

export type LiveOptions = {
  url: string;
  createSocket?: (url: string, protocols: string[]) => LiveSocket;
  /** Read at each connection (the bearer token of the Android app). Null: no socket now, retry with the backoff. */
  protocols?: () => string[] | null;
  /** `ready` or `resync`: read the state again. */
  onSync(): void;
  /** One event, never twice for the same id. */
  onEvent(name: string, data: Record<string, unknown>): void;
  /** Close 4401: the session is over; the channel stops. */
  onSessionEnded(): void;
  /** True once `ready` came, false when the socket is gone. */
  onConnectedChange?(connected: boolean): void;
  /** 0 to 1, for the jitter. */
  random?: () => number;
};

/** The URL of the live channel on the API's origin (the page's own in the browser). */
export function liveUrl(location: { protocol: string; host: string } = window.location): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/live`;
}

/** The wait before attempt `n` (0 = the first retry): 1 s doubling to 30 s, then between half and all of it. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const full = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.max(0, attempt));
  return Math.round(full * (0.5 + random() / 2));
}

/** Reads one frame; anything that is not a known frame is null (ignored). */
export function parseFrame(raw: unknown): LiveMessage | null {
  if (typeof raw !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const frame = value as { type?: unknown; id?: unknown; name?: unknown; data?: unknown };
  switch (frame.type) {
    case "ready":
    case "heartbeat":
    case "resync":
      return value as LiveMessage;
    case "event":
      return typeof frame.id === "string" &&
        typeof frame.name === "string" &&
        !!frame.data &&
        typeof frame.data === "object"
        ? (value as LiveMessage)
        : null;
    default:
      return null;
  }
}

export function connectLive(options: LiveOptions): { close(): void } {
  const create =
    options.createSocket ??
    ((url: string, protocols: string[]) => new WebSocket(url, protocols) as unknown as LiveSocket);
  const random = options.random ?? Math.random;
  const seen: string[] = [];
  let socket: LiveSocket | null = null;
  let attempt = 0;
  let stopped = false;
  let connected = false;
  let heartbeatMs = DEFAULT_HEARTBEAT_S * 1000;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  const setConnected = (value: boolean) => {
    if (connected === value) return;
    connected = value;
    options.onConnectedChange?.(value);
  };
  const drop = () => {
    clearTimeout(watchdog);
    const s = socket;
    socket = null;
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      try {
        s.close();
      } catch {
        // already closed
      }
    }
    setConnected(false);
  };
  const again = () => {
    drop();
    if (stopped) return;
    clearTimeout(retry);
    retry = setTimeout(open, backoffMs(attempt, random));
    attempt += 1;
  };
  // Nothing heard for two heartbeats: the connection is dead even if no close came.
  const arm = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(again, 2 * heartbeatMs);
  };
  function open() {
    if (stopped) return;
    let s: LiveSocket;
    try {
      const protocols = options.protocols ? options.protocols() : [LIVE_PROTOCOL];
      if (protocols === null) {
        again();
        return;
      }
      s = create(options.url, protocols);
    } catch {
      again();
      return;
    }
    socket = s;
    arm();
    s.onmessage = (event) => {
      const frame = parseFrame(event.data);
      if (!frame) return;
      arm();
      if (frame.type === "ready") {
        heartbeatMs = Math.max(1, frame.heartbeat_seconds) * 1000;
        attempt = 0;
        arm();
        setConnected(true);
        options.onSync();
      } else if (frame.type === "resync") {
        options.onSync();
      } else if (frame.type === "event") {
        if (seen.includes(frame.id)) return;
        seen.push(frame.id);
        if (seen.length > SEEN_IDS) seen.shift();
        options.onEvent(frame.name, frame.data);
      }
    };
    s.onclose = (event) => {
      if (event.code === CLOSE_SESSION_ENDED) {
        stopped = true;
        drop();
        options.onSessionEnded();
        return;
      }
      again();
    };
    // A failed handshake (401, 403) shows only as an error then a close 1006: the close retries with the backoff; a 401 on the next REST
    // read signs the driver out (live.md).
    s.onerror = () => undefined;
  }

  open();
  return {
    close() {
      stopped = true;
      clearTimeout(retry);
      drop();
    },
  };
}
