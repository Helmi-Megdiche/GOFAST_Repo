import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { createApiClient } from "./client";
import { createApiOrders } from "./orders";

/** SUI-08: POST /v1/orders/{id}/calls. Fake fetch. */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const refusal = (code: string, name: string, reason: string) => ({
  error: { code, message: "x", fields: [{ name, reason }], trace_id: "t1" },
});
const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const CODE = "FG-5A1C-0002";
const ID = "0b6f7f0e-1111-4222-8333-444455556666";

function port(call: () => Response | Promise<Response>) {
  const sent: { path: string; key: string | null; body: string }[] = [];
  const fetch = async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/orders")
      return json(200, { items: [{ id: ID, tracking_number: CODE }], next_cursor: null });
    sent.push({ path, key: request.headers.get("Idempotency-Key"), body: await request.text() });
    return call();
  };
  return { sent, orders: createApiOrders(createApiClient({ fetch, baseUrl: "http://x" })) };
}

beforeEach(() => {
  useMemoryStorage();
});

describe("SUI-08 the masked call on the API", () => {
  it("SUI-08 posts no body, with its key, and reads a 201 as ringing", async () => {
    const api = port(() => json(201, { id: ID, requested_at: "2026-12-28T10:00:00Z" }));
    expect(await api.orders.callDriver(SESSION, CODE, "k-1")).toBe("ringing");
    expect(api.sent).toEqual([{ path: `/v1/orders/${ID}/calls`, key: "k-1", body: "" }]);
  });

  for (const [status, body, expected] of [
    [409, refusal("STATE_CONFLICT", "call", "callClosed"), "callClosed"],
    [409, refusal("STATE_CONFLICT", "call", "callLimit"), "callLimit"],
    [409, refusal("STATE_CONFLICT", "call", "noPhone"), "noPhone"],
    [503, refusal("PROVIDER_UNAVAILABLE", "call", "callNotStarted"), "callNotStarted"],
    [503, refusal("PROVIDER_UNAVAILABLE", "call", "callUnknown"), "callUnknown"],
    // R202: the app's notice says it; the screen reads it as a cut and keeps the key
    [409, refusal("STATE_CONFLICT", "request", "answerLost"), "failed"],
    [409, refusal("STATE_CONFLICT", "request", "busy"), "failed"],
    [429, refusal("TOO_MANY_ATTEMPTS", "call", "x"), "tooMany"],
    [500, refusal("INTERNAL_ERROR", "call", "x"), "failed"],
  ] as const) {
    it(`SUI-08 reads ${status} ${body.error.fields[0]!.reason} as ${expected}`, async () => {
      const api = port(() => json(status, body));
      expect(await api.orders.callDriver(SESSION, CODE, "k")).toBe(expected);
    });
  }

  it("SUI-08 a cut is a failed send", async () => {
    const api = port(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await api.orders.callDriver(SESSION, CODE, "k")).toBe("failed");
  });
});
