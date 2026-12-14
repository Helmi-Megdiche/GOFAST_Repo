import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import { fetchOrder, fetchOrders } from "./orders";

// 26c-1 BO-03 DR03: the answer of GET /v1/orders and GET /v1/orders/{id} as the screens read it.
const answering = (status: number, body: unknown = { error: { code: "X" } }) => {
  const seen: string[] = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.pathname}${url.search}`);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};

describe("fetchOrders", () => {
  it("sends the filters as the contract names them (status repeated)", async () => {
    const { client, seen } = answering(200, { items: [], next_cursor: null });
    await fetchOrders(client, {
      status: ["received", "confirmed"],
      tracking: "FG-7K4M-2QXP",
      cursor: "c1",
    });
    expect(seen).toEqual([
      "GET /v1/orders?status=received&status=confirmed&tracking=FG-7K4M-2QXP&cursor=c1",
    ]);
  });
  it("200 gives the items and the next cursor", async () => {
    const { client } = answering(200, { items: [{ id: "x" }], next_cursor: "n1" });
    expect(await fetchOrders(client, {})).toEqual({
      status: "ok",
      items: [{ id: "x" }],
      nextCursor: "n1",
    });
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [400, "rejected"],
    [404, "unavailable"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("%i is %s", async (code, expected) => {
    const { client } = answering(code);
    expect(await fetchOrders(client, {})).toEqual({ status: expected });
  });
  it("a 200 with no body is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => new Response(null, { status: 200 }),
    });
    expect(await fetchOrders(client, {})).toEqual({ status: "unavailable" });
  });
  it("a cut is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("network down");
      },
    });
    expect(await fetchOrders(client, {})).toEqual({ status: "unavailable" });
  });
  it("a timeout is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      timeoutMs: 20,
      fetch: (request) =>
        new Promise((_resolve, reject) =>
          request.signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          ),
        ),
    });
    expect(await fetchOrders(client, {})).toEqual({ status: "unavailable" });
  });
});

describe("fetchOrder", () => {
  const id = "0b9c0d54-6c3a-4d8e-9d1c-3f6a5a1b2c3d";
  it("a timeout is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      timeoutMs: 20,
      fetch: (request) =>
        new Promise((_resolve, reject) =>
          request.signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          ),
        ),
    });
    expect(await fetchOrder(client, id)).toEqual({ status: "unavailable" });
  });
  it("asks for the order by its id", async () => {
    const { client, seen } = answering(200, { id });
    expect(await fetchOrder(client, id)).toEqual({ status: "ok", order: { id } });
    expect(seen).toEqual([`GET /v1/orders/${id}`]);
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("%i is %s", async (code, expected) => {
    const { client } = answering(code);
    expect(await fetchOrder(client, id)).toEqual({ status: expected });
  });
  it("a cut is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("network down");
      },
    });
    expect(await fetchOrder(client, id)).toEqual({ status: "unavailable" });
  });
  it("an id that is not a uuid is not found, with no call", async () => {
    const { client, seen } = answering(200, {});
    expect(await fetchOrder(client, "not-an-id")).toEqual({ status: "notFound" });
    expect(seen).toEqual([]);
  });
});
