import { describe, expect, it } from "vitest";
import { comingStep, orderProgress, returningCount } from "./progress";

const reached = (status: Parameters<typeof orderProgress>[0]) =>
  orderProgress(status)
    ?.steps.filter((step) => step.reached)
    .map((step) => step.key);

describe("H1 the bar of an order", () => {
  it("names the steps passed so far", () => {
    expect(reached("received")).toEqual([]);
    expect(reached("assigned")).toEqual(["confirmed"]);
    expect(reached("in_transit")).toEqual(["confirmed", "picked_up", "in_transit"]);
  });

  it("never goes back while the order goes on, and is never full before the delivery", () => {
    const order = ["received", "confirmed", "assigned", "picked_up", "in_transit"] as const;
    const percents = order.map((status) => orderProgress(status)!.percent);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(percents.at(-1)).toBeLessThan(100);
  });

  it("an order that is over has no bar", () => {
    for (const status of [
      "delivered",
      "partially_delivered",
      "returned",
      "lost",
      "canceled",
    ] as const)
      expect(orderProgress(status)).toBeNull();
  });
});

describe("R501 parcels that go back to their sender", () => {
  it("are counted once nothing is left to hand over", () => {
    expect(returningCount(["returning"])).toBe(1);
    expect(returningCount(["handed_over", "returning", "returning", "lost"])).toBe(2);
    expect(returningCount(["in_transit", "returning"])).toBe(0);
    expect(returningCount(["delivery_failed", "returning"])).toBe(0);
    expect(returningCount(["returned", "handed_over"])).toBe(0);
  });

  it("the step to come is the end the order will have, and an order that is over has none", () => {
    expect(comingStep("in_transit", ["returning"])).toBe("returned");
    expect(comingStep("in_transit", ["returning", "lost", "canceled"])).toBe("returned");
    expect(comingStep("in_transit", ["handed_over", "returning"])).toBe("partially_delivered");
    expect(comingStep("in_transit", ["in_transit", "returning"])).toBe("partially_delivered");
    expect(comingStep("in_transit", ["delivery_failed", "taken"])).toBe("delivered");
    expect(comingStep("in_transit", ["at_depot", "lost"])).toBe("partially_delivered");
    expect(comingStep("confirmed", ["canceled"])).toBe("delivered");
    expect(comingStep("pickup_failed", ["to_collect"])).toBe("delivered");
    expect(comingStep("returned", ["returned"])).toBeNull();
  });
});
