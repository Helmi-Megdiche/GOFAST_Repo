import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { components } from "@fastgo/contract";
import { Logger } from "@nestjs/common";
import { WebSocket, WebSocketServer } from "ws";
import { sessionKeyOf } from "../auth/crypto.ts";
import { isRedisLost, type Redis } from "../auth/redis.ts";
import { recordError } from "../errors/app-errors.ts";
import { customerRefused, ownOrigin, type StaffAccess, staffRefused } from "../http/door.ts";
import { STATUS_OF, type ErrorCode } from "../http/errors.ts";
import { errorMessage } from "../http/messages.ts";
import type { Actor, Credentials, SessionResolver } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { LIVE_PROTOCOL, readCredentials } from "./credentials.ts";
import { LIVE_CHANNEL, LIVE_ENDED_CHANNEL } from "./outbox-live.ts";
import type { Audience } from "./publish.ts";

type LiveMessage = components["schemas"]["LiveMessage"];

export const CLOSE_SESSION_ENDED = 4401;
export const LIVE_PATH = "/v1/live";
/** How long the sockets get to answer the close of a shutdown before they are cut. */
export const CLOSE_GRACE_MS = 2_000;

export type LiveGateway = {
  close(): Promise<void>;
  /** WC8: the sockets open now, for the metrics. */
  openSockets(): number;
};

type Conn = { actor: Actor; credentials: Credentials; key: string; alive: boolean };

export function startLiveGateway(opts: {
  server: Server;
  sessions: SessionResolver;
  /** A dedicated connection: a subscribed ioredis connection can do nothing else. */
  redisSub: Redis;
  allowedOrigins: string[];
  cookieName: string;
  /** T60: the STAFF_ACCESS setting (door.ts). Required: a caller that forgets it would let staff in by every door. */
  staffAccess: StaffAccess;
  heartbeatMs?: number;
  maxSocketsPerUser?: number;
  now?: () => Date;
  /** LIVE3: called with the actor when the socket opens and at each heartbeat (a driver's phone is stamped present). A failure is ignored. */
  onPresent?: (actor: Actor) => Promise<void>;
}): LiveGateway {
  const { server, sessions, redisSub, allowedOrigins, cookieName, staffAccess } = opts;
  const heartbeatMs = opts.heartbeatMs ?? 25_000;
  const heartbeatSeconds = Math.max(1, Math.round(heartbeatMs / 1000));
  const maxSockets = opts.maxSocketsPerUser ?? PROVISIONAL.liveSocketsPerUser;
  const now = opts.now ?? (() => new Date());
  const present = (actor: Actor) => void opts.onPresent?.(actor).catch(() => undefined);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024,
    handleProtocols: (protocols) => (protocols.has(LIVE_PROTOCOL) ? LIVE_PROTOCOL : false),
  });
  const log = new Logger("live");
  const conns = new Map<WebSocket, Conn>();
  const send = (ws: WebSocket, frame: LiveMessage) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  };

  const refuse = (
    socket: Duplex,
    code: ErrorCode,
    acceptLanguage: string | undefined,
    retryAfterSeconds?: number,
    traceId: string = randomUUID(),
  ) => {
    const status = STATUS_OF[code];
    const body = JSON.stringify({
      error: {
        code,
        message: errorMessage(code, acceptLanguage),
        fields: [],
        trace_id: traceId,
      },
    });
    const retry = retryAfterSeconds ? `retry-after: ${retryAfterSeconds}\r\n` : "";
    socket.end(
      `HTTP/1.1 ${status} ${code}\r\n${retry}content-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    );
    socket.destroy();
  };

  const onUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => undefined);
    try {
      const path = (req.url ?? "").split("?")[0];
      if (path !== LIVE_PATH) {
        socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      const lang = req.headers["accept-language"];
      const hs = readCredentials(req.headers);
      if (hs.kind === "bad") return refuse(socket, "AUTH_REQUIRED", lang);
      // SEC5: the origin of the door the request came through.
      if (hs.kind === "cookie" && !ownOrigin(allowedOrigins, req.headers))
        return refuse(socket, "ACCESS_DENIED", lang);
      const credentials: Credentials = {
        cookies: hs.cookies,
        bearer: hs.bearer,
        accepts: ["driver", "customer"],
      };
      const actor = await sessions.resolve(credentials);
      const id = hs.kind === "bearer" ? hs.bearer : hs.cookies[cookieName];
      if (!actor || !id) return refuse(socket, "AUTH_REQUIRED", lang);
      // T60: the door is the one of the upgrade request, so it holds for the life of the socket.
      if (
        staffRefused(staffAccess, actor.role, req.headers) ||
        customerRefused(actor.role, req.headers)
      )
        return refuse(socket, "ACCESS_DENIED", lang);
      // no await from this count to conns.set: two upgrades cannot both take the last place
      let open = 0;
      for (const c of conns.values()) if (c.actor.userId === actor.userId) open += 1;
      if (open >= maxSockets) return refuse(socket, "TOO_MANY_ATTEMPTS", lang, heartbeatSeconds);
      wss.handleUpgrade(req, socket, head, (ws) => {
        conns.set(ws, { actor, credentials, key: sessionKeyOf(id), alive: true });
        ws.on("pong", () => {
          const c = conns.get(ws);
          if (c) c.alive = true;
        });
        ws.on("message", () => undefined); // the client sends nothing: ignored
        ws.on("error", () => ws.terminate());
        ws.on("close", () => conns.delete(ws));
        present(actor);
        send(ws, {
          type: "ready",
          at: now().toISOString(),
          heartbeat_seconds: heartbeatSeconds,
        });
      });
    } catch (error) {
      if (socket.destroyed) return;
      if (!isRedisLost(error)) {
        // #32: nothing else writes this failure.
        recordError(error, { where: "live" });
        return refuse(socket, "INTERNAL_ERROR", undefined);
      }
      // T59: the session cannot be read: refused before the upgrade, like the API's routes.
      const traceId = randomUUID();
      log.warn(
        JSON.stringify({ event: "redis_unavailable", operation: "live", trace_id: traceId }),
      );
      refuse(
        socket,
        "PROVIDER_UNAVAILABLE",
        req.headers["accept-language"],
        PROVISIONAL.redisRetryAfterSeconds,
        traceId,
      );
    }
  };
  server.on("upgrade", (req, socket, head) => void onUpgrade(req, socket, head));

  const beat = async () => {
    await Promise.all(
      [...conns].map(async ([ws, conn]) => {
        if (!conn.alive) return ws.terminate();
        conn.alive = false;
        ws.ping();
        try {
          const actor = await sessions.resolve(conn.credentials);
          if (!actor) return ws.close(CLOSE_SESSION_ENDED, "session ended");
          conn.actor = actor;
          present(actor);
          send(ws, { type: "heartbeat", at: now().toISOString() });
        } catch {
          // the check could not run (database down): keep the socket, the next beat tries again
        }
      }),
    );
  };
  let beating = false;
  const timer = setInterval(() => {
    if (beating) return;
    beating = true;
    void beat().finally(() => (beating = false));
  }, heartbeatMs);
  timer.unref();

  const covers = (actor: Actor, audience: Audience) =>
    !!audience.roles?.includes(actor.role) ||
    !!audience.accounts?.some((a) => a === actor.accountId || a === actor.userId);

  redisSub.on("message", (channel: string, raw: string) => {
    if (channel === LIVE_ENDED_CHANNEL) {
      for (const [ws, c] of conns)
        if (c.key === raw) ws.close(CLOSE_SESSION_ENDED, "session ended");
      return;
    }
    if (channel !== LIVE_CHANNEL) return;
    let m: {
      id: string;
      name: string;
      at: string;
      data: Record<string, unknown>;
      audience: Audience;
    };
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    for (const [ws, c] of conns)
      if (covers(c.actor, m.audience ?? {}))
        send(ws, { type: "event", id: m.id, name: m.name, at: m.at, data: m.data });
  });
  let readyOnce = redisSub.status === "ready";
  redisSub.on("ready", () => {
    if (readyOnce)
      for (const ws of conns.keys()) send(ws, { type: "resync", at: now().toISOString() });
    readyOnce = true;
  });
  // ioredis re-subscribes after a reconnect only the channels it holds, so a subscribe refused at start (Redis still booting) is
  // tried again until it works: a ws process that never subscribed would accept sockets and deliver nothing.
  let stopped = false;
  let retry: NodeJS.Timeout | undefined;
  const subscribe = (delayMs: number) => {
    redisSub.subscribe(LIVE_CHANNEL, LIVE_ENDED_CHANNEL).then(
      () => {
        // sockets opened before this heard nothing: they re-read (none at a normal start)
        if (stopped) return;
        for (const ws of conns.keys()) send(ws, { type: "resync", at: now().toISOString() });
      },
      () => {
        if (stopped) return;
        retry = setTimeout(() => subscribe(Math.min(delayMs * 2, 30_000)), delayMs);
        retry.unref();
      },
    );
  };
  subscribe(500);

  return {
    openSockets: () => conns.size,
    async close() {
      stopped = true;
      clearInterval(timer);
      if (retry) clearTimeout(retry);
      for (const ws of conns.keys()) ws.close(1001, "server stopping");
      // A client that never answers the close would hold wss.close() for ws's 30 s; the shutdown limit is 8 s (shutdown.ts).
      const cut = setTimeout(() => {
        for (const ws of conns.keys()) ws.terminate();
      }, CLOSE_GRACE_MS);
      cut.unref();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      clearTimeout(cut);
    },
  };
}
