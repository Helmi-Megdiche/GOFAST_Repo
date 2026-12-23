import { describe, expect, it } from "vitest";
import type { ApiClient } from "./api";
import { collectInvoices } from "./invoices-export";
import { EXPORT_MAX_PAGES } from "./orders-export";

type Reply = { status: number; body?: unknown };
const clientOf = (replies: (cursor: string | null) => Reply) => {
  const seen: unknown[] = [];
  const client = {
    GET: async (_path: string, init: { params: { query: Record<string, unknown> } }) => {
      seen.push(init.params.query);
      const r = replies((init.params.query.cursor as string | undefined) ?? null);
      return {
        data: r.status === 200 ? r.body : undefined,
        response: { ok: r.status === 200, status: r.status },
      };
    },
  } as unknown as ApiClient;
  return { client, seen };
};

describe("FIN-07 DR25 RA17 collectInvoices", () => {
  it("walks every page of the current filter from the first one", async () => {
    const { client, seen } = clientOf((c) =>
      c === null
        ? { status: 200, body: { items: [{ id: 1 }], next_cursor: "c1" } }
        : { status: 200, body: { items: [{ id: 2 }], next_cursor: null } },
    );
    expect(await collectInvoices(client, { overdue: true })).toEqual({
      status: "ok",
      items: [{ id: 1 }, { id: 2 }],
      truncated: false,
    });
    expect(seen).toEqual([
      { overdue: true, limit: 100 },
      { overdue: true, limit: 100, cursor: "c1" },
    ]);
  });
  it("gives no rows when a page fails, and says when it is cut", async () => {
    const failing = clientOf((c) =>
      c === null ? { status: 200, body: { items: [], next_cursor: "c1" } } : { status: 500 },
    );
    expect(await collectInvoices(failing.client, {})).toEqual({ status: "unavailable" });
    const endless = clientOf(() => ({ status: 200, body: { items: [{}], next_cursor: "n" } }));
    const out = await collectInvoices(endless.client, {});
    expect(out.status === "ok" && out.truncated).toBe(true);
    expect(endless.seen).toHaveLength(EXPORT_MAX_PAGES);
  });
});
