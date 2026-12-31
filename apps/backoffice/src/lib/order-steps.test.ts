import type { ParcelStatus } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import type { OrderStatus } from "./order-filters";
import { orderSteps } from "./order-steps";
import type { OrderDetail } from "./orders";

const NOW = new Date("2026-12-10T12:00:00Z");
const at = (h: number) => `2026-12-10T0${h}:00:00Z`;
const order = (
  status: OrderStatus,
  events: OrderStatus[],
  over: Partial<{ eta_at: string; parcel: ParcelStatus }> = {},
) =>
  ({
    status,
    created_at: at(0),
    events: events.map((s, i) => ({ status: s, at: at(i + 1) })),
    eta_at: over.eta_at ?? null,
    cancel: null,
    parcels: [{ status: over.parcel ?? "to_collect" }],
  }) as unknown as OrderDetail;

const line = (o: OrderDetail) =>
  orderSteps(o, NOW).map((s) =>
    [s.state, s.at?.slice(12, 13) ?? "-", ...s.notes.map((n) => n.kind)].join(" "),
  );

describe("BO10 the step line of an order", () => {
  it("marks what the history holds and the step that comes next", () => {
    expect(line(order("received", ["received"]))).toEqual([
      "done 0",
      "current -",
      "todo -",
      "todo -",
      "todo -",
    ]);
    expect(
      line(order("delivered", ["received", "confirmed", "picked_up", "in_transit", "delivered"])),
    ).toEqual(["done 0", "done 2", "done 3", "done 4", "done 5"]);
  });

  it("marks the delivery as going on while in transit", () => {
    const o = order("in_transit", ["confirmed", "picked_up", "in_transit"]);
    expect(line(o).slice(2)).toEqual(["done 2", "current 3", "todo -"]);
  });

  it("marks a failed pickup, without a promised time", () => {
    const o = order("pickup_failed", ["received", "confirmed", "assigned", "pickup_failed"]);
    expect(line(o).slice(1, 3)).toEqual(["done 2", "failed 4 pickupFailed"]);
  });

  it("marks a late order on the current step and keeps the promised time", () => {
    const o = order("in_transit", ["confirmed", "picked_up", "in_transit"], { eta_at: at(9) });
    expect(line(o)).toEqual(["done 0", "done 1", "done 2", "late 3 late", "todo - promised"]);
    expect(orderSteps(o, NOW)[3]!.notes[0]).toEqual({ kind: "late", minutes: 180 });
  });

  it("marks a failed delivery on the delivery step", () => {
    const o = order("in_transit", ["confirmed", "picked_up", "in_transit"], {
      parcel: "delivery_failed",
    });
    // The history has no time for the failure: the departure time is not shown beside it.
    expect(line(o)[3]).toBe("failed - deliveryFailed");
  });

  it("marks where an order stopped", () => {
    expect(line(order("canceled", ["received", "canceled"]))).toEqual(["done 0", "failed 2"]);
    expect(
      orderSteps(order("canceled", ["received", "confirmed", "canceled"]), NOW).map((s) => s.key),
    ).toEqual(["created", "confirmed", "canceled"]);
    expect(line(order("lost", ["confirmed", "picked_up", "lost"]))[3]).toBe("failed 3 lost");
    expect(line(order("returned", ["confirmed", "picked_up", "in_transit", "returned"]))[4]).toBe(
      "failed 4 returned",
    );
    expect(
      line(order("partially_delivered", ["picked_up", "in_transit", "partially_delivered"]))[4],
    ).toBe("failed 3 partial");
  });

  it("says of the steps a finished order never reached that they are not to come", () => {
    expect(line(order("lost", ["confirmed", "picked_up", "lost"]))[4]).toBe("skipped -");
    expect(line(order("returned", ["confirmed", "picked_up", "returned"]))[3]).toBe("skipped -");
  });
});
