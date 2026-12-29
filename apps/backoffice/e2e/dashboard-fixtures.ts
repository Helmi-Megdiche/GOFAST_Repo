import type { components } from "@fastgo/contract";

// Fake dashboards for the back-office e2e. Typed on the contract. Fake tracking numbers and names only.

export type Dashboard = components["schemas"]["Dashboard"];
export type DashboardMoney = components["schemas"]["DashboardMoney"];

export const RISK_ID_A = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";
export const RISK_ID_B = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d02";
export const RISK_ID_C = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d03";

const hours = (): NonNullable<Dashboard["by_hour"]> =>
  Array.from({ length: 24 }, (_, hour) => ({
    hour,
    current: hour < 10 ? (hour * 3) % 7 : null,
    last_week: hour < 22 ? (hour * 5) % 9 : 3,
  }));

/** Today, every value present. */
export const FULL: Dashboard = {
  period: "today",
  period_start: "2026-12-14T23:00:00Z",
  period_end: "2026-12-15T09:20:00Z",
  generated_at: "2026-12-15T09:20:00Z",
  counts: {
    orders_created: { current: 56, previous: 50 },
    late: 4,
    in_progress: 31,
    failed_pickups: 2,
    failed_deliveries: 3,
    on_time_delivery: { part: 18, whole: 24 },
    delivery_success: { part: 22, whole: 25 },
  },
  by_hour: hours(),
  drivers: { available: 5, on_run: 9, offline: 3 },
  to_handle: {
    unconfirmed_too_long: 6,
    unassigned: { count: 7, oldest_waiting_since: "2026-12-15T07:05:00Z" },
    open_incidents: 5,
    critical_claims: 1,
  },
  at_risk: [
    {
      order_id: RISK_ID_A,
      tracking_number: "FG-R9XT-4MLA",
      service: "express",
      status: "in_transit",
      eta_at: "2026-12-15T08:00:00Z",
      minutes_left: -80,
      driver_name: "Sami K.",
    },
    {
      order_id: RISK_ID_B,
      tracking_number: "FG-7K4M-2QXP",
      service: "standard",
      status: "confirmed",
      eta_at: "2026-12-15T12:00:00Z",
      minutes_left: 160,
      driver_name: null,
    },
    {
      order_id: RISK_ID_C,
      tracking_number: "FG-2B8D-9WZQ",
      service: "express",
      status: "confirmed",
      eta_at: null,
      minutes_left: null,
      driver_name: null,
    },
  ],
};

/** Every value the API cannot compute yet is null. */
export const SPARSE: Dashboard = {
  ...FULL,
  counts: { ...FULL.counts, on_time_delivery: null, delivery_success: null },
  drivers: { available: null, on_run: 2, offline: null },
  to_handle: {
    unconfirmed_too_long: null,
    unassigned: { count: 0, oldest_waiting_since: null },
    open_incidents: 0,
    critical_claims: null,
  },
  at_risk: [],
};

/** Nothing waits for anyone. */
export const QUIET: Dashboard = {
  ...FULL,
  counts: { ...FULL.counts, late: 0 },
  to_handle: {
    unconfirmed_too_long: 0,
    unassigned: { count: 0, oldest_waiting_since: null },
    open_incidents: 0,
    critical_claims: 0,
  },
};

/** One thing waits. */
export const ONE: Dashboard = {
  ...QUIET,
  to_handle: { ...QUIET.to_handle, open_incidents: 1 },
};

/** Three orders with no driver, the two that cannot be assigned first: only the confirmed one can. */
export const MIXED: Dashboard = {
  ...FULL,
  at_risk: [
    { ...FULL.at_risk[0]!, status: "received", driver_name: null },
    { ...FULL.at_risk[2]!, status: "pickup_failed", minutes_left: -10 },
    { ...FULL.at_risk[1]!, status: "confirmed" },
  ],
};

/** GET /v1/dashboard/money, read at 10:19 in Tunis. */
export const MONEY: DashboardMoney = {
  month: "2026-12",
  revenue_millimes: 1250500,
  cod_with_drivers_millimes: 480000,
  cod_to_pay_out_millimes: 912500,
  read_at: "2026-12-15T09:19:00Z",
};

/** A month and a state with no amount at all: zeros, not nulls. */
export const MONEY_ZERO: DashboardMoney = {
  ...MONEY,
  revenue_millimes: 0,
  cod_with_drivers_millimes: 0,
  cod_to_pay_out_millimes: 0,
};

/** The credit notes of the month pass what it billed. */
export const REVENUE_NEGATIVE: DashboardMoney = { ...MONEY, revenue_millimes: -45500 };

/** A 7 day answer: no hours, and nothing to compare with. */
export const WEEK: Dashboard = {
  ...FULL,
  period: "7d",
  by_hour: null,
  counts: { ...FULL.counts, orders_created: { current: 120, previous: 0 } },
};

/** A 7 day answer with something to compare with, a big count and the three delay shapes (2 h 00, 1 h 05, 8 min). */
export const BIG: Dashboard = {
  ...FULL,
  period: "7d",
  by_hour: null,
  counts: { ...FULL.counts, orders_created: { current: 1234, previous: 1000 }, late: 1234 },
  at_risk: [
    { ...FULL.at_risk[0]!, minutes_left: -120 },
    { ...FULL.at_risk[1]!, order_id: RISK_ID_B, minutes_left: 65 },
    { ...FULL.at_risk[0]!, order_id: RISK_ID_C, tracking_number: "FG-8H3N-5TVC", minutes_left: -8 },
  ],
};
