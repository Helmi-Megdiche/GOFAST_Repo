import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import { failureOf, type Failure } from "./answers";
import type { ApiClient } from "./api";
import { todayTunis } from "./dates";
import { NUMBER_LOCALE, formatCount } from "./orders-report";

// GES-04, DR02 (A30): the indicators of a month. The API works out every amount; only the months and the change are worked out here.

export type Indicators = components["schemas"]["Indicators"];
export type MonthFault = "invalid" | "future";
export type IndicatorsAnswer =
  { status: "ok"; indicators: Indicators } | { status: "badMonth"; fault: MonthFault } | Failure;

type ErrorBody = { error?: { fields?: { name?: string; reason?: string }[] } };

/** GET /v1/indicators. */
export async function fetchIndicators(client: ApiClient, month: string): Promise<IndicatorsAnswer> {
  try {
    const { data, error, response } = await client.GET("/v1/indicators", {
      params: { query: { month } },
    });
    if (response.ok && data) return { status: "ok", indicators: data };
    if (response.status === 400) {
      const refused = (error as ErrorBody | undefined)?.error?.fields?.[0];
      if (refused?.name === "month")
        return { status: "badMonth", fault: refused.reason === "future" ? "future" : "invalid" };
    }
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** The month (YYYY-MM) of an instant in Africa/Tunis. */
export const currentMonth = (now: Date = new Date()): string => todayTunis(now).slice(0, 7);

const MONTH = /^20\d{2}-(0[1-9]|1[0-2])$/;

/** What is wrong with the month of an address, checked before any call. */
export function monthFault(month: string, current: string): MonthFault | null {
  if (!MONTH.test(month)) return "invalid";
  return month > current ? "future" : null;
}

/** Months offered besides the current one. */
const MONTHS_BACK = 23;

/** The months of the list, newest first; the month of the address is added when it is older. */
export function monthChoices(current: string, address: string | null): string[] {
  const [year, month] = current.split("-").map(Number) as [number, number];
  const months = Array.from({ length: MONTHS_BACK + 1 }, (_, back) =>
    new Date(Date.UTC(year, month - 1 - back, 1)).toISOString().slice(0, 7),
  );
  if (address && !monthFault(address, current) && address < months.at(-1)!) months.push(address);
  return months;
}

/** The month is still running at the time of the answer: its figures are those so far. */
export const isRunning = (month: string, generatedAt: string): boolean =>
  month === currentMonth(new Date(generatedAt));

/** The period of the orders report of a month: up to its last day, or up to `today` while it runs. */
export function reportPeriodOf(month: string, today: string): { from: string; to: string } {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
  return { from: `${month}-01`, to: last > today ? today : last };
}

/** The change since the month before, in whole percent. Null when there is nothing to compare with (0 or below). */
export function change(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  // `|| 0` turns a -0 into 0.
  return Math.round(((current - previous) * 100) / previous) || 0;
}

/** A change as the screen writes it: "+14 %", "-3 %", "0 %". */
export const formatChange = (percent: number, locale: Locale): string =>
  new Intl.NumberFormat(NUMBER_LOCALE[locale], {
    style: "percent",
    maximumFractionDigits: 0,
    signDisplay: "exceptZero",
  }).format(percent / 100);

/** A count. In Arabic it is grouped as the amounts are ("1,284"): "1.284" beside them would read as a decimal. */
export const formatNumber = (count: number, locale: Locale): string =>
  formatCount(count, locale === "ar" ? "en" : locale);
