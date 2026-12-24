import { describe, expect, it } from "vitest";
import { parseCsv } from "../../e2e/csv";
import { customersReportCsv, customersRows, customersTables } from "./customers-report";
import { delaysReportCsv, delaysRows, delaysTables, type DelaysReport } from "./delays-report";
import { driversReportCsv, driversRows, driversTables, type DriversReport } from "./drivers-report";
import { reportRows } from "./orders-report";
import { ordersReportCsv, ordersTables } from "./orders-report-csv";
import { REPORT as ORDERS } from "./orders-report-fixture";
import { reportPdfRequest } from "./report-pdf";
import { CUSTOMERS, SATISFACTION, customersLabels, satisfactionLabels } from "./report-samples";
import { withoutMarks, type ReportTables } from "./report-tables";
import { resultsReportCsv, resultsRows, resultsTables, type ResultsReport } from "./results-report";
import { satisfactionReportCsv, satisfactionRows, satisfactionTables } from "./satisfaction-report";

// T31: « Le fichier reprend les chiffres de l'écran ». For each of the six reports, the CSV, the Excel tables and the PDF request hold the
// figures of the rows function, which is what the screen shows.

/** Every label asked for is its own key. */
const names = <T>(): T => new Proxy({}, { get: (_, key) => String(key) }) as unknown as T;

const FIGURES = ["count", "rate", "money", "average"];

/** A written figure as a number: "45,3 %" is 45.3. */
const read = (text: string) =>
  Number(
    withoutMarks(text)
      .replace(/[^0-9,.]/g, "")
      .replace(",", "."),
  );
const millimes = (text: string) => Number(text.replace(/\D/g, ""));
const sorted = (values: number[]) => [...values].sort((a, b) => a - b);

const fromTables = (tables: ReportTables) =>
  tables.flatMap((t) =>
    t.rows.flatMap((row) =>
      row.flatMap((cell, i) =>
        FIGURES.includes(t.columns[i]!.kind) && cell.value !== null ? [Number(cell.value)] : [],
      ),
    ),
  );
const fromPdf = (tables: ReportTables) =>
  reportPdfRequest("orders", "fr", ORDERS, tables, "").tables.flatMap((t, n) =>
    t.rows.flatMap((row) =>
      row.flatMap((text, i) => {
        if (!t.columns[i]!.numeric || !/\d/.test(text)) return [];
        return [tables[n]!.columns[i]!.kind === "money" ? millimes(text) : read(text)];
      }),
    ),
  );
/** The CSV without its period, group, line, and the columns that are texts or the amount said twice. */
function fromCsv(text: string, skipped: string[] = []) {
  const [header, ...lines] = parseCsv(text);
  return lines.flatMap((line) =>
    line.flatMap((value, i) =>
      i < 4 || value === "" || skipped.includes(header![i]!) ? [] : [read(value)],
    ),
  );
}
/** The figures of the lines of a rows function: every number and written figure they carry. */
function fromRows(lines: object[]) {
  return lines.flatMap((line) =>
    Object.entries(line).flatMap(([key, value]) => {
      if (["key", "label", "from", "to", "kind", "hasPage", "named"].includes(key)) return [];
      if (Array.isArray(value)) return value as number[];
      return value === null ? [] : [typeof value === "number" ? value : read(value as string)];
    }),
  );
}

const counts = { orders: 8, on_time: 5, late: 2, awaited: 1 };
const DELAYS: DelaysReport = {
  from: "2026-12-01",
  to: "2026-12-22",
  generated_at: "2026-12-22T09:30:00Z",
  total: counts,
  by_service: [{ service: "standard", ...counts }],
  by_zone: [{ zone_id: null, name: null, name_ar: null, name_en: null, ...counts }],
};
const driver = {
  missions: 251,
  succeeded: 249,
  deliveries: 130,
  deliveries_timed: 100,
  deliveries_on_time: 97,
  deliveries_claimed: 3,
  ratings: 24,
  stars_total: 115,
};
const DRIVERS: DriversReport = {
  from: "2026-12-01",
  to: "2026-12-22",
  generated_at: "2026-12-22T09:30:00Z",
  total: driver,
  by_driver: [{ driver_id: "a", name: "Ben Salah, Amira", has_page: true, ...driver }],
};
const missions = {
  missions: 8,
  succeeded: 5,
  failed: 3,
  recipient_absent: 2,
  phone_unreachable: 1,
  recipient_refused: 0,
  address_incorrect: 0,
  other: 0,
  lost: 0,
};
const orders = { orders: 7, delivered: 2, failed: 1, awaited: 4 };
const noZone = { zone_id: null, name: null, name_ar: null, name_en: null };
const RESULTS: ResultsReport = {
  from: "2026-12-01",
  to: "2026-12-22",
  generated_at: "2026-12-22T09:30:00Z",
  missions: {
    total: missions,
    by_zone: [{ ...noZone, ...missions }],
    by_driver: [{ driver_id: "d", name: "Sami Test", has_page: true, ...missions }],
  },
  orders: { total: orders, by_zone: [{ ...noZone, ...orders }] },
};

/** `twice`: figures the CSV says on the total line and again in their own table. */
const same = (expected: number[], csv: number[], tables: ReportTables, twice: number[] = []) => {
  expect(expected.length).toBeGreaterThan(0);
  expect(sorted(csv), "csv").toEqual(sorted([...expected, ...twice]));
  expect(sorted(fromTables(tables)), "tables").toEqual(sorted(expected));
  expect(sorted(fromPdf(tables)), "pdf").toEqual(sorted(expected));
};

describe("T31 the CSV, the Excel tables and the PDF hold the figures of the screen", () => {
  it("orders", () => {
    const labels = { total: "Total", noZone: "-", noName: "-", others: () => "autres" };
    const rowLabels = { ...labels, status: String, service: String };
    const rows = reportRows(ORDERS, "fr", rowLabels);
    same(
      fromRows([
        rows.total,
        ...rows.status,
        ...rows.service,
        ...rows.pickup,
        ...rows.delivery,
        ...rows.customer,
      ]),
      fromCsv(ordersReportCsv(ORDERS, "fr", rowLabels, { headers: names(), groups: names() })),
      ordersTables(ORDERS, "fr", rowLabels, {
        cards: names(),
        columns: names(),
        kindColumn: "type",
        kind: String,
      }),
    );
  });
  it("results", () => {
    const rowLabels = { total: "Total", noZone: "-", noName: "-", reason: String };
    const rows = resultsRows(RESULTS, "fr", rowLabels);
    same(
      fromRows([
        { ...rows.total.missions, reasons: [] },
        rows.total.orders,
        ...rows.reasons,
        ...rows.zone,
        ...rows.driver,
        ...rows.delivery,
      ]),
      fromCsv(resultsReportCsv(RESULTS, "fr", rowLabels, { headers: names(), groups: names() })),
      resultsTables(RESULTS, "fr", rowLabels, { total: "Total", cards: names(), columns: names() }),
      rows.total.missions.reasons,
    );
  });
  it("drivers", () => {
    const rowLabels = { total: "Total", noName: "-" };
    const rows = driversRows(DRIVERS, "fr", rowLabels);
    same(
      fromRows([rows.total, ...rows.drivers]),
      fromCsv(driversReportCsv(DRIVERS, "fr", rowLabels, { headers: names(), groups: names() })),
      driversTables(DRIVERS, "fr", rowLabels, { title: "t", headers: names() }),
    );
  });
  it("delays", () => {
    const rowLabels = { total: "Total", noZone: "-", service: String };
    const rows = delaysRows(DELAYS, "fr", rowLabels);
    same(
      fromRows([rows.total, ...rows.service, ...rows.zone]),
      fromCsv(delaysReportCsv(DELAYS, "fr", rowLabels, { headers: names(), groups: names() })),
      delaysTables(DELAYS, "fr", rowLabels, { cards: names(), columns: names() }),
    );
  });
  it("customers", () => {
    const { rows: rowLabels, csv, tables } = customersLabels;
    const rows = customersRows(CUSTOMERS, "fr", rowLabels);
    same(
      fromRows([rows.total, ...rows.customers]),
      // The amount is written twice: in millimes, then as the screen writes it.
      fromCsv(customersReportCsv(CUSTOMERS, "fr", rowLabels, csv), [
        csv.headers.kind,
        csv.headers.revenue,
      ]),
      customersTables(CUSTOMERS, "fr", rowLabels, tables),
    );
  });
  it("satisfaction", () => {
    const { rows: rowLabels, csv, tables } = satisfactionLabels;
    const rows = satisfactionRows(SATISFACTION, "fr", rowLabels);
    same(
      fromRows([
        rows.total,
        ...rows.period,
        ...rows.stars,
        ...rows.tag,
        ...rows.category,
        ...rows.driver,
      ]),
      fromCsv(satisfactionReportCsv(SATISFACTION, "fr", rowLabels, csv)),
      satisfactionTables(SATISFACTION, "fr", rowLabels, tables),
    );
  });
});

describe("T31 the PDF request", () => {
  it("sends the texts of the screen, without direction marks, figures marked as such", () => {
    const { rows: rowLabels, tables } = satisfactionLabels;
    const made = satisfactionTables(SATISFACTION, "ar", rowLabels, tables);
    const body = reportPdfRequest("satisfaction", "ar", SATISFACTION, made, "note");
    expect(JSON.stringify(body)).not.toMatch(/[\u061C\u200E\u200F]/);
    expect(body.tables.length).toBeLessThanOrEqual(8);
    expect(body.tables[1]!.columns.map((c) => c.numeric)).toEqual([false, false, true, true, true]);
    for (const table of body.tables)
      for (const row of table.rows) expect(row).toHaveLength(table.columns.length);
  });
});
