import { FAILURE_REASONS } from "@fastgo/domain";
import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import { CSV_BOM as BOM } from "@fastgo/domain";
import {
  RESULT_REASONS,
  fetchResultsReport,
  resultsReportCsv,
  resultsReportFileName,
  resultsRows,
  type ResultsCsvLabels,
  type ResultsLabels,
  type ResultsReport,
} from "./results-report";

/** `failures` in the contract's order: absent, unreachable, refused, address, other, lost. */
const missions = (succeeded: number, ...failures: number[]) => {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = failures;
  const failed = a + b + c + d + e + f;
  return {
    missions: succeeded + failed,
    succeeded,
    failed,
    recipient_absent: a,
    phone_unreachable: b,
    recipient_refused: c,
    address_incorrect: d,
    other: e,
    lost: f,
  };
};
const orders = (delivered: number, failed: number, awaited: number) => ({
  orders: delivered + failed + awaited,
  delivered,
  failed,
  awaited,
});
const noName = { name: null, name_ar: null, name_en: null };

const REPORT: ResultsReport = {
  from: "2026-12-01",
  to: "2026-12-22",
  generated_at: "2026-12-22T09:30:00Z",
  missions: {
    total: missions(5, 2, 1),
    by_zone: [
      { zone_id: "z1", name: "La Marsa", name_ar: "المرسى", name_en: null, ...missions(5, 1, 1) },
      { zone_id: null, ...noName, ...missions(0, 1) },
    ],
    by_driver: [
      { driver_id: "d1", name: "Sami Test", has_page: true, ...missions(5, 2) },
      { driver_id: "d2", name: null, has_page: false, ...missions(0, 0, 1) },
    ],
  },
  orders: {
    total: orders(2, 1, 4),
    by_zone: [{ zone_id: null, ...noName, ...orders(2, 1, 4) }],
  },
};
const NONE: ResultsReport = {
  ...REPORT,
  missions: { total: missions(0), by_zone: [], by_driver: [] },
  orders: { total: orders(0, 0, 0), by_zone: [] },
};

const labels: ResultsLabels = {
  total: "Total",
  noZone: "Zone non renseignée",
  noName: "Nom non renseigné",
  reason: (key) => `M:${key}`,
};
const csvLabels: ResultsCsvLabels = {
  headers: {
    from: "Du",
    to: "Au",
    group: "Regroupement",
    line: "Ligne",
    missions: "Courses",
    succeeded: "Réussies",
    successRate: "Réussite",
    failed: "Échouées",
    share: "Part des échecs",
    orders: "Commandes",
    delivered: "Livrées",
    deliveredRate: "Taux de commandes livrées",
    orderFailed: "Non livrées",
    awaited: "En cours",
  },
  groups: {
    total: "Total",
    reason: "motif",
    zone: "zone",
    driver: "livreur",
    delivery: "zone de livraison",
  },
};

describe("BO-17 T31 the lines of the results report, shared by the screen and the file", () => {
  it("R502 the reasons are those of the domain, plus the lost parcel", () => {
    expect(RESULT_REASONS.map((r) => r.key)).toEqual([...FAILURE_REASONS, "lost"]);
  });
  it("BO-17 rates are rounded down; awaited orders are not decided, so not in the delivered rate", () => {
    const rows = resultsRows(REPORT, "en", labels);
    expect(rows.total.missions).toMatchObject({ missions: 8, succeeded: 5, failed: 3 });
    expect(rows.total.missions.successRate).toBe("62%");
    expect(rows.total.orders).toMatchObject({ orders: 7, delivered: 2, failed: 1, awaited: 4 });
    expect(rows.total.orders.deliveredRate).toBe("66%");
    expect(rows.reasons.map((r) => [r.failed, r.share])).toEqual([
      [2, "66%"],
      [1, "33%"],
      [0, "0%"],
      [0, "0%"],
      [0, "0%"],
      [0, "0%"],
    ]);
    expect(rows.zone[0]!.reasons).toEqual([1, 1, 0, 0, 0, 0]);
  });
  it("BO-17 no rate and no share where there is nothing to divide by", () => {
    const rows = resultsRows(NONE, "fr", labels);
    expect(rows.total.missions.successRate).toBeNull();
    expect(rows.total.orders.deliveredRate).toBeNull();
    expect(rows.reasons).toEqual([]);
    const noFailure = resultsRows(
      { ...REPORT, missions: { ...REPORT.missions, total: missions(4) } },
      "fr",
      labels,
    );
    expect(noFailure.reasons.map((r) => r.share)).toEqual([null, null, null, null, null, null]);
  });
  it("BO-17 missing zone names and driver names are said so", () => {
    const rows = resultsRows(REPORT, "ar", labels);
    expect(rows.zone.map((r) => r.label)).toEqual(["المرسى", "Zone non renseignée"]);
    expect(rows.driver.map((r) => [r.label, r.hasPage])).toEqual([
      ["Sami Test", true],
      ["Nom non renseigné", false],
    ]);
    expect(rows.delivery[0]!.label).toBe("Zone non renseignée");
  });
  it("T31 DR32 the file has one header and the lines of every table, in their order", () => {
    const text = resultsReportCsv(REPORT, "ar", labels, csvLabels);
    expect(text.startsWith(BOM)).toBe(true);
    expect(text).not.toMatch(/[\u061C\u200E\u200F]/);
    const [header, ...lines] = text
      .slice(BOM.length, -2)
      .split("\r\n")
      .map((l) => l.split(";"));
    expect(header).toEqual([
      "Du",
      "Au",
      "Regroupement",
      "Ligne",
      "Courses",
      "Réussies",
      "Réussite",
      "Échouées",
      ...RESULT_REASONS.map((r) => `M:${r.key}`),
      "Part des échecs",
      "Commandes",
      "Livrées",
      "Taux de commandes livrées",
      "Non livrées",
      "En cours",
    ]);
    expect(lines.map((l) => l[2])).toEqual([
      "Total",
      ...Array(6).fill("motif"),
      "zone",
      "zone",
      "livreur",
      "livreur",
      "zone de livraison",
    ]);
    for (const l of lines) expect(l).toHaveLength(header!.length);
    const cells = (i: number) => lines[i]!.slice(4);
    const rows = resultsRows(REPORT, "ar", labels);
    const digits = (rate: string | null) => rate!.replace(/[\u061C\u200E\u200F]/g, "");
    const t = rows.total;
    expect(cells(0)).toEqual(
      ["8", "5", digits(t.missions.successRate), "3", "2", "1", "0", "0", "0", "0", ""].concat([
        "7",
        "2",
        digits(t.orders.deliveredRate),
        "1",
        "4",
      ]),
    );
    expect(cells(1)).toEqual(
      ["", "", "", "2", "", "", "", "", "", "", digits(rows.reasons[0]!.share), "", "", ""].concat([
        "",
        "",
      ]),
    );
    expect(cells(7).slice(0, 4)).toEqual(["7", "5", digits(rows.zone[0]!.successRate), "2"]);
    expect(cells(7).slice(10)).toEqual(Array(6).fill(""));
    expect(cells(11).slice(0, 11)).toEqual(Array(11).fill(""));
    expect(cells(11).slice(11)).toEqual(["7", "2", digits(t.orders.deliveredRate), "1", "4"]);
  });
  it("T31 the file is named after the report and its period", () => {
    expect(resultsReportFileName(REPORT)).toBe(
      "apex-delivery-rapport-reussite-2026-12-01-2026-12-22.csv",
    );
  });
  it("BO-17 reads GET /v1/reports/results, and a refused period names its field", async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe("/v1/reports/results");
      return new Response(
        JSON.stringify({ error: { fields: [{ name: "to", reason: "tooLong" }] } }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetch });
    await expect(fetchResultsReport(client, "2025-01-01", "2026-12-22")).resolves.toEqual({
      status: "period",
      fault: { field: "to", problem: "tooLong" },
    });
  });
});
