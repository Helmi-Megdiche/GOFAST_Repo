import { Controller, Get, Logger, Param } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import type { Redis } from "../auth/redis.ts";
import { ApiError } from "../http/errors.ts";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { startErrorLog, stopErrorLog } from "./app-errors.ts";
import { clientErrorsOptions } from "./wiring.ts";

// #32 (WC11): the api's own 500, and the errors a browser or an app reports.

const PERSON = "Fatma Ben Ali +216 20 123 456 fatma@example.tn";

/** The part of ioredis the limiter uses: a counter per key. */
const counters = new Map<string, number>();
const redis = {
  multi() {
    let key = "";
    const chain = {
      set: (k: string) => ((key = k), chain),
      incr: () => chain,
      pttl: () => chain,
      exec: async () => {
        const n = (counters.get(key) ?? 0) + 1;
        counters.set(key, n);
        return [
          [null, "OK"],
          [null, n],
          [null, 60_000],
        ];
      },
    };
    return chain;
  },
} as unknown as Redis;

@Controller("v1")
class StubController {
  @Get("tracking/:number")
  @Operation("getTracking")
  tracking(@Param("number") number: string) {
    if (number === "FG-AAAA-0422") throw new ApiError("RULE_REFUSED");
    throw new Error(PERSON);
  }
}

let app: NestFastifyApplication;
let written: string[] = [];
beforeAll(async () => {
  const options = clientErrorsOptions({ redis, authSecret: "fake-secret-for-tests-0123456789" });
  app = await createApp(
    { trustProxy: false },
    { ...options, controllers: [StubController, ...options.controllers!] },
  );
});
afterAll(() => app.close());
beforeEach(() => {
  written = [];
  counters.clear();
  vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  startErrorLog("api", { write: (text) => written.push(text) });
});
afterEach(() => {
  stopErrorLog();
  vi.restoreAllMocks();
});

const report = {
  app: "web",
  name: "TypeError",
  message: "Cannot read properties of undefined (reading 'price')",
  where: "/commander",
  frames: ["total@0abc.js:1:2345"],
};
const send = (payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: "POST",
    url: "/v1/client-errors",
    headers: { "content-type": "application/json", ...headers },
    payload: JSON.stringify(payload),
  });

describe("#32 the api's own errors", () => {
  it("a 500 writes one line with the trace id, a refusal writes none", async () => {
    await app.inject({ method: "GET", url: "/v1/tracking/FG-AAAA-0422" });
    expect(written).toEqual([]);
    const res = await app.inject({ method: "GET", url: "/v1/tracking/FG-AAAA-0500" });
    expect(res.statusCode).toBe(500);
    expect(written).toHaveLength(1);
    const line = JSON.parse(written[0]!) as Record<string, string>;
    expect(line.trace_id).toBe(res.json().error.trace_id);
    expect(line.title).toContain("client-errors.test.ts");
    expect(written[0]).not.toMatch(/fatma|20 123 456|example\.tn|FG-AAAA/i);
  });
});

describe("#32 POST /v1/client-errors", () => {
  it("204 and one line with the app of the report; nothing of the request", async () => {
    const res = await send(report, {
      cookie: "session=fake-cookie-123",
      "user-agent": "FakeAgent/9",
      authorization: "Bearer fake-bearer",
    });
    expect(res.statusCode).toBe(204);
    expect(written).toHaveLength(1);
    expect(written[0]!.startsWith('{"event":"app_error"')).toBe(true);
    expect(JSON.parse(written[0]!)).toMatchObject({
      app: "web",
      title: "TypeError: Cannot read properties of undefined (reading 'price') in /commander",
      stack: "total@0abc.js:1:2345",
    });
    expect(written[0]).not.toMatch(/fake-cookie|FakeAgent|fake-bearer|127\.0\.0\.1|trace_id/);
  });

  it("204 also when the line is not due again", async () => {
    await send(report);
    expect((await send(report)).statusCode).toBe(204);
    expect(written).toHaveLength(1);
  });

  it("a message that is not an engine sentence is not written", async () => {
    expect((await send({ ...report, message: PERSON })).statusCode).toBe(204);
    expect(written[0]).not.toMatch(/fatma/i);
  });

  it.each([
    ["a server's app", { ...report, app: "api" }],
    ["another key", { ...report, trace_id: "x" }],
    ["a page that is not a template", { ...report, where: "/d/abcdef123" }],
    ["a frame that is a text", { ...report, frames: [PERSON] }],
    ["too many frames", { ...report, frames: Array(9).fill("a@b.js:1:2") }],
    ["no page", { app: "web", name: "Error", frames: [] }],
    ["not an object", "text"],
  ])("400 for %s, and no line", async (_, body) => {
    const res = await send(body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_FAILED");
    expect(written).toEqual([]);
  });

  it("429 past the limit of one address", async () => {
    for (let i = 0; i < PROVISIONAL.clientErrorsPerIp.limit; i += 1)
      expect((await send(report)).statusCode).toBe(204);
    const res = await send(report);
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("60");
    expect([...counters.keys()].join()).not.toContain("127.0.0.1");
  });
});
