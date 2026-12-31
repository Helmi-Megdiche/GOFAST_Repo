import { Controller, Get, Logger, Param } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createServer } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { Operation } from "../http/operation.ts";
import { apiShutdownSteps, workerShutdownSteps } from "../lifecycle.ts";
import {
  createRegistry,
  dbPoolGauge,
  httpDurationHook,
  liveSocketsGauge,
  smsDayGauge,
  serveMetrics,
  workerJobMetrics,
} from "./metrics.ts";

// WC8 (#32): Prometheus metrics, on a port of their own, with no personal data in any label.

const ID = "3f2b8c1e-6a4d-4e8b-9c2a-1d5e7f9a0b3c";
const PHONE = "+21620000000";
const NUMBER = "FG-AAAA-0422";

@Controller("v1")
class StubController {
  @Get("tracking/:number")
  @Operation("getTracking")
  tracking(@Param("number") _number: string) {
    return { ok: true };
  }
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

const listening = async (server: { listening: boolean }) =>
  vi.waitFor(() => expect(server.listening).toBe(true));

afterEach(() => vi.restoreAllMocks());

describe("WC8 the HTTP histogram of the api", () => {
  const registry = createRegistry();
  let app: NestFastifyApplication;
  beforeAll(async () => {
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    app = await createApp(
      { trustProxy: false },
      { controllers: [StubController], httpMetrics: httpDurationHook(registry) },
    );
  });
  afterAll(() => app.close());

  it("labels hold the method, the route template and the status class, never a path, a query or a number", async () => {
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    await app.inject({ method: "GET", url: `/v1/tracking/${NUMBER}?phone=${PHONE}` });
    await app.inject({ method: "GET", url: `/v1/orders/${ID}?phone=%2B21620000000` });
    // Our own figures: the memory or the time of the process may well hold the digits of the telephone.
    const text = (await registry.metrics())
      .split("\n")
      .filter((line) => line.includes("gofast_"))
      .join("\n");
    expect(text).toContain(
      'gofast_http_request_duration_seconds_count{method="GET",route="/v1/tracking/{number}",status="2xx"} 1',
    );
    expect(text).toContain(
      'gofast_http_request_duration_seconds_count{method="GET",route="(unmatched)",status="4xx"} 1',
    );
    // Without the figure that ends each line: a time such as 0.06411707200000001 holds the digits too.
    const labels = text.replace(/ [\d.e+-]+$/gm, "");
    expect(labels).toContain('route="/v1/tracking/{number}"');
    for (const secret of [ID, NUMBER, "20000000", "+216", "%2B216", "phone", "?"])
      expect(labels).not.toContain(secret);
  });

  it("has the buckets the dashboards are written against", async () => {
    const text = await registry.metrics();
    const les = [...text.matchAll(/_bucket\{le="([^"]+)",method="GET",route="\(unmatched\)"/g)];
    expect(les.map((m) => m[1])).toEqual([
      "0.05",
      "0.1",
      "0.25",
      "0.5",
      "1",
      "2.5",
      "5",
      "10",
      "+Inf",
    ]);
  });

  it("the api's own port has no /metrics (Caddy would publish it)", async () => {
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    for (const url of ["/metrics", "/v1/metrics"])
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(404);
  });
});

describe("WC8 the other series", () => {
  it("has the process and nodejs defaults, one registry per call", async () => {
    const text = await createRegistry().metrics();
    expect(text).toContain("process_cpu_seconds_total");
    expect(text).toContain("nodejs_version_info");
    expect(text).not.toContain("gofast_");
  });

  it("reads the live sockets and the pool when collected", async () => {
    const registry = createRegistry();
    let sockets = 0;
    const pool = { total: 3, idle: 2, waiting: 0 };
    liveSocketsGauge(registry, () => sockets);
    dbPoolGauge(registry, () => pool);
    sockets = 4;
    pool.waiting = 1;
    const text = await registry.metrics();
    expect(text).toContain("gofast_live_sockets 4");
    expect(text).toContain('gofast_db_pool_connections{state="total"} 3');
    expect(text).toContain('gofast_db_pool_connections{state="idle"} 2');
    expect(text).toContain('gofast_db_pool_connections{state="waiting"} 1');
  });

  it("SEC1: the used part of the SMS day; a database that does not answer costs that value only", async () => {
    const registry = createRegistry();
    let used: Promise<number> = Promise.resolve(0.52);
    smsDayGauge(registry, () => used);
    expect(await registry.metrics()).toContain("gofast_sms_day_used_ratio 0.52");
    used = Promise.reject(new Error("down"));
    const text = await registry.metrics();
    expect(text).toContain("gofast_sms_day_used_ratio Nan");
    expect(text).toContain("process_cpu_seconds_total");
  });

  it("SEC1: a read of the SMS day that never ends holds no scrape past its limit, and is not asked twice", async () => {
    const registry = createRegistry();
    const read = vi.fn(() => new Promise<number>(() => undefined));
    smsDayGauge(registry, read, 20);
    dbPoolGauge(registry, () => ({ total: 3, idle: 0, waiting: 1 }));
    for (let i = 0; i < 2; i++) {
      const text = await registry.metrics();
      expect(text).toContain("gofast_sms_day_used_ratio Nan");
      expect(text).toContain('gofast_db_pool_connections{state="waiting"} 1');
    }
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("a worker job: failing flips, the last success stays at the success", async () => {
    const registry = createRegistry();
    const { onPass } = workerJobMetrics(registry);
    const value = async (name: string) =>
      Number(new RegExp(`${name}\\{job="sms"\\} (\\S+)`).exec(await registry.metrics())?.[1]);
    const before = Date.now() / 1000;
    onPass("sms", true);
    const after = Date.now() / 1000;
    expect(await value("gofast_worker_job_failing")).toBe(0);
    const last = await value("gofast_worker_job_last_success_timestamp_seconds");
    expect(last).toBeGreaterThanOrEqual(before);
    expect(last).toBeLessThanOrEqual(after);
    onPass("sms", false);
    expect(await value("gofast_worker_job_failing")).toBe(1);
    expect(await value("gofast_worker_job_last_success_timestamp_seconds")).toBe(last);
    onPass("sms", true);
    expect(await value("gofast_worker_job_failing")).toBe(0);
  });
});

describe("WC12: a pass that hangs", () => {
  it("shows since when the pass in flight runs, 0 once it has ended", async () => {
    const registry = createRegistry();
    const { onStart, onPass } = workerJobMetrics(registry);
    const since = async () =>
      Number(
        /gofast_worker_job_running_since_seconds\{job="sms"\} (\S+)/.exec(
          await registry.metrics(),
        )?.[1],
      );
    const before = Date.now() / 1000;
    onStart("sms");
    expect(await since()).toBeGreaterThanOrEqual(before);
    expect(await since()).toBeLessThanOrEqual(Date.now() / 1000);
    onPass("sms", false);
    expect(await since()).toBe(0);
  });
});

describe("WC8 serveMetrics", () => {
  it("answers GET /metrics only, then closes", async () => {
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const port = await freePort();
    const registry = createRegistry();
    const metrics = serveMetrics("api", port, "127.0.0.1", registry);
    await listening(metrics.server);
    const base = `http://127.0.0.1:${port}`;
    const res = await fetch(`${base}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(registry.contentType);
    expect(await res.text()).toContain("process_cpu_seconds_total");
    for (const [path, method] of [
      ["/", "GET"],
      ["/health", "GET"],
      ["/metrics/x", "GET"],
      ["/metrics", "POST"],
    ] as const)
      expect((await fetch(`${base}${path}`, { method })).status).toBe(404);
    await metrics.close();
    await expect(fetch(`${base}/metrics`)).rejects.toThrow();
  });

  it("a failure while collecting is a 500 with an empty body", async () => {
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const port = await freePort();
    const registry = createRegistry();
    liveSocketsGauge(registry, () => {
      throw new Error(`secret ${PHONE}`);
    });
    const metrics = serveMetrics("ws", port, "127.0.0.1", registry);
    await listening(metrics.server);
    const res = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("");
    await metrics.close();
  });

  it("a port in use is one line, the process goes on, close() resolves", async () => {
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const { port } = taken.address() as { port: number };
    const metrics = serveMetrics("worker", port, "127.0.0.1", createRegistry());
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
      event: "metrics_unavailable",
      code: "EADDRINUSE",
    });
    await expect(metrics.close()).resolves.toBeUndefined();
    await new Promise<void>((resolve) => taken.close(() => resolve()));
  });
});

describe("WC8 the metrics port closes before the database", () => {
  const closed = { close: async () => undefined };
  const redis = { quit: async () => undefined };

  it("api and worker", () => {
    const api = apiShutdownSteps({
      app: { ...closed, getHttpServer: () => ({ closeIdleConnections: () => undefined }) },
      redis,
      db: closed,
      metrics: closed,
    }).map((s) => s.name);
    expect(api).toEqual(["http", "metrics", "redis", "db"]);
    const worker = workerShutdownSteps({
      loops: { stop: async () => undefined },
      health: closed,
      metrics: closed,
      redis,
      db: closed,
    }).map((s) => s.name);
    expect(worker).toEqual(["jobs", "health", "metrics", "redis", "db"]);
  });
});
