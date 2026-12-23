import type { components } from "@fastgo/contract";
import { failureOf, sendStep, type Failure, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import { dayNumber, todayTunis } from "./dates";

// R706, T46: the weekly control of management. The API gives the lists, the mark and the state of the last weeks; only the weeks of the
// address and of the list are worked out here. A week is named by its Monday, in Africa/Tunis.

export type WeeklyControl = components["schemas"]["WeeklyControl"];
export type WeeklyControlCheck = components["schemas"]["WeeklyControlCheck"];
export type WeeklyControlWeek = components["schemas"]["WeeklyControlWeek"];

export type WeekFault = "invalid" | "notMonday" | "future";
export type WeeklyControlAnswer =
  { status: "ok"; control: WeeklyControl } | { status: "badWeek"; fault: WeekFault } | Failure;
/** Why the mark was refused: a key of `backoffice.weeklyControl.refusals`. */
export type CheckRefusal = "running" | "openGaps" | "forbidden" | "invalid";

type ErrorBody = { error?: { fields?: { name?: string; reason?: string }[] } };

/** GET /v1/weekly-controls/{week}. */
export async function fetchWeeklyControl(
  client: ApiClient,
  week: string,
): Promise<WeeklyControlAnswer> {
  try {
    const { data, error, response } = await client.GET("/v1/weekly-controls/{week}", {
      params: { path: { week } },
    });
    if (response.ok && data) return { status: "ok", control: data };
    if (response.status === 400) {
      const refused = (error as ErrorBody | undefined)?.error?.fields?.[0];
      if (refused?.name === "week") {
        const reason = refused.reason;
        return {
          status: "badWeek",
          fault: reason === "future" || reason === "notMonday" ? reason : "invalid",
        };
      }
    }
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export function checkRefusalOf(status: number, body: unknown): CheckRefusal | null {
  const reason = (body as ErrorBody | undefined)?.error?.fields?.[0]?.reason;
  if (status === 403) return "forbidden";
  if (status === 422 && (reason === "running" || reason === "openGaps")) return reason;
  if (status === 400 || status === 422) return "invalid";
  return null;
}

/** POST /v1/weekly-controls/{week}/check. Replayed by state: a week already checked answers its first mark. */
export const checkWeeklyControl = (
  client: ApiClient,
  week: string,
): Promise<StepAnswerOf<WeeklyControlCheck, CheckRefusal>> =>
  sendStep(
    () => client.POST("/v1/weekly-controls/{week}/check", { params: { path: { week } } }),
    checkRefusalOf,
  );

/** A calendar day moved by a number of days. */
export const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The Monday of the week of a calendar day. */
export const mondayOf = (day: string): string =>
  addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));

/** The Monday of the running week in Africa/Tunis. */
export const runningWeek = (now: Date = new Date()): string => mondayOf(todayTunis(now));

/** The Monday of the last week that is over in Africa/Tunis. */
export const lastEndedWeek = (now: Date = new Date()): string => addDays(runningWeek(now), -7);

/** What is wrong with the week of an address, checked before any call. `running` is the Monday of the running week. */
export function weekFault(week: string, running: string): WeekFault | null {
  if (dayNumber(week) === null || !week.startsWith("20")) return "invalid";
  if (mondayOf(week) !== week) return "notMonday";
  return week > running ? "future" : null;
}

/** The ended weeks the API lists (`recent_weeks`). */
const RECENT_WEEKS = 26;

export type WeekState = "running" | "toCheck" | "checked" | "plain";
export type WeekChoice = { week: string; state: WeekState };

/**
 * The weeks of the list, newest first: the running one, the last 26 ended ones with their state once an answer is read, and the week of
 * the address when it is older. No week is "to check" when the control is not required.
 */
export function weekChoices(
  running: string,
  recent: readonly WeeklyControlWeek[],
  address: string | null,
  required: boolean,
): WeekChoice[] {
  const weeks = new Set([running]);
  for (let back = 1; back <= RECENT_WEEKS; back++) weeks.add(addDays(running, -7 * back));
  if (address && !weekFault(address, running)) weeks.add(address);
  return [...weeks]
    .sort((a, b) => (a < b ? 1 : -1))
    .map((week) => {
      if (week === running) return { week, state: "running" };
      const known = recent.find((w) => w.week_start === week);
      const toCheck = required && known !== undefined && known.items > 0;
      const state = known?.check ? "checked" : toCheck ? "toCheck" : "plain";
      return { week, state };
    });
}

/** The ended weeks that have items and no mark: how many, and the oldest one. */
export function weeksToCheck(recent: readonly WeeklyControlWeek[]) {
  const weeks = recent
    .filter((w) => w.items > 0 && !w.check)
    .map((w) => w.week_start)
    .sort();
  return { count: weeks.length, oldest: weeks[0] ?? null };
}

/** The sums of the tiles. Shortages and surpluses are added apart, both as positive amounts, so that they never cancel out. */
export function totalsOf(
  control: Pick<WeeklyControl, "cash_gaps" | "canceled_payments" | "credit_notes">,
) {
  const sum = (amounts: number[]) => amounts.reduce((total, amount) => total + amount, 0);
  return {
    short: sum(control.cash_gaps.map((g) => Math.max(-g.gap_millimes, 0))),
    over: sum(control.cash_gaps.map((g) => Math.max(g.gap_millimes, 0))),
    canceled: sum(control.canceled_payments.map((p) => p.amount_millimes)),
    creditNotes: sum(control.credit_notes.map((n) => n.total_millimes)),
  };
}
