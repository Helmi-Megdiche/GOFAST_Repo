import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import { CSV_BOM as BOM } from "@fastgo/domain";
import { SATISFACTION, satisfactionLabels } from "./report-samples";
import {
  fetchSatisfactionReport,
  satisfactionReportCsv,
  satisfactionReportFileName,
  satisfactionRows,
  satisfactionTables,
} from "./satisfaction-report";

const { rows: labels, csv, tables } = satisfactionLabels;
const NONE = {
  ...SATISFACTION,
  total: { ratings: 0, stars_total: 0, by_customers: 0, by_recipients: 0, claims: 0 },
  by_driver: [],
};

describe("BO-17 T31 the lines of the satisfaction report", () => {
  it("ESP-07 averages and shares are rounded down, a week is named by its two days", () => {
    const rows = satisfactionRows(SATISFACTION, "fr", labels);
    // 14 / 3 is 4,67.
    expect(rows.total.average).toBe("4,6");
    expect(rows.period[0]!.label).toBe("1er décembre 2026 – 6 décembre 2026");
    expect(rows.period[1]).toMatchObject({ ratings: 0, average: null, claims: 1 });
    expect(rows.stars[0]!.share).toMatch(/^66\s%$/);
    expect(rows.tag.map((r) => r.share)).toEqual([null, null, null, null]);
    expect(rows.driver[1]).toMatchObject({ label: "Nom non renseigné", hasPage: false });
  });
  it("BO-17 a month is named by its month", () => {
    const month = { ...SATISFACTION, period_unit: "month" as const };
    expect(satisfactionRows(month, "fr", labels).period[0]!.label).toBe("décembre 2026");
  });
  it("BO-17 an empty period has the total alone", () => {
    const rows = satisfactionRows(NONE, "fr", labels);
    expect(rows.total.average).toBeNull();
    expect([rows.period, rows.stars, rows.tag, rows.category, rows.driver].flat()).toEqual([]);
    expect(satisfactionTables(NONE, "fr", labels, tables)).toHaveLength(1);
  });
  it("T31 DR32 the file has one line per figure of the screen, and no direction mark", () => {
    const text = satisfactionReportCsv(SATISFACTION, "ar", labels, csv);
    expect(text).not.toMatch(/[\u061C\u200E\u200F]/);
    // Header, total, 2 weeks, 5 stars, 4 words, 5 subjects, 2 drivers.
    expect(text.slice(BOM.length, -2).split("\r\n")).toHaveLength(20);
    expect(satisfactionReportFileName(SATISFACTION)).toBe(
      "apex-delivery-rapport-satisfaction-2026-12-01-2026-12-13.csv",
    );
  });
  it("BO-17 reads GET /v1/reports/satisfaction", async () => {
    const fetch = vi.fn(async (request: Request) => {
      const url = new URL(request.url);
      expect(url.pathname + url.search).toBe(
        "/v1/reports/satisfaction?from=2026-12-01&to=2026-12-13",
      );
      return new Response(JSON.stringify(SATISFACTION), {
        headers: { "content-type": "application/json" },
      });
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetch });
    await expect(fetchSatisfactionReport(client, "2026-12-01", "2026-12-13")).resolves.toEqual({
      status: "ok",
      report: SATISFACTION,
    });
  });
});
