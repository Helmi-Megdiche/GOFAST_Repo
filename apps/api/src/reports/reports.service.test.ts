import { CLAIM_CATEGORIES } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { ReportsService, type ReportsPort } from "./reports.service.ts";

const actor = { id: "a", role: "management" } as unknown as Actor;
const NOW = new Date("2026-12-15T11:00:00.000Z");
const counts = {
  total: 3,
  by_status: [
    { status: "delivered" as const, orders: 2 },
    { status: "received" as const, orders: 1 },
  ],
  by_service: [{ service: "standard" as const, orders: 3 }],
  by_zone: [],
  by_customer: [],
  other_customers: { customers: 0, orders: 0 },
};

const none = { orders: 0, on_time: 0, late: 0, awaited: 0 };
const some = { orders: 2, on_time: 1, late: 1, awaited: 0 };
const driverCounts = {
  total: {
    missions: 0,
    succeeded: 0,
    deliveries: 0,
    deliveries_timed: 0,
    deliveries_on_time: 0,
    deliveries_claimed: 0,
    ratings: 3,
    stars_total: 13,
  },
  by_driver: [],
};
const delayCounts = {
  total: some,
  by_service: [{ service: "standard" as const, ...some }],
  by_zone: [],
};

const missions = {
  missions: 1,
  succeeded: 0,
  failed: 1,
  recipient_absent: 1,
  phone_unreachable: 0,
  recipient_refused: 0,
  address_incorrect: 0,
  other: 0,
  lost: 0,
};
const resultCounts = {
  missions: { total: missions, by_zone: [], by_driver: [] },
  orders: { total: { orders: 1, delivered: 1, failed: 0, awaited: 0 }, by_zone: [] },
};

const customerCounts = {
  customers: 0,
  orders: 0,
  canceled: 0,
  returned: 0,
  revenue_millimes: null,
};
const customersBody = { total: customerCounts, by_customer: [], other_customers: customerCounts };
const satisfactionBody = {
  total: { ratings: 1, stars_total: 4, by_customers: 1, by_recipients: 0, claims: 2 },
  by_stars: [5, 4, 3, 2, 1].map((stars) => ({ stars, ratings: stars === 4 ? 1 : 0 })),
  by_tag: [{ tag: "late" as const, ratings: 1 }],
  by_category: [{ category: "delay" as const, claims: 2 }],
  by_period: [],
  by_driver: [],
};

const make = () => {
  const calls: unknown[] = [];
  const port: ReportsPort = {
    orders: async (_actor, q) => {
      calls.push(q);
      return counts;
    },
    drivers: async (_actor, q) => {
      calls.push(q);
      return driverCounts;
    },
    delays: async (_actor, q) => {
      calls.push(q);
      return delayCounts;
    },
    results: async (_actor, q) => {
      calls.push(q);
      return resultCounts;
    },
    customers: async (_actor, q) => {
      calls.push(q);
      return customersBody;
    },
    satisfaction: async (_actor, q) => {
      calls.push(q);
      return satisfactionBody;
    },
  };
  return { calls, service: new ReportsService({ port, now: () => NOW }) };
};

const refusal = async (
  from: string,
  to: string,
  report:
    | "ordersReport"
    | "driversReport"
    | "delaysReport"
    | "resultsReport"
    | "customersReport"
    | "satisfactionReport" = "ordersReport",
) => {
  const { service, calls } = make();
  const error = await service[report](actor, { from, to }).then(
    () => null,
    (e: { code: string; fields: unknown }) => e,
  );
  expect(calls).toEqual([]);
  return { code: error?.code, fields: error?.fields };
};

describe("BO-17: the orders report service", () => {
  it("BO-17 RV-14: every state and every offer is listed in the contract order, zero included", async () => {
    const { service, calls } = make();
    const out = await service.ordersReport(actor, { from: "2026-12-01", to: "2026-12-15" });
    expect(out.by_status.map((r) => [r.status, r.orders])).toEqual([
      ["received", 1],
      ["confirmed", 0],
      ["assigned", 0],
      ["pickup_failed", 0],
      ["picked_up", 0],
      ["in_transit", 0],
      ["delivered", 2],
      ["partially_delivered", 0],
      ["returned", 0],
      ["lost", 0],
      ["canceled", 0],
    ]);
    expect(out.by_service).toEqual([
      { service: "express", orders: 0 },
      { service: "standard", orders: 3 },
      { service: "scheduled", orders: 0 },
    ]);
    expect(out).toMatchObject({
      from: "2026-12-01",
      to: "2026-12-15",
      generated_at: NOW.toISOString(),
      total: 3,
    });
    expect(calls).toEqual([
      { from: "2026-12-01", to: "2026-12-15", customers: PROVISIONAL.reportCustomers },
    ]);
  });

  it("BO-17: a period of 366 days is read, 367 is tooLong on `to`", async () => {
    const { service } = make();
    await service.ordersReport(actor, { from: "2028-01-01", to: "2028-12-31" });
    expect(await refusal("2026-01-01", "2027-01-02")).toEqual({
      code: "VALIDATION_FAILED",
      fields: [{ name: "to", reason: "tooLong" }],
    });
  });

  it("BO-17: `to` before `from` and a day that does not exist are refused, nothing read", async () => {
    const invalid = (name: string) => ({
      code: "VALIDATION_FAILED",
      fields: [{ name, reason: "invalid" }],
    });
    expect(await refusal("2026-12-02", "2026-12-01")).toEqual(invalid("to"));
    expect(await refusal("2026-02-30", "2026-12-01")).toEqual(invalid("from"));
    expect(await refusal("2026-02-01", "2026-02-30")).toEqual(invalid("to"));
  });

  it("BO-17: every other report refuses the same periods, nothing read", async () => {
    for (const report of [
      "driversReport",
      "delaysReport",
      "resultsReport",
      "customersReport",
      "satisfactionReport",
    ] as const) {
      for (const [from, to, name, reason] of [
        ["2026-02-30", "2026-12-01", "from", "invalid"],
        ["2026-12-02", "2026-12-01", "to", "invalid"],
        ["2026-01-01", "2027-01-02", "to", "tooLong"],
      ] as const)
        expect(await refusal(from, to, report), report).toEqual({
          code: "VALIDATION_FAILED",
          fields: [{ name, reason }],
        });
    }
  });

  it("BO-17 RV-08: the instant given to the database is `generated_at`, the clock read once", async () => {
    let reads = 0;
    const asked: string[] = [];
    const port = {
      drivers: async (_a: Actor, q: { at: string }) => (asked.push(q.at), driverCounts),
      delays: async (_a: Actor, q: { at: string }) => (asked.push(q.at), delayCounts),
      results: async (_a: Actor, q: { at: string }) => (asked.push(q.at), resultCounts),
    } as unknown as ReportsPort;
    const service = new ReportsService({
      port,
      now: () => new Date(NOW.getTime() + 1000 * reads++),
    });
    const period = { from: "2026-12-01", to: "2026-12-15" };
    const drivers = await service.driversReport(actor, period);
    const delays = await service.delaysReport(actor, period);
    const results = await service.resultsReport(actor, period);
    expect(asked).toEqual([drivers.generated_at, delays.generated_at, results.generated_at]);
    expect(reads).toBe(3);
    expect(drivers).toEqual({ ...period, generated_at: NOW.toISOString(), ...driverCounts });
    expect(results).toMatchObject({ ...period, ...resultCounts });
  });

  it("BO-17 T31: every offer is listed in the delays report, zero included", async () => {
    const { service } = make();
    const out = await service.delaysReport(actor, { from: "2026-12-01", to: "2026-12-15" });
    expect(out.by_service).toEqual([
      { service: "express", ...none },
      { service: "standard", ...some },
      { service: "scheduled", ...none },
    ]);
  });
});

describe("XB4 BO-17 T31: the customers and satisfaction reports, and the PDF", () => {
  const period = { from: "2026-12-01", to: "2026-12-15" };

  it("BO-17: the customers report names as many customers as the orders report", async () => {
    const { service, calls } = make();
    const out = await service.customersReport(actor, period);
    expect(calls).toEqual([{ ...period, customers: PROVISIONAL.reportCustomers }]);
    expect(out).toEqual({ ...period, generated_at: NOW.toISOString(), ...customersBody });
  });

  it("BO-17 RV-14: every tag and every claim category is listed in the contract order, zero included", async () => {
    const { service } = make();
    const out = await service.satisfactionReport(actor, period);
    expect(out.by_tag).toEqual([
      { tag: "fast", ratings: 0 },
      { tag: "courteous", ratings: 0 },
      { tag: "careful", ratings: 0 },
      { tag: "late", ratings: 1 },
    ]);
    expect(out.by_category).toEqual(
      CLAIM_CATEGORIES.map((category) => ({ category, claims: category === "delay" ? 2 : 0 })),
    );
    expect(out).toMatchObject({ ...period, generated_at: NOW.toISOString(), period_unit: "week" });
  });

  it("BO-17: weeks up to 92 days, months above", async () => {
    const { service, calls } = make();
    // 1 October to 31 December is 92 days; from 30 September it is 93.
    for (const [from, unit] of [
      ["2026-10-01", "week"],
      ["2026-09-30", "month"],
    ] as const) {
      const out = await service.satisfactionReport(actor, { from, to: "2026-12-31" });
      expect(out.period_unit).toBe(unit);
      expect(calls.at(-1)).toEqual({ from, to: "2026-12-31", at: NOW.toISOString(), unit });
    }
  });

  const request = (rows: string[][], tables = 1) => ({
    report: "results" as const,
    lang: "fr" as const,
    ...period,
    generated_at: NOW.toISOString(),
    tables: Array.from({ length: tables }, () => ({
      title: "Zones",
      columns: [
        { label: "Zone", numeric: false },
        { label: "Missions", numeric: true },
      ],
      rows,
    })),
    note: "",
  });
  const refused = async (body: Parameters<ReportsService["reportPdf"]>[0]) =>
    make()
      .service.reportPdf(body)
      .then(
        () => null,
        (e: { code: string; fields: unknown }) => [e.code, e.fields],
      );

  it("BO-17 T31: a PDF has the file name of the screen's report", async () => {
    const { service } = make();
    for (const [report, slug] of [
      ["orders", "commandes"],
      ["results", "reussite"],
      ["drivers", "livreurs"],
      ["delays", "delais"],
      ["customers", "clients"],
      ["satisfaction", "satisfaction"],
    ] as const) {
      const file = await service.reportPdf({ ...request([["Alpha", "1"]]), report });
      expect(file.fileName).toBe(`gofast-rapport-${slug}-2026-12-01-2026-12-15.pdf`);
      expect(file.pdf.subarray(0, 5).toString()).toBe("%PDF-");
    }
    // Six PDFs: the same allowance as the tests of pdf/render.test.ts, for a busy CI machine.
  }, 30_000);

  it("BO-17: a row with a cell too few or too many is invalid, more than 20 000 cells are tooLong, bad periods as the reports", async () => {
    const tables = (reason: string) => ["VALIDATION_FAILED", [{ name: "tables", reason }]];
    expect(await refused(request([["Alpha"]]))).toEqual(tables("invalid"));
    expect(await refused(request([["Alpha", "1", "2"]]))).toEqual(tables("invalid"));
    const rows = Array.from({ length: 1000 }, () => ["A", "1"]);
    // 10 tables of 2 000 cells are the limit; one row more is over it.
    const over = request(rows, 10);
    over.tables.push({ ...over.tables[0]!, rows: [["A", "1"]] });
    expect(await refused(over)).toEqual(tables("tooLong"));
    // Long labels count once per 25 rows: 2 x 80 x 40 pages in each table.
    const labelled = request(rows, 10);
    for (const table of labelled.tables) for (const c of table.columns) c.label = "L".repeat(80);
    labelled.tables = labelled.tables
      .slice(0, 9)
      .map((t) => ({ ...t, rows: rows.map(() => ["ABCDEF", "1"]) }));
    expect(await refused(labelled)).toEqual(tables("tooLong"));
    // 100,000 characters at most.
    const wide = Array.from({ length: 500 }, () => ["A".repeat(199), "1"]);
    expect(await refused(request([...wide, ["A", ""]]))).toEqual(tables("tooLong"));
    expect(await refused({ ...request([]), generated_at: "2026-12-31T23:59:60Z" })).toEqual([
      "VALIDATION_FAILED",
      [{ name: "generated_at", reason: "invalid" }],
    ]);
    expect(await refused({ ...request([]), from: "2026-12-16" })).toEqual([
      "VALIDATION_FAILED",
      [{ name: "to", reason: "invalid" }],
    ]);
    expect(await refused({ ...request([]), from: "2025-01-01" })).toEqual([
      "VALIDATION_FAILED",
      [{ name: "to", reason: "tooLong" }],
    ]);
  });
});
