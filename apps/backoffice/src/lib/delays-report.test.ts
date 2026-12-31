import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import {
  delaysReportCsv,
  delaysReportFileName,
  delaysRows,
  fetchDelaysReport,
  type DelaysCsvLabels,
  type DelaysReport,
} from "./delays-report";
import { CSV_BOM as BOM } from "@fastgo/domain";

const counts = (orders: number, on_time: number, late: number, awaited: number) => ({
  orders,
  on_time,
  late,
  awaited,
});
const REPORT: DelaysReport = {
  from: "2026-12-01",
  to: "2026-12-22",
  generated_at: "2026-12-22T09:30:00Z",
  total: counts(8, 5, 2, 1),
  by_service: [
    { service: "express", ...counts(0, 0, 0, 0) },
    { service: "standard", ...counts(7, 5, 1, 1) },
    { service: "scheduled", ...counts(1, 0, 1, 0) },
  ],
  by_zone: [
    { zone_id: "z1", name: "La Marsa", name_ar: "المرسى", name_en: null, ...counts(6, 4, 2, 0) },
    { zone_id: null, name: null, name_ar: null, name_en: null, ...counts(2, 1, 0, 1) },
  ],
};
const labels = { total: "Total", noZone: "Zone non renseignée", service: (s: string) => `O:${s}` };
const csvLabels: DelaysCsvLabels = {
  headers: {
    from: "Du",
    to: "Au",
    group: "Regroupement",
    line: "Ligne",
    orders: "Commandes",
    onTime: "À l'heure",
    onTimeRate: "Ponctualité",
    late: "Livrées en retard",
    awaited: "Pas encore livrées",
  },
  groups: { total: "Total", service: "offre", delivery: "zone de livraison" },
};

describe("BO-17 T31 the lines of the delays report, shared by the screen and the file", () => {
  it("BO-17 the on-time rate is over every order expected, rounded down", () => {
    const rows = delaysRows(REPORT, "en", labels);
    expect(rows.total).toMatchObject({ orders: 8, onTime: 5, late: 2, awaited: 1 });
    expect(rows.total.onTimeRate).toBe("62%");
    expect(rows.service[0]).toMatchObject({ label: "O:express", onTimeRate: null });
  });
  it("BO-17 a zone has the name of the language, else French, else it is not recorded", () => {
    expect(delaysRows(REPORT, "ar", labels).zone.map((r) => r.label)).toEqual([
      "المرسى",
      "Zone non renseignée",
    ]);
    expect(delaysRows(REPORT, "en", labels).zone[0]!.label).toBe("La Marsa");
  });
  it("T31 DR32 the file has the total, every offer and every zone", () => {
    const text = delaysReportCsv(REPORT, "ar", labels, csvLabels);
    expect(text.startsWith(BOM)).toBe(true);
    expect(text).not.toMatch(/[\u061C\u200E\u200F]/);
    const lines = text.slice(BOM.length, -2).split("\r\n");
    expect(lines).toHaveLength(1 + 1 + 3 + 2);
    expect(lines[0]).toBe(
      "Du;Au;Regroupement;Ligne;Commandes;À l'heure;Ponctualité;Livrées en retard;Pas encore livrées",
    );
    expect(lines[2]).toBe("2026-12-01;2026-12-22;offre;O:express;0;0;;0;0");
    expect(lines.at(-1)).toMatch(/;zone de livraison;Zone non renseignée;2;1;[^;]+;0;1$/);
  });
  it("T31 the file is named after the report and its period", () => {
    expect(delaysReportFileName(REPORT)).toBe(
      "apex-delivery-rapport-delais-2026-12-01-2026-12-22.csv",
    );
  });
  it("BO-17 reads GET /v1/reports/delays, and a refused period names its field", async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe("/v1/reports/delays");
      return new Response(
        JSON.stringify({ error: { fields: [{ name: "to", reason: "tooLong" }] } }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetch });
    await expect(fetchDelaysReport(client, "2025-01-01", "2026-12-22")).resolves.toEqual({
      status: "period",
      fault: { field: "to", problem: "tooLong" },
    });
  });
});
