import type { components } from "@fastgo/contract";
import type { Failure, OneAnswer } from "./answers";
import { failureOf, readOne } from "./answers";
import type { ApiClient } from "./api";
import {
  STOPS_MAX,
  fromRoundStop,
  mapWrite,
  stopKey,
  suggestOrder,
  tunisClock,
  tunisDay,
  type EditorStop,
  type RoundRefusal,
} from "./rounds";

// GES-09 A07 (DR07, DR08): the rounds that come back on fixed days, apart from React so it is tested alone.

export type RecurringRound = components["schemas"]["RecurringRound"];
export type DueRecurringRound = components["schemas"]["DueRecurringRound"];
export type Merchant = components["schemas"]["RecurringRoundMerchant"];
export type RecurringRoundWrite = components["schemas"]["RecurringRoundWrite"];

/** `CompanyIds.maxItems` of the contract (a test reads it there). */
export const MERCHANTS_MAX = 20;
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

/** The address of the management view. */
export const isRecurringView = (params: URLSearchParams): boolean =>
  params.get("vue") === "recurrentes";

export function daysText(
  weekdays: readonly number[],
  words: { every: string; day: (day: number) => string; separator: string },
): string {
  if (weekdays.length === WEEKDAYS.length) return words.every;
  return [...weekdays]
    .sort((a, b) => a - b)
    .map(words.day)
    .join(words.separator);
}

// ---- The day -------------------------------------------------------------------------------------------------------------------------

/** A day needs a card while its round is not made, or orders still wait for the round made. */
export const dueCards = (items: readonly DueRecurringRound[]): DueRecurringRound[] =>
  items.filter((due) => due.round_id === null || due.waiting_count > 0);

export const dueAction = (due: DueRecurringRound): "prepare" | "add" | null => {
  if (due.waiting_count === 0 || due.stops.length === 0) return null;
  return due.round_id === null ? "prepare" : "add";
};

/** What the editor opens with to make the round of the day. `left`: the waiting orders that do not fit. */
export function preparedDraft(due: DueRecurringRound) {
  const stops = suggestOrder(due.stops.slice(0, STOPS_MAX).map(fromRoundStop));
  return {
    name: due.name,
    date: tunisDay(due.start_at),
    time: tunisClock(due.start_at),
    stops,
    left: Math.max(0, due.waiting_count - stops.length),
  };
}

/** The late orders, as new stops to put after those of the round. */
export function addedStops(
  listed: readonly EditorStop[],
  due: DueRecurringRound,
): { stops: EditorStop[]; left: number } {
  const keys = new Set(listed.map(stopKey));
  const fresh = due.stops.map(fromRoundStop).filter((stop) => !keys.has(stopKey(stop)));
  const stops = fresh
    .slice(0, Math.max(0, STOPS_MAX - listed.length))
    .map((stop) => ({ ...stop, state: "new" as const }));
  // Those the API did not send (only the first 50 come) wait too.
  const already = due.stops.length - fresh.length;
  return { stops, left: Math.max(0, due.waiting_count - already - stops.length) };
}

// ---- The form ------------------------------------------------------------------------------------------------------------------------

export type RecurringForm = {
  name: string;
  weekdays: number[];
  time: string;
  company_ids: string[];
};

export const formOfRecurring = (item: RecurringRound | null): RecurringForm =>
  item
    ? {
        name: item.name,
        weekdays: [...item.weekdays],
        time: item.start_time,
        company_ids: item.merchants.map((m) => m.company_id),
      }
    : { name: "", weekdays: [], time: "", company_ids: [] };

export const recurringBody = (form: RecurringForm): RecurringRoundWrite => ({
  name: form.name.trim(),
  weekdays: [...form.weekdays].sort((a, b) => a - b),
  start_time: form.time,
  company_ids: form.company_ids,
});

export const recurringMissing = (form: RecurringForm) => ({
  name: !form.name.trim(),
  weekdays: form.weekdays.length === 0,
  time: !form.time,
  merchants: form.company_ids.length === 0,
});

/** The merchants offered, with those already in the round that the list no longer has (suspended). */
export function merchantOptions(
  offered: readonly Merchant[],
  kept: readonly Merchant[],
): Merchant[] {
  const all = new Map([...kept, ...offered].map((m) => [m.company_id, m]));
  return [...all.values()].sort((a, b) => a.name.localeCompare(b.name, "fr"));
}

// ---- Calls ---------------------------------------------------------------------------------------------------------------------------

export type DueAnswer = { status: "ok"; items: DueRecurringRound[] } | Failure;
export async function fetchDue(client: ApiClient, day: string): Promise<DueAnswer> {
  try {
    const { data, response } = await client.GET("/v1/recurring-rounds/due", {
      params: { query: { day } },
    });
    if (response.ok && data) return { status: "ok", items: data.items };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchRecurringRounds = (client: ApiClient): Promise<OneAnswer<RecurringRound[]>> =>
  items(() => client.GET("/v1/recurring-rounds"));
export const fetchMerchants = (client: ApiClient): Promise<OneAnswer<Merchant[]>> =>
  items(() => client.GET("/v1/recurring-rounds/merchants"));

async function items<T>(
  send: () => Promise<{ data?: { items: T[] }; response: Response }>,
): Promise<OneAnswer<T[]>> {
  const answer = await readOne(send);
  return answer.status === "ok" ? { status: "ok", item: answer.item.items } : answer;
}

export type RecurringWritten =
  | { status: "ok" }
  | { status: "unauthorized" }
  /** `merchant`: the place in `company_ids` of the merchant the refusal names, from 0. */
  | { status: "refused"; refusal: RoundRefusal; merchant: number | null };

export function mapRecurringWrite(status: number, body: unknown): RecurringWritten {
  const answer = mapWrite(status, body);
  if (answer.status !== "refused")
    return answer.status === "ok" ? { status: "ok" } : { status: "unauthorized" };
  const fields =
    (body as { error?: { fields?: { name?: unknown }[] } } | null)?.error?.fields ?? [];
  const place = fields
    .map((f) => /^company_ids\.(\d+)$/.exec(String(f.name)))
    .find((match) => match !== null);
  return { status: "refused", refusal: answer.refusal, merchant: place ? Number(place[1]) : null };
}

async function write(
  send: () => Promise<{ data?: unknown; error?: unknown; response: Response }>,
): Promise<RecurringWritten> {
  try {
    const { data, error, response } = await send();
    return mapRecurringWrite(response.status, data ?? error);
  } catch {
    return { status: "refused", refusal: "unavailable", merchant: null };
  }
}

export const createRecurringRound = (client: ApiClient, key: string, body: RecurringRoundWrite) =>
  write(() =>
    client.POST("/v1/recurring-rounds", { params: { header: { "Idempotency-Key": key } }, body }),
  );

export const updateRecurringRound = (
  client: ApiClient,
  id: string,
  body: RecurringRoundWrite,
  revision: number,
) =>
  write(() =>
    client.PUT("/v1/recurring-rounds/{id}", {
      params: { path: { id } },
      body: { ...body, revision },
    }),
  );

export const stopRecurringRound = (client: ApiClient, id: string) =>
  write(() => client.DELETE("/v1/recurring-rounds/{id}", { params: { path: { id } } }));
