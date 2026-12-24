import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import { breakdownRows, fetchBreakdown, type IndicatorsBreakdown } from "./indicators-breakdown";

const figures = (
  [orders_created, orders_delivered, revenue_millimes]: [number, number, number],
  [on_time, late, failed, awaited]: [number, number, number, number],
) => ({
  orders_created,
  orders_delivered,
  revenue_millimes,
  outcomes: { on_time, late, failed, awaited },
});
const zone = (id: string | null, name: string | null) => ({
  zone_id: id,
  name,
  name_ar: id ? "المرسى" : null,
  name_en: null,
  ...figures([3, 2, 5_000], [2, 0, 1, 0]),
});
const answer: IndicatorsBreakdown = {
  month: "2026-11",
  generated_at: "2026-12-22T09:30:00Z",
  total: figures([10, 8, -500], [41, 0, 4, 5]),
  unassigned_credit_notes_millimes: 0,
  by_zone: [zone("z1", "La Marsa"), zone(null, null)],
  by_service: [{ service: "express", ...figures([0, 0, 0], [0, 0, 0, 0]) }],
};
const labels = { noZone: "no zone", service: (s: string) => `offer ${s}` };

describe("GES-08 the lines of the breakdown", () => {
  it("GES-08 takes the total from the answer, rates rounded down with their counts", () => {
    const { total } = breakdownRows(answer, "en", labels);
    expect(total).toMatchObject({ ordersCreated: 10, ordersDelivered: 8, revenue: -500 });
    // 41 of 45 is 91.1 %, 41 of 46 is 89.1 %: never rounded up.
    expect(total.delivery).toEqual({ part: 41, total: 45, percent: "91%" });
    expect(total.onTime).toEqual({ part: 41, total: 46, percent: "89%" });
  });
  it("GES-08 counts late orders as delivered but not as on time", () => {
    const late = { ...answer, total: figures([4, 4, 0], [1, 2, 1, 3]) };
    const { total } = breakdownRows(late, "en", labels);
    expect(total.delivery).toMatchObject({ part: 3, total: 4 });
    expect(total.onTime).toMatchObject({ part: 1, total: 6 });
  });
  it("GES-08 has no rate over 0", () => {
    const [express] = breakdownRows(answer, "fr", labels).service;
    expect(express).toMatchObject({ label: "offer express", delivery: null, onTime: null });
  });
  it("GES-08 names a zone in the language of the screen, French when it has none", () => {
    const names = (locale: "fr" | "ar" | "en") =>
      breakdownRows(answer, locale, labels).zone.map((r) => r.label);
    expect(names("fr")).toEqual(["La Marsa", "no zone"]);
    expect(names("ar")).toEqual(["المرسى", "no zone"]);
    expect(names("en")).toEqual(["La Marsa", "no zone"]);
  });
  it("GES-08 gives the unassigned credit notes as an amount to take off, only when there are some", () => {
    expect(breakdownRows(answer, "fr", labels).unassigned).toBeNull();
    const some = { ...answer, unassigned_credit_notes_millimes: 1_250 };
    expect(breakdownRows(some, "fr", labels).unassigned).toBe(-1_250);
  });
});

describe("GES-08 DR02 GET /v1/indicators/breakdown", () => {
  const respond = (status: number) => {
    const asked: string[] = [];
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetch: async (request: Request) => {
        asked.push(request.url);
        return new Response(JSON.stringify(status === 200 ? answer : {}), {
          status,
          headers: { "content-type": "application/json" },
        });
      },
    });
    return { client, asked };
  };

  it("GES-08 asks for the month and returns the answer", async () => {
    const { client, asked } = respond(200);
    expect(await fetchBreakdown(client, "2026-11")).toEqual({ status: "ok", breakdown: answer });
    expect(asked).toEqual(["http://api.test/v1/indicators/breakdown?month=2026-11"]);
  });
  it("DR02 maps the failures", async () => {
    for (const [status, expected] of [
      [400, "unavailable"],
      [401, "unauthorized"],
      [403, "forbidden"],
      [500, "unavailable"],
    ] as const) {
      expect(await fetchBreakdown(respond(status).client, "2026-11")).toEqual({ status: expected });
    }
  });
});
