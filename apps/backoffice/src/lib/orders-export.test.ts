import { describe, expect, it } from "vitest";
import type { ApiClient } from "./api";
import { EXPORT_MAX_PAGES, EXPORT_PAGE_SIZE, collectOrders } from "./orders-export";
import type { Order } from "./orders";

// BO-03: the walk over every page of GET /v1/orders with the current filters.
const fake = (n: number) =>
  ({ id: `id-${n}`, tracking_number: `FG-0000-${n}` }) as unknown as Order;

type Reply = { status: number; body?: unknown } | "throw";
const clientOf = (replies: (cursor: string | null) => Reply) => {
  const seen: string[] = [];
  const client = {
    GET: async (_path: string, init: { params: { query: Record<string, unknown> } }) => {
      const q = init.params.query;
      seen.push(JSON.stringify(q));
      const r = replies((q.cursor as string | undefined) ?? null);
      if (r === "throw") throw new Error("cut");
      return {
        data: r.status === 200 ? r.body : undefined,
        response: { ok: r.status === 200, status: r.status },
      };
    },
  } as unknown as ApiClient;
  return { client, seen };
};

describe("collectOrders", () => {
  it("follows next_cursor from the first page with limit 100 and the filters, ignoring any cursor in the query", async () => {
    const { client, seen } = clientOf((c) =>
      c === null
        ? { status: 200, body: { items: [fake(1), fake(2)], next_cursor: "c1" } }
        : { status: 200, body: { items: [fake(3)], next_cursor: null } },
    );
    const out = await collectOrders(client, { status: ["received"], late: true, cursor: "stale" });
    expect(out).toEqual({ status: "ok", items: [fake(1), fake(2), fake(3)], truncated: false });
    expect(EXPORT_PAGE_SIZE).toBe(100);
    expect(seen).toEqual([
      JSON.stringify({ status: ["received"], late: true, limit: 100 }),
      JSON.stringify({ status: ["received"], late: true, limit: 100, cursor: "c1" }),
    ]);
  });

  it("stops at the cap and says the export is cut", async () => {
    let calls = 0;
    const { client } = clientOf(() => {
      calls++;
      return { status: 200, body: { items: [fake(calls)], next_cursor: `c${calls}` } };
    });
    const out = await collectOrders(client, {});
    expect(calls).toBe(EXPORT_MAX_PAGES);
    expect(out).toMatchObject({ status: "ok", truncated: true });
    if (out.status === "ok") expect(out.items).toHaveLength(EXPORT_MAX_PAGES);
  });

  it("is not truncated when the last allowed page has no next cursor", async () => {
    let calls = 0;
    const { client } = clientOf(() => {
      calls++;
      return {
        status: 200,
        body: { items: [fake(calls)], next_cursor: calls === EXPORT_MAX_PAGES ? null : "c" },
      };
    });
    expect(await collectOrders(client, {})).toMatchObject({ status: "ok", truncated: false });
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [503, "unavailable"],
    [400, "rejected"],
  ])("returns the failure %i and no rows, also on a later page", async (code, status) => {
    const { client } = clientOf((c) =>
      c === null
        ? { status: 200, body: { items: [fake(1)], next_cursor: "c1" } }
        : { status: code },
    );
    expect(await collectOrders(client, {})).toEqual({ status });
  });

  it("returns unavailable when the call throws", async () => {
    const { client } = clientOf(() => "throw");
    expect(await collectOrders(client, {})).toEqual({ status: "unavailable" });
  });
});
