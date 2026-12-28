import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { createRedis } from "./auth/redis.ts";
import { cookieNameFor, RedisSessions, SessionStore } from "./auth/sessions.ts";
import { loadConfig } from "./config.ts";
import { Db } from "./db/index.ts";
import { startErrorLog } from "./errors/app-errors.ts";
import { serveHealth } from "./health-server.ts";
import { startLiveGateway } from "./live/gateway.ts";
import { stampLivePresence } from "./live/presence.ts";
import { createRegistry, dbPoolGauge, liveSocketsGauge, serveMetrics } from "./metrics/metrics.ts";
import { onShutdown } from "./shutdown.ts";

// The `ws` process (LIVE1): the live channel at /v1/live (packages/contract/live.md) on the same port as its health check.
// Same sessions as the API (Redis and the account table), one more Redis connection to hear the events. On SIGTERM it closes the
// sockets with 1001, then the health port, then Redis and the database.
// #32: first, so that a crash while starting is written too.
startErrorLog("ws");
const config = loadConfig();
if (!config.databaseUrl) throw new Error("Missing environment: DATABASE_URL");
if (!config.redisUrl) throw new Error("Missing environment: REDIS_URL");
const db = new Db(config.databaseUrl, undefined, undefined, undefined, config.dbTimeouts);
const redis = createRedis(config.redisUrl);
// A subscribed connection can do nothing else; it keeps retrying (the gateway sends `resync` when it is back).
const redisSub = createRedis(config.redisUrl, "live");
const health = serveHealth("ws", config.wsPort, config.host);
const gateway = startLiveGateway({
  server: health.server,
  sessions: new RedisSessions(new SessionStore(redis), db, cookieNameFor(config.nodeEnv)),
  redisSub,
  allowedOrigins: config.allowedOrigins,
  cookieName: cookieNameFor(config.nodeEnv),
  staffAccess: config.staffAccess,
  onPresent: stampLivePresence(db),
});
new Logger("ws").log("live channel on /v1/live");
// WC8: off without METRICS_PORT.
let metrics: ReturnType<typeof serveMetrics> | undefined;
if (config.metricsPort !== undefined) {
  const registry = createRegistry();
  liveSocketsGauge(registry, () => gateway.openSockets());
  dbPoolGauge(registry, () => db.poolStats());
  metrics = serveMetrics("ws", config.metricsPort, config.host, registry);
}
onShutdown("ws", [
  { name: "gateway", run: () => gateway.close() },
  { name: "health", run: () => health.close() },
  { name: "metrics", run: async () => metrics?.close() },
  { name: "redis", run: async () => void (await redis.quit()) },
  // Not `quit`: it would wait behind a subscribe that is still queued while Redis is away.
  { name: "redis_sub", run: async () => redisSub.disconnect() },
  { name: "db", run: () => db.close() },
]);
