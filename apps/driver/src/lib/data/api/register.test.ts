import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiAuth } from "./auth";
import { DEVICE_ID_KEY } from "../device-id";

const DEVICE = "11111111-1111-4111-8111-111111111111";
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);
// Obviously fake values.
const INPUT = { phone: "+21629999999", code: "000111", pin: "9999" };

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const refused = (status: number, code: string, name?: string, reason?: string, details?: object) =>
  json(status, {
    error: {
      code,
      message: "x",
      fields: name ? [{ name, reason, ...(details ? { details } : {}) }] : [],
      trace_id: "t1",
    },
  });

function setup(
  handler: (request: Request) => Promise<Response>,
  transport: "cookie" | "bearer" = "cookie",
) {
  const fetchImpl = vi.fn(handler);
  const auth = createApiAuth({
    fetch: fetchImpl,
    baseUrl: "http://d.test",
    locale: () => "ar",
    serverNow: () => Date.now(),
    transport: () => transport,
  });
  return { auth, fetchImpl };
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(DEVICE_ID_KEY, DEVICE);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("LIV-01 sendRegistrationCode (POST /v1/driver/registrations/code)", () => {
  it("LIV-01 202: resendAt as epoch ms; the body holds the phone only", async () => {
    const { auth, fetchImpl } = setup(async () =>
      json(202, {
        expires_at: new Date(T0 + 300_000).toISOString(),
        resend_at: new Date(T0 + 60_000).toISOString(),
      }),
    );
    expect(await auth.sendRegistrationCode(INPUT.phone)).toEqual({
      ok: true,
      resendAt: T0 + 60_000,
    });
    const request = fetchImpl.mock.calls[0]![0];
    expect(request.method).toBe("POST");
    expect(new URL(request.url).pathname).toBe("/v1/driver/registrations/code");
    expect(request.headers.get("accept-language")).toBe("ar");
    expect(await request.clone().json()).toEqual({ phone: INPUT.phone });
  });

  it.each([
    [
      "429 with Retry-After",
      () => json(429, {}, { "retry-after": "90" }),
      { ok: false, reason: "rateLimited", retryAt: T0 + 90_000 },
    ],
    ["429 without it", () => json(429, {}), { ok: false, reason: "unavailable" }],
    [
      "400 phone",
      () => refused(400, "VALIDATION_FAILED", "phone", "format"),
      { ok: false, reason: "badPhone" },
    ],
    [
      "400 other",
      () => refused(400, "VALIDATION_FAILED", "x", "invalid"),
      { ok: false, reason: "unavailable" },
    ],
    ["403", () => refused(403, "ACCESS_DENIED"), { ok: false, reason: "unavailable" }],
    ["500", () => json(500, {}), { ok: false, reason: "unavailable" }],
    ["unreadable 202", () => json(202, {}), { ok: false, reason: "unavailable" }],
  ])("LIV-01 %s", async (_name, answer, expected) => {
    const { auth } = setup(async () => answer());
    expect(await auth.sendRegistrationCode(INPUT.phone)).toEqual(expected);
  });

  it("LIV-01 a lost answer is unavailable", async () => {
    const { auth } = setup(async () => Promise.reject(new TypeError("cut")));
    expect(await auth.sendRegistrationCode(INPUT.phone)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });
});

describe("LIV-01 registerPhone (POST /v1/driver/registrations)", () => {
  it("LIV-01 201: ok, with exactly the contract's body", async () => {
    const { auth, fetchImpl } = setup(async () =>
      json(201, { first_name: "Sami", locked_until: null }),
    );
    expect(await auth.registerPhone(INPUT)).toEqual({ ok: true });
    const request = fetchImpl.mock.calls[0]![0];
    expect(new URL(request.url).pathname).toBe("/v1/driver/registrations");
    expect(await request.clone().json()).toEqual({
      phone: INPUT.phone,
      code: INPUT.code,
      device_id: DEVICE,
      pin: INPUT.pin,
      platform: "android",
    });
  });

  const rule = (name: string, reason: string, left?: number) => () =>
    refused(
      422,
      "RULE_REFUSED",
      name,
      reason,
      left === undefined ? undefined : { attempts_left: left },
    );
  it.each([
    ["wrong", rule("code", "wrong", 3), { reason: "wrongCode", attemptsLeft: 3 }],
    ["wrong with no count", rule("code", "wrong"), { reason: "unavailable" }],
    ["expired", rule("code", "expired", 0), { reason: "expired" }],
    ["noCode", rule("code", "noCode", 0), { reason: "noCode" }],
    ["deviceTaken", rule("device_id", "deviceTaken"), { reason: "deviceTaken" }],
    ["unknown 422", rule("code", "other"), { reason: "unavailable" }],
    ["busy", () => refused(409, "STATE_CONFLICT", "request", "busy"), { reason: "busy" }],
    ["other 409", () => refused(409, "STATE_CONFLICT", "x", "y"), { reason: "unavailable" }],
    ["400 pin", () => refused(400, "VALIDATION_FAILED", "pin", "invalid"), { reason: "badPin" }],
    [
      "400 phone",
      () => refused(400, "VALIDATION_FAILED", "phone", "format"),
      { reason: "badPhone" },
    ],
    [
      "429",
      () => json(429, {}, { "retry-after": "900" }),
      { reason: "locked", retryAt: T0 + 900_000 },
    ],
    ["429 unreadable", () => json(429, {}), { reason: "unavailable" }],
    ["403", () => refused(403, "ACCESS_DENIED"), { reason: "unavailable" }],
    ["500", () => json(500, {}), { reason: "unavailable" }],
  ])("LIV-01 %s", async (_name, answer, expected) => {
    const { auth } = setup(async () => answer());
    expect(await auth.registerPhone(INPUT)).toEqual({ ok: false, ...expected });
  });

  it.each([
    ["known", () => json(200, { first_name: "Sami", locked_until: null }), { ok: true }],
    ["unknown", () => json(404, {}), { ok: false, reason: "unavailable" }],
    [
      "rate limited",
      () => json(429, {}, { "retry-after": "60" }),
      { ok: false, reason: "unavailable" },
    ],
    ["lost too", null, { ok: false, reason: "unavailable" }],
  ])("LIV-01 a lost answer, then the lookup is %s", async (_name, lookup, expected) => {
    const { auth, fetchImpl } = setup(async (request) => {
      if (request.method === "POST" || lookup === null) throw new TypeError("cut");
      return lookup();
    });
    expect(await auth.registerPhone(INPUT)).toEqual(expected);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("LIV-01 a device id that cannot be stored: nothing is sent", async () => {
    localStorage.clear();
    const spy = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("refused");
    });
    const { auth, fetchImpl } = setup(async () => json(201, {}));
    expect(await auth.registerPhone(INPUT)).toEqual({ ok: false, reason: "storage" });
    expect(await auth.sendRegistrationCode(INPUT.phone)).toEqual({ ok: false, reason: "storage" });
    expect(fetchImpl).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("LIV-01 bearer (A1b): unavailable and nothing sent", async () => {
    const { auth, fetchImpl } = setup(async () => json(201, {}), "bearer");
    expect(await auth.registerPhone(INPUT)).toEqual({ ok: false, reason: "unavailable" });
    expect(await auth.sendRegistrationCode(INPUT.phone)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
