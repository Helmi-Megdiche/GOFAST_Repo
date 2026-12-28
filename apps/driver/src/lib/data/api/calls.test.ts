import { describe, expect, it, vi } from "vitest";
import { createApiCalls } from "./calls";

const DRIVER = "22222222-2222-4222-8222-222222222222";
const KEY = "33333333-3333-4333-8333-333333333333";

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const refusal = (code: string, name: string, reason: string) => ({
  error: { code, message: "x", fields: [{ name, reason }], trace_id: "t1" },
});

function setup(handler: (request: Request) => Promise<Response>, driver: string | null = DRIVER) {
  const fetchImpl = vi.fn(handler);
  const calls = createApiCalls(
    {
      currentSession: () =>
        driver === null
          ? null
          : { driverId: driver, firstName: "Sami", deviceId: "d", managerPhone: null },
    },
    {
      fetch: fetchImpl,
      baseUrl: "http://d.test",
      locale: () => "fr",
      onServerTime: () => {},
      onUnauthorized: vi.fn(),
    },
  );
  return { calls, fetchImpl };
}

describe("SUI-08 the masked call on the driver API", () => {
  it("SUI-08 posts no body with its key; 201 is ringing", async () => {
    const { calls, fetchImpl } = setup(async () =>
      json(201, { id: "c1", requested_at: "2026-12-28T10:00:00Z" }),
    );
    expect(await calls.call("m1", KEY)).toBe("ringing");
    const request = fetchImpl.mock.calls[0]![0];
    expect([request.method, new URL(request.url).pathname]).toEqual([
      "POST",
      "/v1/missions/m1/calls",
    ]);
    expect(request.headers.get("Idempotency-Key")).toBe(KEY);
    expect(await request.clone().text()).toBe("");
  });

  for (const [status, body, expected] of [
    [409, refusal("STATE_CONFLICT", "call", "callClosed"), "callClosed"],
    [409, refusal("STATE_CONFLICT", "call", "callLimit"), "callLimit"],
    [409, refusal("STATE_CONFLICT", "call", "noPhone"), "noPhone"],
    [503, refusal("PROVIDER_UNAVAILABLE", "call", "callNotStarted"), "callNotStarted"],
    [503, refusal("PROVIDER_UNAVAILABLE", "call", "callUnknown"), "callUnknown"],
    [409, refusal("STATE_CONFLICT", "request", "answerLost"), "failed"],
    [429, refusal("TOO_MANY_ATTEMPTS", "call", "x"), "tooMany"],
    [500, refusal("INTERNAL_ERROR", "call", "x"), "failed"],
  ] as const) {
    it(`SUI-08 reads ${status} ${body.error.fields[0]!.reason} as ${expected}`, async () => {
      const { calls } = setup(async () => json(status, body));
      expect(await calls.call("m1", KEY)).toBe(expected);
    });
  }

  it("SUI-08 a cut and no session are failed; no session sends nothing", async () => {
    const cut = setup(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await cut.calls.call("m1", KEY)).toBe("failed");
    const out = setup(async () => json(201, {}), null);
    expect(await out.calls.call("m1", KEY)).toBe("failed");
    expect(out.fetchImpl).not.toHaveBeenCalled();
  });
});
