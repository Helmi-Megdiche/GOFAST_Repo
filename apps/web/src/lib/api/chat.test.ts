import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { NO_CHAT } from "../data/chat";
import { createApiClient } from "./client";
import { createApiOrders } from "./orders";

/** ESP-07: GET and POST /v1/orders/{id}/chat, PUT /v1/orders/{id}/chat/read. Fake fetch. */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const refusal = (code: string, reason: string) => ({
  error: { code, message: "x", fields: [{ name: "chat", reason }], trace_id: "t1" },
});
const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const CODE = "FG-5A1C-0002";
const ID = "0b6f7f0e-1111-4222-8333-444455556666";

function port(chat: (request: Request) => Response | Promise<Response>) {
  const asked: string[] = [];
  const sent: { key: string | null; body: unknown }[] = [];
  const fetch = async (request: Request) => {
    const path = new URL(request.url).pathname;
    asked.push(`${request.method} ${path}`);
    if (path === "/v1/orders")
      return json(200, { items: [{ id: ID, tracking_number: CODE }], next_cursor: null });
    if (request.method !== "GET")
      sent.push({
        key: request.headers.get("Idempotency-Key"),
        body: await request.clone().json(),
      });
    return chat(request);
  };
  return { asked, sent, orders: createApiOrders(createApiClient({ fetch, baseUrl: "http://x" })) };
}

beforeEach(() => {
  useMemoryStorage();
});

describe("ESP-07 the chat on the API", () => {
  it("ESP-07 reads the chat in camelCase with the order's id, asking the id once", async () => {
    const api = port(() =>
      json(200, {
        state: "open",
        driver_first_name: "Sami",
        unread: 1,
        messages: [
          {
            id: "m1",
            from: "driver",
            text: "Bonjour",
            sent_at: "2026-12-24T13:00:00Z",
            earlier: false,
          },
        ],
      }),
    );
    const view = {
      orderId: ID,
      state: "open",
      driverFirstName: "Sami",
      unread: 1,
      messages: [
        {
          id: "m1",
          from: "driver",
          text: "Bonjour",
          sentAtUtc: "2026-12-24T13:00:00Z",
          earlier: false,
        },
      ],
    };
    expect(await api.orders.getOrderChat(SESSION, CODE)).toEqual(view);
    expect(await api.orders.getOrderChat(SESSION, CODE)).toEqual(view);
    expect(api.asked).toEqual([
      "GET /v1/orders",
      `GET /v1/orders/${ID}/chat`,
      `GET /v1/orders/${ID}/chat`,
    ]);
  });

  it("ESP-07 reads a 404 as null, another refusal as closed, a 429 or 5xx as a failed read", async () => {
    expect(await port(() => json(404, {})).orders.getOrderChat(SESSION, CODE)).toBeNull();
    expect(await port(() => json(403, {})).orders.getOrderChat(SESSION, CODE)).toEqual(NO_CHAT);
    for (const status of [429, 500])
      await expect(
        port(() => json(status, {})).orders.getOrderChat(SESSION, CODE),
      ).rejects.toThrow();
  });

  it("ESP-07 sends the text with its key", async () => {
    const api = port(() => json(201, { id: "m2", sent_at: "2026-12-24T13:01:00Z" }));
    expect(await api.orders.sendOrderChatMessage(SESSION, CODE, "Bonjour", "key-1")).toEqual({
      sentId: expect.any(String),
    });
    expect(api.sent).toEqual([{ key: "key-1", body: { text: "Bonjour" } }]);
  });

  it.each([
    [409, refusal("STATE_CONFLICT", "chatClosed"), "chatClosed"],
    [409, refusal("STATE_CONFLICT", "chatFull"), "chatFull"],
    [409, refusal("KEY_REUSED", "reused"), "failed"],
    [
      409,
      {
        error: {
          code: "STATE_CONFLICT",
          message: "x",
          fields: [{ name: "request", reason: "busy" }],
          trace_id: "t",
        },
      },
      "failed",
    ],
    [429, {}, "tooMany"],
    [500, {}, "failed"],
    [404, {}, "failed"],
  ])("ESP-07 a send answered %i %j is %s", async (status, body, result) => {
    const api = port(() => json(status, body));
    expect(await api.orders.sendOrderChatMessage(SESSION, CODE, "a", "k")).toBe(result);
  });

  it("ESP-07 a cut send is failed", async () => {
    const api = port(() => Promise.reject(new TypeError("cut")));
    expect(await api.orders.sendOrderChatMessage(SESSION, CODE, "a", "k")).toBe("failed");
  });

  it("ESP-07 marks read up to the last id, and throws when it was not done", async () => {
    const api = port(() => new Response(null, { status: 204 }));
    await api.orders.readOrderChat(SESSION, CODE, "m1");
    expect(api.asked.at(-1)).toBe(`PUT /v1/orders/${ID}/chat/read`);
    expect(api.sent[0]!.body).toEqual({ up_to: "m1" });
    await expect(
      port(() => json(500, {})).orders.readOrderChat(SESSION, CODE, "m1"),
    ).rejects.toThrow();
  });
});
