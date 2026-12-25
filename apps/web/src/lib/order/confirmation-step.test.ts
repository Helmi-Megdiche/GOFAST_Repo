import { describe, expect, it } from "vitest";
import type { OrderStatus } from "../data/states";
import { checkingStep } from "./confirmation-step";

describe("W16 checking step (GH-141, CMD-06)", () => {
  it("a received order is being checked", () => {
    expect(checkingStep("received")).toBe("current");
  });

  it.each<OrderStatus>(["confirmed", "assigned"])("%s has been checked", (status) => {
    expect(checkingStep(status)).toBe("done");
  });

  it.each<OrderStatus>([
    "pickup_failed",
    "picked_up",
    "in_transit",
    "delivered",
    "partially_delivered",
    "returned",
    "lost",
  ])("GH-616 %s: the next steps are over, no timeline", (status) => {
    expect(checkingStep(status)).toBeNull();
  });

  it("a canceled order has no timeline", () => {
    expect(checkingStep("canceled")).toBeNull();
  });

  it("a status the web does not know yet counts as checked", () => {
    expect(checkingStep("a_future_status" as OrderStatus)).toBe("done");
  });
});
