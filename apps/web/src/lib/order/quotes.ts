import { isQuoteValid, priceKey, type ServiceCode } from "@fastgo/domain";
import { pricingPort } from "../data";
import type { Catalog, PricingPort, QuoteAnswer, QuoteAsk } from "../data/ports";
import { sessionOwner } from "../data/session";
import { now } from "./clock";

/** A kept quote this close to its end is asked again, not to meet a 410. Web only, unsourced. */
export const QUOTE_MARGIN_MS = 30_000;

/**
 * GH-158: the quotes of this page load. One request per offer and quote key while the quote is valid
 * (the API limits quote requests per IP, and mobile users share addresses), and an answer for a key
 * that is no longer the latest of its offer is dropped (null), however late it comes. Another person
 * signed in (or nobody any more) forgets them all: the price grid depends on who asks (R206).
 */
export function createQuoteDesk(
  port: () => PricingPort = () => pricingPort(),
  clock: () => number = now,
  signedIn: () => string | null = sessionOwner,
) {
  const kept = new Map<string, QuoteAnswer>();
  const asking = new Map<string, Promise<QuoteAnswer>>();
  const latest = new Map<ServiceCode, string>();
  let epoch = 0;
  let owner: string | null = null;

  const keyOf = (ask: QuoteAsk) =>
    JSON.stringify([
      priceKey(ask.input),
      // CMD-02: a pinned side is asked by its pin, the other by its délégation.
      ask.departure.pin ?? ask.departure.zoneId ?? null,
      ask.arrival.pin ?? ask.arrival.zoneId ?? null,
      ask.declaredValueMillimes,
      ask.pickupStartAt,
      ask.promoCode ?? null,
    ]);

  return {
    async ask(ask: QuoteAsk): Promise<QuoteAnswer | null> {
      const who = signedIn();
      if (who !== owner) {
        this.forget();
        owner = who;
      }
      const key = keyOf(ask);
      const service = ask.input.service;
      latest.set(service, key);
      const found = kept.get(key);
      if (found?.status === "ok" && isQuoteValid(found.quote, clock() + QUOTE_MARGIN_MS))
        return found;
      const started = epoch;
      let request = asking.get(key);
      if (!request) {
        request = port().quote(ask, clock());
        asking.set(key, request);
      }
      const answer = await request;
      if (epoch !== started || signedIn() !== who) return null;
      asking.delete(key);
      if (answer.status === "ok") kept.set(key, answer);
      return latest.get(service) === key ? answer : null;
    },

    /** The server refused a quote: none of them is given again, not even one still on its way. */
    forget(): void {
      epoch += 1;
      kept.clear();
      asking.clear();
      latest.clear();
    },
  };
}

export const quoteDesk = createQuoteDesk();

/** The lowest "from" price of the offers, or null: then no "from" amount is shown at all. */
export function lowestFromPrice(catalog: Catalog): number | null {
  const prices = catalog.offers.flatMap((offer) => offer.fromMillimes ?? []);
  return prices.length > 0 ? Math.min(...prices) : null;
}
