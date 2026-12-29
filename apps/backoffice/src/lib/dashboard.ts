import type { components } from "@fastgo/contract";
import type { ApiClient } from "./api";
import type { Failure } from "./orders";

// 26d BO-01 DR01 DR02: the reads of GET /v1/dashboard and of its money, and the arithmetic the screen does on it. The API sends counts, never percentages
// (RV-13): the screen computes them, and whatever the API cannot compute yet is null and is shown as "not available yet", never as 0.

export type Dashboard = components["schemas"]["Dashboard"];
export type DashboardAnswer = { status: "ok"; dashboard: Dashboard } | Failure;
export type DashboardMoney = components["schemas"]["DashboardMoney"];
export type DashboardMoneyAnswer = { status: "ok"; money: DashboardMoney } | Failure;

export const PERIODS = ["today", "7d", "30d"] as const;
export type Period = (typeof PERIODS)[number];

/** The period of the address; anything else is `today`, the API's default. */
export function parsePeriod(value: string | null): Period {
  return PERIODS.find((p) => p === value) ?? "today";
}

const failure = (code: number): Failure["status"] =>
  code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable";

/** GET /v1/dashboard. A cut or a timeout is `unavailable`; a 401 asks the session to read again; a 403 is the no-access page. */
export async function fetchDashboard(client: ApiClient, period: Period): Promise<DashboardAnswer> {
  try {
    const { data, response } = await client.GET("/v1/dashboard", { params: { query: { period } } });
    if (response.ok && data) return { status: "ok", dashboard: data };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/dashboard/money (DR02), apart from the counters; the failures are those of `fetchDashboard`. */
export async function fetchDashboardMoney(client: ApiClient): Promise<DashboardMoneyAnswer> {
  try {
    const { data, response } = await client.GET("/v1/dashboard/money");
    if (response.ok && data) return { status: "ok", money: data };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** A part over a whole as a whole percent. Null when there is no whole (nothing to compare). */
export function percentOf(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part * 100) / whole) : null;
}

/** The change from `previous` to `current` as a whole percent, signed ("+12", "-8", "0"). Null when `previous` is 0: no comparison. */
export function changeOf(current: number, previous: number): string | null {
  if (previous <= 0) return null;
  const value = Math.round(((current - previous) * 100) / previous);
  return value > 0 ? `+${value}` : String(value);
}

/** Minutes left (negative when late) as hours and minutes of the absolute value. */
export function splitMinutes(minutes: number): { hours: number; minutes: number } {
  const abs = Math.abs(minutes);
  return { hours: Math.floor(abs / 60), minutes: abs % 60 };
}

/** The tallest bar of the hours chart, at least 1 so the scale never divides by zero. */
export function chartMax(hours: NonNullable<Dashboard["by_hour"]>): number {
  return Math.max(1, ...hours.flatMap((h) => [h.current ?? 0, h.last_week ?? 0]));
}

/** Whole minutes from `since` to the moment of the read, never below 0. */
export function minutesSince(since: string, at: string): number {
  return Math.max(0, Math.floor((Date.parse(at) - Date.parse(since)) / 60_000));
}

const TUNIS_HOUR = new Intl.DateTimeFormat("en", {
  hour: "numeric",
  hourCycle: "h23",
  timeZone: "Africa/Tunis",
});

/** The hour (0 to 23) in Tunis of an instant: the bar that is not over yet in the chart of today. */
export const tunisHour = (at: string): number => Number(TUNIS_HOUR.format(new Date(at)));

/** Hours and minutes of a delay, for the messages; the minutes are two digits once there are hours ("2 h 05"). */
export function duration(minutes: number) {
  const parts = splitMinutes(minutes);
  return { ...parts, mm: String(parts.minutes).padStart(2, "0") };
}
