import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import { fetchOrdersReport, reportRows, shareOf, type ReportLabels } from "./orders-report";
import { REPORT } from "./orders-report-fixture";

const labels: ReportLabels = {
  total: "Total",
  status: (s) => `S:${s}`,
  service: (s) => `O:${s}`,
  noZone: "Zone non renseignée",
  noName: "Nom non renseigné",
  others: (n) => `Autres clients (${n})`,
};
const sum = (rows: { orders: number }[]) => rows.reduce((a, r) => a + r.orders, 0);

describe("BO-17 T31 the lines of the orders report, shared by the screen and the file", () => {
  const rows = reportRows(REPORT, "fr", labels);
  it("BO-17 every group sums to the total", () => {
    expect(rows.total.orders).toBe(8);
    for (const group of [rows.status, rows.service, rows.pickup, rows.delivery, rows.customer])
      expect(sum(group)).toBe(8);
    expect(rows.status).toHaveLength(11);
  });
  it("BO-17 a share has one decimal in the format of the language", () => {
    expect(shareOf(1, 8, "fr")).toBe(
      new Intl.NumberFormat("fr-TN", {
        style: "percent",
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }).format(0.125),
    );
    expect(shareOf(1, 8, "en")).toBe("12.5%");
    expect(shareOf(5, 8, "ar")).toMatch(/62/);
    expect(rows.service[1]!.share).toBe(shareOf(7, 8, "fr"));
  });
  it("BO-17 a zero total has no share", () => {
    expect(shareOf(0, 0, "fr")).toBeNull();
    const empty = reportRows({ ...REPORT, total: 0 }, "fr", labels);
    expect(empty.total.share).toBeNull();
    expect(empty.status[0]!.share).toBeNull();
  });
  it("BO-17 a closed account, a missing zone and the other customers are named", () => {
    expect(rows.customer.map((r) => r.label)).toEqual([
      "=1+1",
      "Ben Ali, Sami",
      "Nom non renseigné",
      "Autres clients (2)",
    ]);
    expect(rows.pickup.map((r) => r.label)).toEqual(["Centre", "Zone non renseignée"]);
    expect(rows.pickup[1]!.orders).toBe(0);
  });
  it("BO-17 the zone is named in the language", () => {
    expect(reportRows(REPORT, "ar", labels).delivery[0]!.label).toBe("الوسط");
    expect(reportRows(REPORT, "en", labels).delivery[0]!.label).toBe("Center");
  });
  it("BO-17 no line for other customers when there are none", () => {
    const none = { ...REPORT, other_customers: { customers: 0, orders: 0 } };
    expect(reportRows(none, "fr", labels).customer).toHaveLength(3);
  });
});

describe("BO-17 DR32 GET /v1/reports/orders", () => {
  const read = (status: number, body: unknown) => {
    const fetch = vi.fn(
      async (_r: Request) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
    );
    return { fetch, client: createApiClient({ fetch, baseUrl: "http://x.test" }) };
  };
  it("BO-17 asks the period and answers the report", async () => {
    const { fetch, client } = read(200, REPORT);
    expect(await fetchOrdersReport(client, "2026-12-01", "2026-12-22")).toEqual({
      status: "ok",
      report: REPORT,
    });
    expect(fetch.mock.calls[0]![0].url).toContain(
      "/v1/reports/orders?from=2026-12-01&to=2026-12-22",
    );
  });
  it("BO-17 names a refused period, 401, 403 and failures", async () => {
    const refused = (reason: string) => ({ error: { fields: [{ name: "to", reason }] } });
    const ask = async (status: number, body: unknown) =>
      fetchOrdersReport(read(status, body).client, "a", "b");
    expect(await ask(400, refused("tooLong"))).toEqual({
      status: "period",
      fault: { field: "to", problem: "tooLong" },
    });
    expect(await ask(400, refused("invalid"))).toEqual({
      status: "period",
      fault: { field: "to", problem: "order" },
    });
    for (const field of ["from", "to"])
      expect(await ask(400, { error: { fields: [{ name: field, reason: "format" }] } })).toEqual({
        status: "period",
        fault: { field, problem: "badDate" },
      });
    expect(await ask(400, {})).toEqual({ status: "unavailable" });
    expect(await ask(401, {})).toEqual({ status: "unauthorized" });
    expect(await ask(403, {})).toEqual({ status: "forbidden" });
    expect(await ask(500, {})).toEqual({ status: "unavailable" });
  });
});
