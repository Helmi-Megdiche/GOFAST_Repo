import type { components } from "@fastgo/contract";
import type { BackofficeRole } from "@fastgo/domain";
import { formatDate, type Locale } from "@fastgo/i18n";
import { failureOf, sendStep, type Failure, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import { dateOnlyToInstant } from "./dates";

// XA10 (GES-05, A24): the month closing. The API says which month is next and what is still open in it; nothing is worked out here.

export type AccountingMonths = components["schemas"]["AccountingMonths"];
export type NextMonth = components["schemas"]["AccountingMonthNext"];
export type Closing = components["schemas"]["AccountingClosing"];
export type CloseBody = components["schemas"]["AccountingMonthClose"];

/** The contract gives the closing to the accountant alone and the reopening to management alone. */
export const canCloseMonth = (role: BackofficeRole): boolean => role === "accountant";
export const canReopenMonth = (role: BackofficeRole): boolean => role === "management";

export const REOPEN_REASON_MAX = 500;

export type MonthsAnswer = { status: "ok"; months: AccountingMonths } | Failure;

/** GET /v1/accounting-months. */
export async function fetchMonths(client: ApiClient): Promise<MonthsAnswer> {
  try {
    const { data, response } = await client.GET("/v1/accounting-months");
    if (!response.ok || !data) return { status: failureOf(response.status) };
    return { status: "ok", months: data };
  } catch {
    return { status: "unavailable" };
  }
}

/** Why a closing or a reopening was refused: a key of `backoffice.accounting.months.refusals`. */
export type CloseRefusal = "running" | "notNext" | "openCash" | "busy" | "forbidden" | "invalid";
export type ReopenRefusal = "notClosed" | "notLast" | "busy" | "forbidden" | "invalid";

const reasonsOf = (body: unknown): (string | undefined)[] =>
  ((body as { error?: { fields?: { reason?: string }[] } } | undefined)?.error?.fields ?? []).map(
    (field) => field.reason,
  );

function refusalFrom<R extends string>(status: number, body: unknown, named: readonly R[]) {
  if (status === 403) return "forbidden" as const;
  if (status !== 400 && status !== 409 && status !== 422) return null;
  const reasons = reasonsOf(body);
  return named.find((reason) => reasons.includes(reason)) ?? ("invalid" as const);
}

export const closeRefusalOf = (status: number, body: unknown): CloseRefusal | null =>
  refusalFrom(status, body, ["running", "notNext", "openCash", "busy"] as const);
export const reopenRefusalOf = (status: number, body: unknown): ReopenRefusal | null =>
  refusalFrom(status, body, ["notClosed", "notLast", "busy"] as const);

/** POST /v1/accounting-months/{month}/close. Replayed by state: a month already closed answers its closing. */
export const closeMonth = (
  client: ApiClient,
  month: string,
  body: CloseBody,
): Promise<StepAnswerOf<Closing, CloseRefusal>> =>
  sendStep(
    () => client.POST("/v1/accounting-months/{month}/close", { params: { path: { month } }, body }),
    closeRefusalOf,
  );

/** POST /v1/accounting-months/{month}/reopen. */
export const reopenMonth = (
  client: ApiClient,
  month: string,
  reason: string,
): Promise<StepAnswerOf<Closing, ReopenRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/accounting-months/{month}/reopen", {
        params: { path: { month } },
        body: { reason },
      }),
    reopenRefusalOf,
  );

/** "octobre 2026" inside a sentence: the shared month format. */
export const monthText = (month: string, locale: Locale): string =>
  formatDate(dateOnlyToInstant(`${month}-01`), locale, "month");

/** "Octobre 2026": the same, with the capital a title or the start of a sentence needs. */
export function monthTitle(month: string, locale: Locale): string {
  const text = monthText(month, locale);
  return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
}

/** The first day of the month after `month` (YYYY-MM): from then on the month is over. */
export function dayAfterMonth(month: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, number, 1)).toISOString().slice(0, 10);
}

/** The last day of `month` (YYYY-MM). */
export function lastDayOfMonth(month: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
}

/** True when a period that ends on `to` lies wholly in closed months. */
export const periodClosed = (to: string, closedThrough: string | null): boolean =>
  closedThrough !== null && to <= closedThrough;

/** The closing that management may reopen: the one of the last closed month. */
export const reopenable = ({ closed_through, closings }: AccountingMonths): Closing | null =>
  closings.find((c) => !c.reopened && c.month === closed_through?.slice(0, 7)) ?? null;

export type CloseBlock = "running" | "bank" | "cash";

/** What keeps the accountant's button disabled, the first reason only. */
export function closeBlock(
  next: NextMonth,
  bankChecked: boolean,
  cashAccepted: boolean,
): CloseBlock | null {
  if (!next.ended) return "running";
  if (next.checks.open_cash_sessions > 0 && !cashAccepted) return "cash";
  return bankChecked ? null : "bank";
}

/** `open_cash_accepted` is sent only when there is open cash to accept. */
export const closeBody = (next: NextMonth): CloseBody =>
  next.checks.open_cash_sessions > 0
    ? { bank_checked: true, open_cash_accepted: true }
    : { bank_checked: true };
