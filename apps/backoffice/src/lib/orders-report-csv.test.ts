import { describe, expect, it } from "vitest";
import { CSV_BOM as BOM } from "@fastgo/domain";
import type { ReportLabels } from "./orders-report";
import { ordersReportCsv, reportFileName, type ReportCsvLabels } from "./orders-report-csv";
import { REPORT } from "./orders-report-fixture";

const rowLabels: ReportLabels = {
  total: "Total",
  status: (s) => s,
  service: (s) => s,
  noZone: "Zone non renseignée",
  noName: "Nom non renseigné",
  others: (n) => `Autres clients (${n})`,
};
const csvLabels: ReportCsvLabels = {
  headers: {
    from: "Du",
    to: "Au",
    group: "Regroupement",
    line: "Ligne",
    orders: "Commandes",
    share: "Part",
  },
  groups: {
    total: "Total",
    status: "statut",
    service: "offre",
    pickup: "zone de collecte",
    delivery: "zone de livraison",
    customer: "client",
  },
};
const lines = (report = REPORT) =>
  ordersReportCsv(report, "en", rowLabels, csvLabels).slice(1, -2).split("\r\n");

describe("BO-17 T31 the CSV of the orders report", () => {
  it("BO-17 has a BOM, CRLF and one tidy row per line of the screen", () => {
    const text = ordersReportCsv(REPORT, "en", rowLabels, csvLabels);
    expect(text.startsWith(BOM)).toBe(true);
    const all = lines();
    expect(all[0]).toBe("Du;Au;Regroupement;Ligne;Commandes;Part");
    expect(all[1]).toBe("2026-12-01;2026-12-22;Total;Total;8;100.0%");
    // header, total, 11 states, 3 offers, 2 + 2 zones, 4 customers
    expect(all).toHaveLength(1 + 1 + 11 + 3 + 2 + 2 + 4);
    expect(all).toContain("2026-12-01;2026-12-22;offre;standard;7;87.5%");
    expect(all).toContain("2026-12-01;2026-12-22;zone de collecte;Zone non renseignée;0;0.0%");
  });
  it("BO-17 guards a formula, keeps a comma and names a null customer", () => {
    const all = lines();
    expect(all).toContain("2026-12-01;2026-12-22;client;'=1+1;4;50.0%");
    expect(all).toContain("2026-12-01;2026-12-22;client;Ben Ali, Sami;2;25.0%");
    expect(all).toContain("2026-12-01;2026-12-22;client;Nom non renseigné;1;12.5%");
    expect(all).toContain("2026-12-01;2026-12-22;client;Autres clients (2);1;12.5%");
  });
  it("BO-17 a zero total leaves the share empty and keeps plain digits", () => {
    const all = lines({ ...REPORT, total: 0 });
    expect(all[1]).toBe("2026-12-01;2026-12-22;Total;Total;0;");
    expect(lines({ ...REPORT, total: 12345 })[1]).toContain(";12345;");
  });
  it("BO-17 an Arabic share has no invisible direction mark, so a spreadsheet reads it", () => {
    const text = ordersReportCsv(REPORT, "ar", rowLabels, csvLabels);
    expect(text).toContain(";100,0%\r\n");
    expect(text).not.toMatch(/[\u061C\u200E\u200F]/);
  });
  it("BO-17 the file is named after the period of the report", () => {
    expect(reportFileName(REPORT)).toBe(
      "apex-delivery-rapport-commandes-2026-12-01-2026-12-22.csv",
    );
  });
});
