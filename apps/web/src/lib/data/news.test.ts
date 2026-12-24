import { describe, expect, it } from "vitest";
import { createApiClient } from "../api/client";
import { AuthRequiredError, ServerError } from "../api/errors";
import { createApiOrders } from "../api/orders";
import { NEWS_DAYS, NEWS_MAX, NEWS_ORDERS, newsOf } from "./news";
import type { Session } from "./session";

const NOW = Date.parse("2026-11-04T12:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

describe("APP-04 AC16 the news of the orders", () => {
  it("keeps the events worth telling, newest first, within the days and the count", () => {
    const items = newsOf(
      [
        {
          code: "A",
          history: [
            { status: "received", atUtc: ago(5) },
            { status: "confirmed", atUtc: ago(4) },
            { status: "assigned", atUtc: ago(3) },
          ],
        },
        {
          code: "B",
          history: [
            { status: "delivered", atUtc: ago(1) },
            { status: "picked_up", atUtc: ago(NEWS_DAYS * 24 + 1) },
          ],
        },
      ],
      NOW,
    );
    expect(items.map((i) => [i.code, i.status])).toEqual([
      ["B", "delivered"],
      ["A", "confirmed"],
    ]);
    const many = Array.from({ length: NEWS_MAX + 5 }, (_, i) => ({
      status: "in_transit" as const,
      atUtc: ago(i),
    }));
    const capped = newsOf([{ code: "C", history: many }], NOW);
    expect(capped).toHaveLength(NEWS_MAX);
    expect(capped[0]!.atUtc).toBe(ago(0));
  });
});

const SESSION = { userId: "u1", accountId: "a1" } as Session;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The api adapter over a fake server; `history` answers each tracking number. */
function api(codes: string[], history: (code: string) => Response) {
  const asked: string[] = [];
  const client = createApiClient({
    baseUrl: "http://api.test",
    fetch: (request: Request) => {
      const url = new URL(request.url);
      asked.push(url.pathname + url.search);
      return Promise.resolve(
        url.pathname === "/v1/orders"
          ? json(200, { items: codes.map((c) => ({ tracking_number: c })), next_cursor: "more" })
          : history(url.pathname.split("/").pop()!),
      );
    },
  });
  return { orders: createApiOrders(client), asked };
}
const events = () =>
  json(200, { history: [{ status: "delivered", at: new Date().toISOString() }] });

describe("APP-04 listNews on the API", () => {
  it("reads the newest orders once and the public history of each", async () => {
    const { orders, asked } = api(["FG-AAAA-0001", "FG-AAAA-0002"], events);
    expect((await orders.listNews(SESSION)).map((i) => i.code).sort()).toEqual([
      "FG-AAAA-0001",
      "FG-AAAA-0002",
    ]);
    expect(asked).toEqual([
      `/v1/orders?limit=${NEWS_ORDERS}`,
      "/v1/tracking/FG-AAAA-0001",
      "/v1/tracking/FG-AAAA-0002",
    ]);
  });

  it("one failed history keeps the others; all failed is an error; a 401 is the sign-in signal", async () => {
    const codes = ["FG-AAAA-0001", "FG-AAAA-0002"];
    const one = api(codes, (c) => (c === codes[0] ? json(500, {}) : events()));
    expect((await one.orders.listNews(SESSION)).map((i) => i.code)).toEqual([codes[1]]);
    await expect(api(codes, () => json(500, {})).orders.listNews(SESSION)).rejects.toBeInstanceOf(
      ServerError,
    );
    await expect(
      api(codes, (c) => (c === codes[0] ? json(401, {}) : events())).orders.listNews(SESSION),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    expect(await api([], events).orders.listNews(SESSION)).toEqual([]);
  });
});
