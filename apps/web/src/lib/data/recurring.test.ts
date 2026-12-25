import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setClock } from "../order/clock";
import { useMemoryStorage } from "../storage";
import { findById, sessionFor } from "./accounts";
import { listOrders } from "./account-orders";
import { seedOrderFixtures } from "./fixtures/orders";
import { createMockRecurring } from "./recurring";

// Wednesday 4 Nov 2026, 09:30 in Tunis.
const T0 = Date.parse("2026-11-04T08:30:00Z");

beforeEach(() => {
  useMemoryStorage();
  setClock(() => T0);
  seedOrderFixtures();
});
afterEach(() => setClock(null));

describe("CMD-11 recurring orders on the mock", () => {
  it("CMD-11: what is activated is listed, a day is skipped, then it is stopped", async () => {
    const port = createMockRecurring();
    const sami = sessionFor(findById("acc-customer")!);
    const page = await listOrders(sami, { filter: "delivered", month: null, q: "", page: 1 });
    const source = await port.getSource(sami, page.rows[0]!.code);
    if (source.status !== "found") throw new Error("no source");

    const input = {
      sourceOrderId: source.source.orderId,
      weekdays: [5, 1],
      pickupStart: "09:00",
      pickupEnd: "11:00",
      paymentMode: "cashPickup" as const,
      freightPayerAccepted: false,
      quoteId: "q",
      acceptedTotalMillimes: 7_000,
    };
    await port.create(sami, input, "key-1");
    await port.create(sami, input, "key-1");
    const [first, ...others] = await port.list(sami);
    expect(others).toEqual([]);
    expect(first).toMatchObject({ weekdays: [1, 5], nextDay: { day: "2026-11-06" } });

    await port.skip(sami, first!.id, "2026-11-06");
    expect((await port.list(sami))[0]).toMatchObject({
      nextDay: { day: "2026-11-09" },
      recentDays: [{ day: "2026-11-06", state: "skipped" }],
    });
    await port.stop(sami, first!.id);
    expect((await port.list(sami))[0]).toMatchObject({ stopped: true, nextDay: null });
    expect(await port.list(sessionFor(findById("acc-customer-empty")!))).toEqual([]);
  });
});
