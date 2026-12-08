import { PRICE_LINES, type PriceLine, type Quote } from "@fastgo/domain";
import type { DraftQuote } from "./draft";

type QuoteLine = Quote["lines"][PriceLine];

/**
 * The lines of a saved quote that can be shown, in PRICE_LINES order. A line it lacks (GH-10, or no
 * amount from the API) is skipped, never shown as 0, and the total is not touched.
 */
export function presentPriceLines(quote: Pick<DraftQuote, "lines">): [PriceLine, QuoteLine][] {
  return PRICE_LINES.flatMap((line): [PriceLine, QuoteLine][] => {
    const found = quote.lines[line];
    return found ? [[line, found]] : [];
  });
}
