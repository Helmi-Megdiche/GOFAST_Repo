import { describe, expect, it } from "vitest";
import type { OrderStatus } from "../data/states";
import { checkingStep } from "./confirmation-step";

describe("W16 checking step (GH-141, CMD-06)", () => {
  it("a received order is being checked", () => {
    expect(checkingStep("received")).toBe("current");
  });

  it.each<OrderStatus>(["confirmed", "assigned", "pickup_failed", "picked_up", "delivered"])(
    "%s has been checked",
    (status) => {
      expect(checkingStep(status)).toBe("done");
    },
  );

  it("a canceled order has no timeline", () => {
    expect(checkingStep("canceled")).toBeNull();
  });

  it("a status the web does not know yet counts as checked", () => {
    expect(checkingStep("a_future_status" as OrderStatus)).toBe("done");
  });
});
