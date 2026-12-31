import { createServer, type Server } from "node:http";
import { Logger } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { collectDefaultMetrics, Gauge, Histogram, Registry } from "@prometheus-io/client";
import { routeOf } from "../http/request-log.ts";

/**
 * WC8 (#32): the Prometheus metrics of the three processes. A label is stored for weeks and read by whoever opens a dashboard, so it only
 * ever holds a fixed word, a route template or a job name: never a path, a query, an identifier or an error message. The names are what
 * the dashboards and alert rules are written against: renaming one breaks them silently.
 */

/** One registry per process, not the library's global one, so that tests do not see each other's series. */
export function createRegistry(): Registry {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  return registry;
}

/** Fastify `onResponse` hook of the api. The status is its class, to keep the number of series small. */
export function httpDurationHook(registry: Registry) {
  const duration = new Histogram({
    name: "gofast_http_request_duration_seconds",
    help: "Duration of the HTTP requests of the api.",
    labelNames: ["method", "route", "status"],
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  return (req: FastifyRequest, reply: FastifyReply, done: () => void): void => {
    const status = `${Math.floor(reply.statusCode / 100)}xx`;
    duration.observe({ method: req.method, route: routeOf(req), status }, reply.elapsedTime / 1000);
    done();
  };
}

/** Records the passes of the worker loops. A job has no series of an outcome until its first pass ends. */
export function workerJobMetrics(registry: Registry): {
  onStart: (job: string) => void;
  onPass: (job: string, ok: boolean) => void;
} {
  // WC12: a pass that hangs never ends, and a loop starts no second one: only the time it began shows it.
  const running = new Gauge({
    name: "gofast_worker_job_running_since_seconds",
    help: "Unix time when the pass in flight of the worker loop began, 0 when none.",
    labelNames: ["job"],
    registers: [registry],
  });
  const failing = new Gauge({
    name: "gofast_worker_job_failing",
    help: "1 when the last finished pass of the worker loop failed, else 0.",
    labelNames: ["job"],
    registers: [registry],
  });
  const lastSuccess = new Gauge({
    name: "gofast_worker_job_last_success_timestamp_seconds",
    help: "Unix time of the last pass of the worker loop that succeeded.",
    labelNames: ["job"],
    registers: [registry],
  });
  return {
    onStart: (job) => running.set({ job }, Date.now() / 1000),
    onPass: (job, ok) => {
      running.set({ job }, 0);
      failing.set({ job }, ok ? 0 : 1);
      if (ok) lastSuccess.set({ job }, Date.now() / 1000);
    },
  };
}

/** The open sockets of the live channel, read at each scrape. */
export function liveSocketsGauge(registry: Registry, read: () => number): void {
  new Gauge({
    name: "gofast_live_sockets",
    help: "Open sockets of the live channel.",
    registers: [registry],
    collect() {
      this.set(read());
    },
  });
}

/** The database pool of the process, read at each scrape: `waiting` above 0 means the pool is too small or the database slow. */
export function dbPoolGauge(
  registry: Registry,
  read: () => { total: number; idle: number; waiting: number },
): void {
  new Gauge({
    name: "gofast_db_pool_connections",
    help: "Connections of the database pool, and the callers waiting for one.",
    labelNames: ["state"],
    registers: [registry],
    collect() {
      const { total, idle, waiting } = read();
      this.set({ state: "total" }, total);
      this.set({ state: "idle" }, idle);
      this.set({ state: "waiting" }, waiting);
    },
  });
}

/**
 * SEC1: the part of the day's SMS ceiling already used (0 to 1), read in the database at each scrape. NaN when it cannot be read
 * within `limitMs` (the pool may be full): the other metrics still go out before Prometheus gives up (10 s), and no rule on the value fires.
 * A read still waiting is not asked a second time.
 */
export function smsDayGauge(registry: Registry, read: () => Promise<number>, limitMs = 2000): void {
  let reading: Promise<number> | undefined;
  new Gauge({
    name: "gofast_sms_day_used_ratio",
    help: "SMS sent in the last 24 hours, as a part of SMS_DAILY_LIMIT.",
    registers: [registry],
    async collect() {
      reading ??= read()
        .catch(() => Number.NaN)
        .finally(() => (reading = undefined));
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<number>((resolve) => {
        timer = setTimeout(() => resolve(Number.NaN), limitMs);
      });
      this.set(await Promise.race([reading, late]));
      clearTimeout(timer);
    },
  });
}

/**
 * `GET /metrics` on a port of its own, for the Prometheus container of the compose network. Not on the port of the api or of `ws`: Caddy
 * proxies /v1/* to api:4000 and /ws/* to ws:4001 with the prefix removed, so a /metrics there would be public. A port already taken
 * costs the metrics, never the process.
 */
export function serveMetrics(
  name: string,
  port: number,
  host: string,
  registry: Registry,
): { close(): Promise<void>; server: Server } {
  const log = new Logger(name);
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/metrics") {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => res.writeHead(200, { "content-type": registry.contentType }).end(body),
      // Nothing of the error: it could hold data.
      () => res.writeHead(500).end(),
    );
  });
  server.on("error", (error: NodeJS.ErrnoException) =>
    log.warn(JSON.stringify({ event: "metrics_unavailable", code: error.code })),
  );
  server.listen(port, host, () => log.log(`metrics on ${host}:${port}`));
  return {
    server,
    /** Stops listening and resolves when the connections still open have ended; also when it never listened. */
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) =>
          error && (error as { code?: string }).code !== "ERR_SERVER_NOT_RUNNING"
            ? reject(error)
            : resolve(),
        );
        server.closeIdleConnections();
      }),
  };
}
