import type { CustomersReport } from "./customers-report";
import type { CustomersCsvLabels, CustomersLabels, CustomersTableLabels } from "./customers-report";
import type {
  SatisfactionCsvLabels,
  SatisfactionLabels,
  SatisfactionReport,
  SatisfactionTableLabels,
} from "./satisfaction-report";

// Small reports with fake names and their labels. Used by the unit tests only.

const counts = (
  orders: number,
  canceled: number,
  returned: number,
  revenue_millimes: number | null,
) => ({ orders, canceled, returned, revenue_millimes });

export const CUSTOMERS: CustomersReport = {
  from: "2026-12-01",
  to: "2026-12-22",
  generated_at: "2026-12-22T09:30:00Z",
  total: { customers: 4, ...counts(9, 1, 2, 61_999) },
  by_customer: [
    { customer_id: "c1", kind: "company", name: "=1+1", ...counts(5, 1, 2, 48_500) },
    { customer_id: "c2", kind: "person", name: null, ...counts(2, 0, 0, 999) },
  ],
  other_customers: { customers: 2, ...counts(2, 0, 0, 12_500) },
};

export const withoutRevenue = (report: CustomersReport): CustomersReport => ({
  ...report,
  total: { ...report.total, revenue_millimes: null },
  by_customer: report.by_customer.map((c) => ({ ...c, revenue_millimes: null })),
  other_customers: { ...report.other_customers, revenue_millimes: null },
});

const headers = <K extends string>(...keys: K[]) =>
  Object.fromEntries(keys.map((k) => [k, k])) as unknown as Record<K, string>;

const customerColumns = {
  ...headers("line", "customer", "kind", "customers", "orders", "canceled", "returned"),
  ...headers("returnRate"),
  revenue: "CA",
};

export const customersLabels: {
  rows: CustomersLabels;
  csv: CustomersCsvLabels;
  tables: CustomersTableLabels;
} = {
  rows: {
    total: "Total",
    noName: "Nom non renseigné",
    others: (n) => `Autres (${n})`,
    kind: (k) => k,
  },
  csv: {
    headers: {
      ...customerColumns,
      ...headers("from", "to", "group"),
      revenueMillimes: "CA (millimes)",
    },
    groups: { total: "Total", customer: "client" },
  },
  tables: { total: "Total", byCustomer: "Par client", columns: customerColumns },
};

const slice = (from: string, to: string, ratings: number, stars_total: number, claims: number) => ({
  from,
  to,
  ratings,
  stars_total,
  claims,
});

export const SATISFACTION: SatisfactionReport = {
  from: "2026-12-01",
  to: "2026-12-13",
  generated_at: "2026-12-13T09:30:00Z",
  total: { ratings: 3, stars_total: 14, by_customers: 2, by_recipients: 1, claims: 4 },
  by_stars: [5, 4, 3, 2, 1].map((stars) => ({
    stars,
    ratings: stars === 5 ? 2 : stars === 4 ? 1 : 0,
  })),
  by_tag: (["fast", "courteous", "careful", "late"] as const).map((tag, i) => ({
    tag,
    ratings: i,
  })),
  by_category: (["damage", "loss", "delay", "billing", "other"] as const).map((category, i) => ({
    category,
    claims: i < 4 ? 1 : 0,
  })),
  period_unit: "week",
  by_period: [
    slice("2026-12-01", "2026-12-06", 3, 14, 3),
    slice("2026-12-07", "2026-12-13", 0, 0, 1),
  ],
  by_driver: [
    { driver_id: "d1", name: "Sami Test", has_page: true, ratings: 2, stars_total: 9 },
    { driver_id: "d2", name: null, has_page: false, ratings: 1, stars_total: 5 },
  ],
};

export const satisfactionLabels: {
  rows: SatisfactionLabels;
  csv: SatisfactionCsvLabels;
  tables: SatisfactionTableLabels;
} = {
  rows: {
    total: "Total",
    noName: "Nom non renseigné",
    stars: (n) => `E${"*".repeat(n)}`,
    tag: (t) => t,
    category: (c) => c,
  },
  csv: {
    headers: headers(
      "from",
      "to",
      "group",
      "line",
      "ratings",
      "byCustomers",
      "byRecipients",
      "average",
      "claims",
      "share",
    ),
    groups: headers("total", "week", "month", "stars", "tag", "category", "driver"),
  },
  tables: {
    total: "Total",
    cards: headers("period", "stars", "tag", "category", "driver"),
    columns: headers(
      "line",
      "from",
      "to",
      "stars",
      "tag",
      "category",
      "driver",
      "ratings",
      "byCustomers",
      "byRecipients",
      "average",
      "claims",
      "share",
    ),
  },
};
