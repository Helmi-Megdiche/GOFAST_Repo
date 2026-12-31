import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  fetchRecurringOrders,
  lastMissed,
  lastOrdered,
  reasonKey,
  recurringView,
  recurringState,
  type RecurringOrder,
} from "./recurring-orders";

const item = (over: Partial<RecurringOrder> = {}): RecurringOrder =>
  ({ stopped_at: null, waiting: [], recent_days: [], ...over }) as RecurringOrder;
const waiting = [{ reason: "priceChanged" }] as RecurringOrder["waiting"];
const day = (state: string, n: string) =>
  ({ day: n, state }) as RecurringOrder["recent_days"][number];

describe("CMD-11 BO-10 DR03 the recurring orders of a customer", () => {
  it("says the state: stopped wins over waiting", () => {
    expect(recurringState(item())).toBe("active");
    expect(recurringState(item({ waiting }))).toBe("waiting");
    expect(recurringState(item({ waiting, stopped_at: "2026-12-01T00:00:00Z" }))).toBe("stopped");
  });
  it("filters the views: live keeps the waiting ones", () => {
    const all = [item(), item({ waiting }), item({ stopped_at: "2026-12-01T00:00:00Z" })];
    expect(recurringView(all, "all")).toEqual(all);
    expect(recurringView(all, "live")).toEqual([all[0], all[1]]);
    expect(recurringView(all, "waiting")).toEqual([all[1]]);
    expect(recurringView(all, "stopped")).toEqual([all[2]]);
  });
  it("shows none as running for a closed customer: nothing more is placed", () => {
    const all = [item(), item({ waiting })];
    expect(recurringView(all, "live", true)).toEqual([]);
    expect(recurringView(all, "waiting", true)).toEqual([]);
    expect(recurringView(all, "stopped", true)).toEqual(all);
  });
  it("takes the newest ordered day, else says which 'none' it is", () => {
    const days = [day("waiting", "a"), day("ordered", "b"), day("ordered", "c")];
    expect(lastOrdered(item({ recent_days: days }))).toBe(days[1]);
    expect(lastOrdered(item({ recent_days: [day("skipped", "a")] }))).toBe("none");
    const ten = Array.from({ length: 10 }, (_, i) => day("skipped", String(i)));
    expect(lastOrdered(item({ recent_days: ten }))).toBe("noneRecently");
  });
  it("CMD-11: a missed day is told until a later day is decided", () => {
    const days = [day("waiting", "a"), day("missed", "b"), day("ordered", "c")];
    expect(lastMissed(item({ recent_days: days }))).toBe(days[1]);
    expect(
      lastMissed(item({ recent_days: [day("ordered", "a"), day("missed", "b")] })),
    ).toBeUndefined();
    expect(lastMissed(item())).toBeUndefined();
  });
  it("names a reason for staff, an unknown code as unknown", () => {
    // SEC3 R104: with the limits of a new account.
    for (const code of [
      "priceChanged",
      "paymentRefused",
      "holderGone",
      "phoneRequired",
      "late",
      "tooManyUnconfirmed",
      "tooManyToRecipient",
    ])
      expect(reasonKey(code)).toBe(code);
    expect(reasonKey("somethingNew")).toBe("unknown");
    expect(reasonKey("toString")).toBe("unknown");
  });
  it("asks the list of one customer and answers items or the failure", async () => {
    const seen: string[] = [];
    const client = (status: number, body: unknown) =>
      createApiClient({
        baseUrl: "http://api.test",
        fetch: async (input: Request) => {
          seen.push(input.url);
          return Response.json(body, { status });
        },
      });
    expect(await fetchRecurringOrders(client(200, { items: [] }), "c1")).toEqual({
      status: "ok",
      items: [],
    });
    expect(seen[0]).toBe("http://api.test/v1/recurring-orders?customer_record_id=c1");
    expect(await fetchRecurringOrders(client(403, {}), "c1")).toEqual({ status: "forbidden" });
    expect(await fetchRecurringOrders(client(500, {}), "c1")).toEqual({ status: "unavailable" });
  });
});
