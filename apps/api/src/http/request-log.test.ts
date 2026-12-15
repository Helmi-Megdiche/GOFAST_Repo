import { Controller, Get, Logger, Param } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { ApiError } from "./errors.ts";
import { Operation } from "./operation.ts";

// S7 (#161): one log line per request, with no personal data.

const PHONE = "+21620111001";
const EMAIL = "client.test@example.com";
// The phone digits (local part 20 111 001, with or without +216 / 216, spaces or dashes) and the e-mail. Never a bare "216":
// the trace id and the duration are random digits that contain it by chance.
const LOCAL = PHONE.slice(4).replace(/(\d{2})(\d{3})(\d{3})/, "$1[ .-]?$2[ .-]?$3");
const PERSONAL = new RegExp(`(\\+?216[ .-]?)?${LOCAL}|client\\.test|example\\.com`);
const PERSONAL_OR_QUERY = new RegExp(`${PERSONAL.source}|phone|email|FG-AAAA`);

/** A public route of the contract (getTracking) whose handler answers by the number it is given. */
@Controller("v1")
class StubController {
  @Get("tracking/:number")
  @Operation("getTracking")
  tracking(@Param("number") number: string) {
    if (number === "FG-AAAA-0422") throw new ApiError("RULE_REFUSED");
    if (number === "FG-AAAA-0500") throw new Error(`the provider failed for ${PHONE} (${EMAIL})`);
    return { ok: true };
  }
}

let app: NestFastifyApplication;
beforeAll(async () => {
  app = await createApp({ trustProxy: false }, { controllers: [StubController] });
});
afterAll(() => app.close());
afterEach(() => vi.restoreAllMocks());

type Line = {
  event: string;
  method: string;
  route: string;
  status: number;
  ms: number;
  trace_id: string;
};

/** Runs one request and returns every line the `http` logger wrote for it, at both levels. */
async function lines(method: "GET" | "POST", url: string, payload?: object) {
  const info = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  const res = await app.inject({ method, url, payload });
  const requests = [...info.mock.calls, ...error.mock.calls]
    .map((c) => String(c[0]))
    .filter((t) => t.includes('"http_request"'));
  return { res, requests, errors: error.mock.calls.map((c) => String(c[0])) };
}

describe("S7: one line per request", () => {
  it("a 404 writes one line: the route is '(unmatched)', never the raw path", async () => {
    const { res, requests } = await lines("GET", "/v1/no-such-route-FG-AAAA-0001");
    expect(res.statusCode).toBe(404);
    expect(requests).toHaveLength(1);
    const line = JSON.parse(requests[0]!) as Line;
    expect(line).toMatchObject({
      event: "http_request",
      method: "GET",
      route: "(unmatched)",
      status: 404,
    });
    expect(requests[0]).not.toContain("no-such-route");
    expect(typeof line.ms).toBe("number");
    expect(line.trace_id).toBe(String(res.headers["x-request-id"] ?? line.trace_id));
    expect(line.trace_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("a 422 writes one line with the route TEMPLATE, the status, the duration and the trace id of the error body", async () => {
    const { res, requests } = await lines("GET", "/v1/tracking/FG-AAAA-0422");
    expect(res.statusCode).toBe(422);
    expect(requests).toHaveLength(1);
    const line = JSON.parse(requests[0]!) as Line;
    expect(line).toMatchObject({ method: "GET", route: "/v1/tracking/{number}", status: 422 });
    expect(line.trace_id).toBe(res.json().error.trace_id);
    expect(requests[0]).not.toContain("FG-AAAA-0422");
  });

  it("a request with a phone in the query and the path does not show it, nor the query string", async () => {
    const { requests } = await lines(
      "GET",
      `/v1/tracking/FG-AAAA-0001?phone=${encodeURIComponent(PHONE)}&email=${EMAIL}`,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toMatch(PERSONAL_OR_QUERY);
  });

  it("a request with a phone in the body does not show it", async () => {
    const { requests } = await lines("POST", "/v1/quotes", {
      sender: { phone: PHONE },
      email: EMAIL,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toMatch(PERSONAL_OR_QUERY);
  });

  it("a 5xx is one line at the error level; the error line has the class and a message with the phone and the e-mail removed", async () => {
    const { res, requests, errors } = await lines("GET", "/v1/tracking/FG-AAAA-0500");
    expect(res.statusCode).toBe(500);
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0]!)).toMatchObject({ route: "/v1/tracking/{number}", status: 500 });
    const cause = errors.find((t) => !t.includes('"http_request"'))!;
    expect(cause).toContain(res.json().error.trace_id);
    expect(cause).toContain("Error");
    expect(cause).toContain("the provider failed");
    expect(cause, "no phone, no e-mail").not.toMatch(PERSONAL);
  });
});
