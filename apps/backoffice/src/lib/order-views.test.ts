import { FINAL_ORDER_STATES } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import { filtersToSearch, parseOrderFilters } from "./order-filters";
import { hasFilters, isView, ORDER_VIEWS, toggleNoDriver, toggleView } from "./order-views";

const from = (search: string) => parseOrderFilters(new URLSearchParams(search));

describe("BO4 the views of A02", () => {
  it("holds these states", () => {
    expect(ORDER_VIEWS).toEqual({
      inProgress: ["received", "confirmed", "assigned", "pickup_failed", "picked_up", "in_transit"],
      toConfirm: ["received"],
      delivered: ["delivered"],
      failed: ["pickup_failed", "partially_delivered", "returned", "lost"],
    });
    for (const s of ORDER_VIEWS.inProgress) expect(FINAL_ORDER_STATES).not.toContain(s);
  });

  it("is active when the address holds exactly its states, in any order of the address", () => {
    expect(
      isView(
        from("status=lost&status=returned&status=partially_delivered&status=pickup_failed"),
        "failed",
      ),
    ).toBe(true);
    expect(isView(from("status=received"), "toConfirm")).toBe(true);
    expect(isView(from("status=received&late=1&zone=x"), "toConfirm")).toBe(true);
    expect(isView(from("status=received&status=delivered"), "toConfirm")).toBe(false);
    expect(isView(from("status=received&unassigned=1"), "toConfirm")).toBe(false);
  });

  it("writes `status`, keeps the other filters, goes back to page 1 and turns itself off", () => {
    const on = toggleView(from("late=1&service=express&unassigned=1&cursor=a"), "delivered");
    expect(filtersToSearch(on)).toBe("status=delivered&late=1&service=express");
    expect(filtersToSearch(toggleView(on, "delivered"))).toBe("late=1&service=express");
  });

  it("'Sans livreur' drops the states when turned on only", () => {
    const on = toggleNoDriver(from("status=delivered&late=1"));
    expect(filtersToSearch(on)).toBe("late=1&unassigned=1");
    expect(filtersToSearch(toggleNoDriver(from("status=confirmed&unassigned=1")))).toBe(
      "status=confirmed",
    );
  });

  it("knows when a filter is on", () => {
    expect(hasFilters(from(""))).toBe(false);
    expect(hasFilters(from("cursor=a"))).toBe(false);
    for (const search of [
      "status=lost",
      "late=1",
      "unassigned=1",
      "tracking=FG-12",
      "from=2026-12-01",
      "service=express",
    ])
      expect(hasFilters(from(search))).toBe(true);
  });
});
