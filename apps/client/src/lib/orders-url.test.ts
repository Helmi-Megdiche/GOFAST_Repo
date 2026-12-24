import { describe, expect, it } from "vitest";
import { buildOrdersPage, type OrderFilter, type OrderRow } from "@/lib/data/orders-page";
import type { OrderStatus } from "@/lib/data/states";
import { APP_ORDERS_URL } from "./orders-url";

const parse = (search: string) => APP_ORDERS_URL.parse(new URLSearchParams(search));

describe("APP-05 the app's list URL", () => {
  it("APP-05 opens on the orders under way, and Toutes has its own name", () => {
    expect(parse("").filter).toBe("inProgress");
    expect(parse("statut=toutes").filter).toBe("all");
    expect(parse("statut=livrees").filter).toBe("delivered");
    const all = APP_ORDERS_URL.toParams({ filter: "all", month: null, q: "", page: 1 });
    expect(all).toEqual({ statut: "toutes" });
  });

  it("APP-05 a search with no chip looks everywhere, with a chip stays in it; no month", () => {
    expect(parse("q=ab").filter).toBe("all");
    expect(parse("q=ab&statut=livrees").filter).toBe("delivered");
    expect(parse("mois=2026-10").month).toBeNull();
  });
});

describe("APP-05 RV-14 every status has a place in the app's chips", () => {
  const PLACES: Record<OrderStatus, OrderFilter[]> = {
    received: ["inProgress", "all"],
    confirmed: ["inProgress", "all"],
    assigned: ["inProgress", "all"],
    pickup_failed: ["inProgress", "failed", "all"],
    picked_up: ["inProgress", "all"],
    in_transit: ["inProgress", "all"],
    delivered: ["delivered", "all"],
    partially_delivered: ["failed", "all"],
    returned: ["failed", "all"],
    lost: ["failed", "all"],
    canceled: ["all"],
  };
  for (const [status, places] of Object.entries(PLACES) as [OrderStatus, OrderFilter[]][])
    it(`APP-05 ${status}`, () => {
      const row: OrderRow = {
        code: "FG-5A1C-0701",
        recipientName: "Personne 1",
        service: "standard",
        status,
        createdAt: "2026-11-04T09:00:00Z",
        totalMillimes: 1,
        codTotalMillimes: 0,
      };
      const found = (["inProgress", "delivered", "failed", "all"] as const).filter(
        (filter) =>
          buildOrdersPage([row], { filter, month: null, q: "", page: 1 }, { forApp: true })
            .total === 1,
      );
      expect(found).toEqual(places);
    });
});
