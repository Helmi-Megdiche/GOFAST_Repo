import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import {
  customersReportCsv,
  customersReportFileName,
  customersRows,
  customersTables,
  fetchCustomersReport,
} from "./customers-report";
import { formatPercent } from "./drivers";
import { CSV_BOM as BOM } from "@fastgo/domain";
import { CUSTOMERS, customersLabels, withoutRevenue } from "./report-samples";

const { rows: labels, csv, tables } = customersLabels;

describe("BO-17 T31 the lines of the customers report", () => {
  it("BO-17 the return rate is over all orders, rounded down, as on A11", () => {
    const { total, customers } = customersRows(CUSTOMERS, "fr", labels);
    expect(total).toMatchObject({ customers: 4, orders: 9, returned: 2, revenue: 61_999 });
    expect(total.returnRate).toBe(formatPercent(22, "fr"));
    expect(customers.map((r) => r.named)).toEqual([true, false, false]);
    expect(customers.at(-1)).toMatchObject({ label: "Autres (2)", kind: null, orders: 2 });
  });
  it("DR32 the file has the total then every customer, the amount in millimes and in dinars", () => {
    const lines = customersReportCsv(CUSTOMERS, "fr", labels, csv)
      .slice(BOM.length, -2)
      .split("\r\n");
    expect(lines).toHaveLength(5);
    expect(lines[1]).toContain(";4;9;1;2;");
    expect(lines[1]).toContain(";61999;");
    expect(lines[2]).toContain("'=1+1");
  });
  it("DR02 with no revenue, the files have no revenue column at all", () => {
    const hidden = withoutRevenue(CUSTOMERS);
    expect(customersRows(hidden, "fr", labels).total.revenue).toBeNull();
    const text = customersReportCsv(hidden, "fr", labels, csv);
    expect(text).not.toContain("CA");
    expect(text).not.toContain("TND");
    for (const table of customersTables(hidden, "fr", labels, tables)) {
      expect(table.columns.map((c) => c.kind)).not.toContain("money");
      for (const row of table.rows) expect(row).toHaveLength(table.columns.length);
    }
  });
  it("BO-17 an empty period keeps the total alone", () => {
    const zero = { customers: 0, orders: 0, canceled: 0, returned: 0, revenue_millimes: 0 };
    const none = { ...CUSTOMERS, total: zero, by_customer: [], other_customers: zero };
    expect(customersRows(none, "fr", labels).total.returnRate).toBeNull();
    expect(customersTables(none, "fr", labels, tables)).toHaveLength(1);
  });
  it("T31 the file is named after the report and its period", () => {
    expect(customersReportFileName(CUSTOMERS)).toBe(
      "apex-delivery-rapport-clients-2026-12-01-2026-12-22.csv",
    );
  });
  it("BO-17 reads GET /v1/reports/customers", async () => {
    const fetch = vi.fn(async (request: Request) => {
      const url = new URL(request.url);
      expect(url.pathname + url.search).toBe("/v1/reports/customers?from=2026-12-01&to=2026-12-22");
      return new Response(JSON.stringify(CUSTOMERS), {
        headers: { "content-type": "application/json" },
      });
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetch });
    await expect(fetchCustomersReport(client, "2026-12-01", "2026-12-22")).resolves.toEqual({
      status: "ok",
      report: CUSTOMERS,
    });
  });
});
