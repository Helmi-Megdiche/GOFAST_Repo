import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import {
  driversReportCsv,
  driversReportFileName,
  driversRows,
  fetchDriversReport,
  type DriversCsvLabels,
  type DriversReport,
} from "./drivers-report";
import { formatPercent } from "./drivers";
import { CSV_BOM as BOM } from "@fastgo/domain";

const counts = (
  missions: number,
  succeeded: number,
  deliveries: number,
  deliveries_timed: number,
  deliveries_on_time: number,
  deliveries_claimed: number,
  ratings = 0,
  stars_total = 0,
) => ({
  missions,
  succeeded,
  deliveries,
  deliveries_timed,
  deliveries_on_time,
  deliveries_claimed,
  ratings,
  stars_total,
});
const REPORT: DriversReport = {
  from: "2026-12-01",
  to: "2026-12-22",
  generated_at: "2026-12-22T09:30:00Z",
  total: counts(251, 249, 130, 100, 97, 3, 24, 115),
  by_driver: [
    { driver_id: "a", name: "=1+1", has_page: true, ...counts(250, 249, 130, 100, 97, 3, 21, 101) },
    { driver_id: "b", name: null, has_page: false, ...counts(1, 0, 0, 0, 0, 0) },
    // Rated in the period without a mission in it.
    { driver_id: "c", name: "Sonia Test", has_page: true, ...counts(0, 0, 0, 0, 0, 0, 3, 14) },
  ],
};
const labels = { total: "Total", noName: "Nom non renseigné" };
const csvLabels: DriversCsvLabels = {
  headers: {
    from: "Du",
    to: "Au",
    group: "Regroupement",
    line: "Ligne",
    missions: "Courses",
    succeeded: "Réussies",
    successRate: "Réussite",
    timed: "Avec horaire",
    onTime: "À l'heure",
    onTimeRate: "Ponctualité",
    late: "En retard",
    deliveries: "Livraisons",
    claimed: "Livraisons avec réclamation",
    ratings: "Notes",
    average: "Note moyenne",
  },
  groups: { total: "Total", driver: "livreur" },
};

describe("BO-17 T31 the lines of the drivers report, shared by the screen and the file", () => {
  it("BO-17 late is the timed deliveries less those on time, rates are rounded down", () => {
    const { total, drivers } = driversRows(REPORT, "fr", labels);
    expect(total).toMatchObject({ label: "Total", missions: 251, late: 3, claimed: 3 });
    // 249 of 250 is 99,6 %: never 100 %.
    expect(drivers[0]!.successRate).toBe(formatPercent(99, "fr"));
    expect(drivers[0]!.onTimeRate).toBe(formatPercent(97, "fr"));
  });
  it("BO-17 a line says whether the driver has a page; the total has none", () => {
    const { total, drivers } = driversRows(REPORT, "fr", labels);
    expect([total, ...drivers].map((r) => r.hasPage)).toEqual([false, true, false, true]);
  });
  it("BO-17 nothing to divide has no rate, and a driver without a name is named so", () => {
    const [, none, rated] = driversRows(REPORT, "fr", labels).drivers;
    expect(none).toMatchObject({ label: "Nom non renseigné", onTimeRate: null, late: 0 });
    expect(none!.successRate).toBe(formatPercent(0, "fr"));
    expect(none!.average).toBeNull();
    // 14 / 3 is 4,67: rounded down.
    expect(rated).toMatchObject({ missions: 0, successRate: null, ratings: 3, average: "4,6" });
  });
  it("T31 DR32 the file has the total and every driver, one column per count and rate", () => {
    const text = driversReportCsv(REPORT, "ar", labels, csvLabels);
    expect(text.startsWith(BOM)).toBe(true);
    // No invisible direction mark: a spreadsheet would read the cell as text.
    expect(text).not.toMatch(/[\u061C\u200E\u200F]/);
    const lines = text.slice(BOM.length, -2).split("\r\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe(
      "Du;Au;Regroupement;Ligne;Courses;Réussies;Réussite;Avec horaire;À l'heure;Ponctualité;En retard;Livraisons;Livraisons avec réclamation;Notes;Note moyenne",
    );
    expect(lines[2]).toMatch(
      /^2026-12-01;2026-12-22;livreur;'=1\+1;250;249;[^;]+;100;97;[^;]+;3;130;3;21;4,8$/,
    );
    expect(lines[3]).toMatch(/;Nom non renseigné;1;0;[^;]+;0;0;;0;0;0;0;$/);
  });
  it("T31 the file is named after the report and its period", () => {
    expect(driversReportFileName(REPORT)).toBe(
      "apex-delivery-rapport-livreurs-2026-12-01-2026-12-22.csv",
    );
  });
  it("BO-17 reads GET /v1/reports/drivers", async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname + new URL(request.url).search).toBe(
        "/v1/reports/drivers?from=2026-12-01&to=2026-12-22",
      );
      return new Response(JSON.stringify(REPORT), {
        headers: { "content-type": "application/json" },
      });
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetch });
    await expect(fetchDriversReport(client, "2026-12-01", "2026-12-22")).resolves.toEqual({
      status: "ok",
      report: REPORT,
    });
  });
});
