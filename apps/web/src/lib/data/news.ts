import type { OrderStatus } from "./states";

/** APP-04 (AC16): the news of the newest orders. The three limits are PROVISIONAL. */
export const NEWS_ORDERS = 8;
export const NEWS_MAX = 20;
export const NEWS_DAYS = 30;

const NEWS_STATUSES = [
  "confirmed",
  "picked_up",
  "in_transit",
  "delivered",
  "partially_delivered",
  "pickup_failed",
  "returned",
  "lost",
  "canceled",
] as const satisfies readonly OrderStatus[];
export type NewsStatus = (typeof NEWS_STATUSES)[number];
export type NewsItem = { code: string; status: NewsStatus; atUtc: string };

const isNews = (status: OrderStatus): status is NewsStatus =>
  (NEWS_STATUSES as readonly OrderStatus[]).includes(status);

/** The events worth telling, newest first. */
export function newsOf(
  orders: { code: string; history: { status: OrderStatus; atUtc: string }[] }[],
  now: number,
): NewsItem[] {
  const since = now - NEWS_DAYS * 86_400_000;
  return orders
    .flatMap(({ code, history }) =>
      history.flatMap(({ status, atUtc }) =>
        isNews(status) && Date.parse(atUtc) >= since ? [{ code, status, atUtc }] : [],
      ),
    )
    .sort((a, b) => Date.parse(b.atUtc) - Date.parse(a.atUtc))
    .slice(0, NEWS_MAX);
}
