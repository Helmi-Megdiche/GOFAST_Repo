import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { NO_DRIVER } from "../data/delivery-driver";
import { createApiClient } from "./client";
import { createApiOrders } from "./orders";

/** SUI-06: GET /v1/orders/{id}/driver and GET /v1/recipient-links/{token}/driver. Fake fetch. */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const CODE = "FG-5A1C-0002";
const ID = "0b6f7f0e-1111-4222-8333-444455556666";
const TOKEN = "Fx7kM2qPzR9tLw3NvB8cYa";

const answer = {
  state: "onTheWay",
  first_name: "Sami",
  position: { lat: 36.81, lng: 10.18, at: "2026-12-24T13:00:00Z" },
  destination: { lat: 36.82, lng: 10.17 },
  can_call: true,
};
const view = {
  state: "onTheWay",
  firstName: "Sami",
  position: { lat: 36.81, lng: 10.18, atUtc: "2026-12-24T13:00:00Z" },
  destination: { lat: 36.82, lng: 10.17 },
  canCall: true,
};

function port(driver: () => Response | Promise<Response>) {
  const asked: string[] = [];
  const fetch = async (request: Request) => {
    const path = new URL(request.url).pathname;
    asked.push(path);
    if (path === "/v1/orders")
      return json(200, { items: [{ id: ID, tracking_number: CODE }], next_cursor: null });
    return driver();
  };
  return {
    asked,
    orders: createApiOrders(createApiClient({ fetch, baseUrl: "http://x" })),
  };
}

beforeEach(() => {
  useMemoryStorage();
});

describe("SUI-06 the driver on the API", () => {
  it("SUI-06 reads the driver of an order by id, and asks the id once", async () => {
    const api = port(() => json(200, answer));
    expect(await api.orders.getOrderDriver(SESSION, CODE)).toEqual(view);
    expect(await api.orders.getOrderDriver(SESSION, CODE)).toEqual(view);
    expect(api.asked).toEqual(["/v1/orders", `/v1/orders/${ID}/driver`, `/v1/orders/${ID}/driver`]);
  });

  it("SUI-06 reads the driver of a recipient link", async () => {
    const api = port(() => json(200, answer));
    expect(await api.orders.getRecipientLinkDriver(TOKEN)).toEqual(view);
    expect(api.asked).toEqual([`/v1/recipient-links/${TOKEN}/driver`]);
  });

  it("SUI-06 a 404 is null: no such order, or a dead link", async () => {
    const api = port(() => json(404, {}));
    expect(await api.orders.getOrderDriver(SESSION, CODE)).toBeNull();
    expect(await api.orders.getRecipientLinkDriver(TOKEN)).toBeNull();
  });

  it.each([400, 401, 403])("SUI-06 reads a %i as no driver", async (status) => {
    const api = port(() => json(status, {}));
    expect(await api.orders.getOrderDriver(SESSION, CODE)).toEqual(NO_DRIVER);
    expect(await api.orders.getRecipientLinkDriver(TOKEN)).toEqual(NO_DRIVER);
  });

  it.each([429, 500, 503])("SUI-06 a %i is a failed read", async (status) => {
    const api = port(() => json(status, {}));
    await expect(api.orders.getOrderDriver(SESSION, CODE)).rejects.toThrow();
    await expect(api.orders.getRecipientLinkDriver(TOKEN)).rejects.toThrow();
  });

  it("SUI-06 a cut is a failed read", async () => {
    const api = port(() => Promise.reject(new TypeError("cut")));
    await expect(api.orders.getOrderDriver(SESSION, CODE)).rejects.toThrow();
    await expect(api.orders.getRecipientLinkDriver(TOKEN)).rejects.toThrow();
  });

  it("SUI-06 asks nothing for a malformed token or number", async () => {
    const api = port(() => json(200, answer));
    expect(await api.orders.getRecipientLinkDriver("short")).toBeNull();
    expect(await api.orders.getOrderDriver(SESSION, "nope")).toBeNull();
    expect(api.asked).toEqual([]);
  });
});
