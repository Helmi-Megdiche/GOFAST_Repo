import type { Credentials } from "../http/session.ts";

export const LIVE_PROTOCOL = "fastgo.live.v1";
const BEARER_PREFIX = "fastgo.bearer.";

/** `Sec-WebSocket-Protocol`: a comma list, trimmed. */
export function parseSubprotocols(header: string | undefined): string[] {
  return (header ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    if (!name || name in out) continue;
    const raw = part.slice(i + 1).trim();
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

export type Handshake =
  ({ kind: "bearer" | "cookie" } & Omit<Credentials, "accepts">) | { kind: "bad" };

/**
 * A `fastgo.bearer.<id>` subprotocol (with `fastgo.live.v1` beside it) is one of the Android apps: the bearer is read and the cookie
 * is not. Otherwise the cookie. A bearer without the protocol name is a malformed handshake.
 */
export function readCredentials(headers: {
  cookie?: string;
  "sec-websocket-protocol"?: string;
}): Handshake {
  const protocols = parseSubprotocols(headers["sec-websocket-protocol"]);
  const bearer = protocols.find((p) => p.startsWith(BEARER_PREFIX));
  if (bearer !== undefined) {
    if (!protocols.includes(LIVE_PROTOCOL)) return { kind: "bad" };
    return { kind: "bearer", cookies: {}, bearer: bearer.slice(BEARER_PREFIX.length) };
  }
  return { kind: "cookie", cookies: parseCookies(headers.cookie), bearer: null };
}
