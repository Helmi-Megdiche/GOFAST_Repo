"use client";

import { useEffect, useRef, useState } from "react";
import {
  isQuoteValid,
  NEW_ATTEMPT_FEE_MILLIMES,
  FAILED_PICKUP_FEE_MILLIMES,
  RETURN_FEE_MILLIMES,
  type AgreedPrice,
} from "@fastgo/domain";
import { useNow } from "@/components/order/use-now";
import { pricingPort } from "@/lib/data";
import type { OrderCopyView, QuoteAnswer } from "@/lib/data/ports";
import type { DraftQuote } from "@/lib/order/draft";
import { createQuoteDesk } from "@/lib/order/quotes";
import { agreedPriceOf, quoteAskOfCopy, samePriceAs } from "@/lib/order/recurring-orders";

/** What the mock announces; the API's quote carries its own. */
export const MOCK_FEES = {
  retryFeeMillimes: NEW_ATTEMPT_FEE_MILLIMES,
  returnFeeMillimes: RETURN_FEE_MILLIMES,
  travelFeeMillimes: FAILED_PICKUP_FEE_MILLIMES,
};

export type QuoteProblem = Exclude<QuoteAnswer["status"], "ok">;

/**
 * R205: the price of the day that starts at `startAt`, asked again when it expires or when the server
 * refuses it. `changedFrom` is the price (total and fees) seen before one that changed by itself: it has
 * to be accepted before a yes. `reset` is for a change the person made to the first pickup's start:
 * when it really moves, the next price is simply shown.
 */
export function useDayQuote(copy: OrderCopyView | null, startAt: string | null) {
  const [desk] = useState(() => createQuoteDesk());
  const current = useNow();
  const [version, setVersion] = useState(0);
  const [held, setHeld] = useState<{ startAt: string; answer: QuoteAnswer } | null>(null);
  const [changedFrom, setChangedFrom] = useState<AgreedPrice | null>(null);
  const seen = useRef<{ startAt: string; price: AgreedPrice } | null>(null);

  const answer = held && held.startAt === startAt ? held.answer : null;
  const quote: DraftQuote | null =
    answer?.status === "ok" && isQuoteValid(answer.quote, current) ? answer.quote : null;
  const expired = answer?.status === "ok" && quote === null;

  useEffect(() => {
    if (!copy || !startAt) return;
    let live = true;
    void (async () => {
      const port = pricingPort();
      const ask = await quoteAskOfCopy(copy, startAt, port.kind === "mock" ? port : null);
      const next = await desk.ask(ask);
      if (!live || !next) return;
      if (next.status === "ok") {
        const price = agreedPriceOf(next.quote, MOCK_FEES);
        const last = seen.current?.price;
        if (last && !samePriceAs(last, price))
          // Until it is accepted, the comparison stays with what was seen before the first change.
          setChangedFrom((before) =>
            samePriceAs(before ?? last, price) ? null : (before ?? last),
          );
        seen.current = { startAt, price };
      }
      setHeld({ startAt, answer: next });
    })();
    return () => {
      live = false;
    };
  }, [copy, startAt, version, expired, desk]);

  return {
    quote,
    problem: answer && answer.status !== "ok" ? (answer.status as QuoteProblem) : null,
    loading: Boolean(copy && startAt) && !quote && (!answer || answer.status === "ok"),
    changedFrom,
    accept: () => setChangedFrom(null),
    reset: (nextStartAt: string | null) => {
      // No day chosen, or the same first pickup: what was seen still stands.
      if (!nextStartAt || nextStartAt === seen.current?.startAt) return;
      seen.current = null;
      setChangedFrom(null);
    },
    requote: () => {
      desk.forget();
      setHeld(null);
      setVersion((value) => value + 1);
    },
  };
}

export type DayQuote = ReturnType<typeof useDayQuote>;
