import type { components } from "@fastgo/contract";
import { readTable, writeRow } from "./mock-db";
import { STATUS_EVENTS, type StatusEvent } from "./order-model";
import type { OrderStatus } from "./states";

/**
 * ESP-07: the rating of a delivery. One per order, from the customer who ordered or from the
 * recipient through their link, whoever is first, and never changed. Views and the mock's rules.
 */

export type RatingTag = components["schemas"]["RatingTags"][number];
/** The quick words, in the order of mockup AC15. */
export const RATING_TAGS = ["fast", "courteous", "careful", "late"] as const;
export const RATING_COMMENT_MAX = 500;

export type OrderRatingView = {
  state: "notDelivered" | "open" | "rated" | "closed";
  openUntilUtc: string | null;
  ratedBy: "customer" | "recipient" | null;
  /** AC15: the first name of the driver while it can be rated; null otherwise, or when they have none. */
  driverFirstName: string | null;
  /** What the customer gave; null when nobody rated, or when the recipient did. */
  rating: { stars: number; tags: RatingTag[]; comment: string; ratedAtUtc: string } | null;
};

export type RatingInput = { stars: number; tags: RatingTag[]; comment: string };

export type RateOrderResult =
  | { status: "rated"; rating: OrderRatingView }
  | { status: "refused"; reason: "alreadyRated" | "notDelivered" | "ratingClosed" }
  | { status: "notFound" };

export type RecipientRatingView = { state: "open" | "rated"; stars: number | null };

export const RATINGS = "fg.mock.ratings";
/** PROVISIONAL (cahier silent): the delay to rate after the order ends. */
export const RATING_DAYS = 30;
/** The mock orders carry no driver: the first name of the mockup, for every order. */
const MOCK_DRIVER = "Sami";

/** Row of fg.mock.ratings, keyed by the order code. */
export type RatingRow = {
  by: "customer" | "recipient";
  /** The customer's account; the recipient has none. */
  authorId: string | null;
  stars: number;
  tags: RatingTag[];
  comment: string;
  ratedAtUtc: string;
};

const HANDED: readonly OrderStatus[] = ["delivered", "partially_delivered"];

export const ratingOf = (code: string): RatingRow | undefined =>
  readTable<RatingRow>(RATINGS)[code];

export const writeRating = (code: string, row: RatingRow) =>
  writeRow<RatingRow>(RATINGS, code, row);

/** When the order ended with a parcel handed over (epoch ms), null while there is nothing to rate. */
export function deliveredAt(order: { code: string; status: OrderStatus }): number | null {
  if (!HANDED.includes(order.status)) return null;
  const times = Object.values(readTable<StatusEvent>(STATUS_EVENTS))
    .filter(
      (e) => e.subjectType === "order" && e.subjectId === order.code && e.toStatus === order.status,
    )
    .map((e) => Date.parse(e.occurredAt));
  return times.length > 0 ? Math.max(...times) : null;
}

export const closesAt = (endedAt: number) => endedAt + RATING_DAYS * 24 * 60 * 60 * 1000;

/** The mock of GET /v1/orders/{id}/rating; the caller has checked the order is theirs. */
export function orderRatingView(
  order: { code: string; status: OrderStatus },
  now: number,
): OrderRatingView {
  const row = ratingOf(order.code);
  if (row) {
    const { stars, tags, comment, ratedAtUtc } = row;
    return {
      state: "rated",
      openUntilUtc: null,
      ratedBy: row.by,
      driverFirstName: null,
      rating: row.by === "customer" ? { stars, tags, comment, ratedAtUtc } : null,
    };
  }
  const ended = deliveredAt(order);
  const none = { openUntilUtc: null, ratedBy: null, driverFirstName: null, rating: null };
  if (ended === null) return { state: "notDelivered", ...none };
  if (closesAt(ended) <= now) return { state: "closed", ...none };
  return {
    state: "open",
    ...none,
    openUntilUtc: new Date(closesAt(ended)).toISOString(),
    driverFirstName: MOCK_DRIVER,
  };
}

/** The mock of the link's `rating`: the stars only when the recipient gave them. */
export function recipientRatingView(order: {
  code: string;
  status: OrderStatus;
}): RecipientRatingView | null {
  const row = ratingOf(order.code);
  if (row) return { state: "rated", stars: row.by === "recipient" ? row.stars : null };
  return deliveredAt(order) === null ? null : { state: "open", stars: null };
}
