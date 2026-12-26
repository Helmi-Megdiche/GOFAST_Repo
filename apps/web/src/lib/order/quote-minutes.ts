import type { Quote } from "@fastgo/domain";

/** R205: how long this price is guaranteed, read from the quote itself (it can change in the settings). */
export const quoteMinutes = (quote: Pick<Quote, "quotedAt" | "expiresAt">): number =>
  Math.round((Date.parse(quote.expiresAt) - Date.parse(quote.quotedAt)) / 60_000);
