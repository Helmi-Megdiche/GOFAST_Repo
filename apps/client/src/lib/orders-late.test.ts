import { beforeEach, describe, expect, it } from "vitest";
import { createApiClient } from "@/lib/api/client";
import { createApiOrders } from "@/lib/api/orders";
import { adoptSession, clearSessionCopy, type Session } from "@/lib/data/session";

const person = (id: string): Session => ({
  accountId: id,
  userId: id,
  role: null,
  kind: "customer",
  contract: null,
  phoneVerified: true,
  maskedPhone: "",
});
const QUERY = { filter: "all", month: null, q: "", page: 1 } as const;

const order = (name: string) => ({
  tracking_number: `FG-5A1C-${name}`,
  recipient: { name },
  service: "standard",
  status: "confirmed",
  created_at: "2026-11-04T09:00:00Z",
  total_millimes: 1,
  cod_total_millimes: 0,
});

describe("APP-05 the list the orders port keeps", () => {
  beforeEach(() => localStorage.clear());

  it("APP-05 a read that ran across a change of account is never served again", async () => {
    let token = "a";
    let calls = 0;
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetch: async (request) => {
        calls += 1;
        const next = new URL(request.url).searchParams.get("cursor") ? null : "p2";
        const items = [order(token === "a" ? "A" : "B")];
        // A signs out and B signs in while A's second page is still to be asked.
        if (calls === 1) {
          clearSessionCopy();
          adoptSession(person("b"));
          token = "b";
        }
        return Response.json({ items, next_cursor: next });
      },
    });
    const orders = createApiOrders(client);
    adoptSession(person("a"));
    const late = await orders.listOrders(person("a"), QUERY);
    expect(late.rows.map((row) => row.recipientName)).toContain("B");

    // A signs in again: what was read with B's token is asked anew.
    clearSessionCopy();
    adoptSession(person("a"));
    token = "a";
    const again = await orders.listOrders(person("a"), QUERY);
    expect(again.rows.map((row) => row.recipientName)).toEqual(["A", "A"]);
  });
});
