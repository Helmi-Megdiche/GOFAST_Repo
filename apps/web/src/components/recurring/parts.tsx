"use client";

import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Ltr } from "@fastgo/ui";
import { formatPhone, tunisTimeToUtc } from "@fastgo/domain";
import { useLoader } from "@/components/account/use-loader";
import { DateTime, Money } from "@/components/money";
import { FeeList, FeeText, type AnnouncedFees } from "@/components/order/fee-list";
import { PriceLines, TotalAmount } from "@/components/order/price-aside";
import { SurchargeNotice } from "@/components/order/surcharge-notice";
import { usesApi } from "@/lib/api/domains";
import { profilePort } from "@/lib/data";
import { totalLabel } from "@/lib/order/funnel";
import { agreedPriceOf } from "@/lib/order/recurring-orders";
import { MOCK_FEES, type DayQuote } from "./use-day-quote";
import { quoteMinutes } from "@/lib/order/quote-minutes";

/** A long label goes on two lines where the phone's font is wide, instead of leaving the screen. */
export const LONG_LABEL = "h-auto! max-w-full py-1.5 whitespace-normal!";

/** R102: the number each pickup is sent with is the signed-in account's verified one. */
export function DriverCalls() {
  const t = useTranslations("recurring");
  const { state } = useLoader((session) => profilePort().get(session), "recurring-phone");
  const phone = state.status === "ready" && state.data.phoneVerified ? state.data.phone : null;
  if (!phone) return null;
  return (
    <p className="text-sm" data-testid="driver-calls">
      {t.rich("driverCalls", { phone: () => <Ltr>{formatPhone(phone)}</Ltr> })}
    </p>
  );
}

/** "De 09 h 00 à 11 h 00", from the "HH:MM" of the schedule. */
export function WindowText({ start, end }: { start: string; end: string }) {
  const t = useTranslations("recurring");
  const time = (value: string) =>
    function Time() {
      // Only the time of the instant is shown: any day does.
      return <DateTime value={tunisTimeToUtc(0, 0, value)} style="time" />;
    };
  return <span>{t.rich("window", { start: time(start), end: time(end) })}</span>;
}

/** "mercredi 11 novembre, 09 h 00". */
export function DayAt({ startAt }: { startAt: string }) {
  const separator = useLocale() === "ar" ? "، " : ", ";
  return (
    <span>
      <DateTime value={startAt} style="weekdayDate" />
      {separator}
      <DateTime value={startAt} style="time" />
    </span>
  );
}

export function useWeekdayList() {
  const t = useTranslations("recurring.weekdays");
  const separator = useLocale() === "ar" ? "، " : ", ";
  return (weekdays: readonly number[]) =>
    weekdays.map((day) => t(String(day) as "1")).join(separator);
}

/** Why no price can be had for this day. No amount is shown. */
function QuoteFailure({ quote }: { quote: DayQuote }) {
  const t = useTranslations("order.service");
  const r = useTranslations("recurring.refusals");
  const api = useTranslations("apiErrors");
  const words = {
    zoneRefused: r("outOfZone"),
    priceUnavailable: r("priceUnavailable"),
    parcelsRefused: r("tooHeavy"),
    limited: api("TOO_MANY_ATTEMPTS"),
    promoLimited: api("TOO_MANY_ATTEMPTS"),
    promoRefused: t("quoteFailed"),
    unavailable: t("quoteFailed"),
  };
  if (!quote.problem) return null;
  return (
    <Alert tone="error">
      <span className="flex flex-col items-start gap-2">
        {words[quote.problem]}
        <Button type="button" variant="secondary" size="sm" onClick={quote.requote}>
          {t("retry")}
        </Button>
      </span>
    </Alert>
  );
}

const FEES = [
  ["retryFeeMillimes", "newAttempt"],
  ["returnFeeMillimes", "return"],
  ["travelFeeMillimes", "failedPickup"],
] as const;

/** R205: an announced fee that moved is shown with its old and new amount: the total alone may not move. */
export function ChangedFees({ before, after }: { before: AnnouncedFees; after: AnnouncedFees }) {
  const t = useTranslations("recurring.waiting");
  const names = useTranslations("order.review.attempts");
  const changed = FEES.filter(([key]) => before[key] !== after[key]);
  if (changed.length === 0) return null;
  // As `FeeList`: a return or travel fee of 0 is "free" on the API only.
  const amount = (key: (typeof FEES)[number][0], fees: AnnouncedFees) =>
    function Amount() {
      return (
        <FeeText
          millimes={fees[key]}
          freeWhenZero={key === "retryFeeMillimes" || usesApi("pricing")}
        />
      );
    };
  return (
    <div className="flex flex-col gap-1 text-sm" data-testid="changed-fees">
      <h4 className="font-semibold">{t("feesChanged")}</h4>
      {changed.map(([key, name]) => (
        <p key={key}>
          {t.rich("feeChange", {
            fee: names(name),
            before: amount(key, before),
            after: amount(key, after),
          })}
        </p>
      ))}
    </div>
  );
}

/** A price that changed by itself (R205): what moved, old and new, and a yes before anything is sent. */
export function ChangedPrice({ quote }: { quote: DayQuote }) {
  const t = useTranslations("order.price");
  if (quote.changedFrom === null || !quote.quote) return null;
  const next = agreedPriceOf(quote.quote, MOCK_FEES);
  const previous = quote.changedFrom;
  return (
    <Alert tone="warning">
      <div className="flex flex-col items-start gap-2" data-testid="changed-price">
        {previous.totalMillimes !== next.totalMillimes ? (
          <span>
            {t.rich("changed", {
              previous: () => <Money millimes={previous.totalMillimes} />,
              next: () => <Money millimes={next.totalMillimes} />,
            })}
          </span>
        ) : null}
        <ChangedFees before={previous} after={next} />
        <Button type="button" variant="secondary" size="sm" onClick={quote.accept}>
          {t("expired.accept")}
        </Button>
      </div>
    </Alert>
  );
}

/** The order form's price of one day: its lines, surcharges, total and the announced fees. */
export function DayPrice({ quote, inApp }: { quote: DayQuote; inApp: boolean }) {
  const t = useTranslations("order.price");
  const s = useTranslations("order.service");
  const attempts = useTranslations("order.review.attempts");
  const offers = useTranslations("offers");
  const shown = quote.quote;
  if (quote.problem) return <QuoteFailure quote={quote} />;
  if (!shown)
    return (
      <p role="status" className="text-sm text-muted">
        {s("pricing")}
      </p>
    );
  return (
    <div className="flex flex-col gap-3">
      <SurchargeNotice surcharges={shown.surcharges} />
      <PriceLines quote={shown} serviceName={offers(`${shown.input.service}.name`)} />
      <hr className="border-line" />
      <div className="flex flex-wrap items-center justify-between gap-3" data-testid="day-total">
        <span className="font-semibold">{t(totalLabel(shown))}</span>
        <TotalAmount millimes={shown.totalMillimes} app={inApp} />
      </div>
      <p className="text-2xs text-muted">
        {t(shown.api ? "guaranteePlain" : "guarantee", { minutes: quoteMinutes(shown) })}
      </p>
      <h3 className="pt-1 text-sm font-semibold">{attempts("title")}</h3>
      <FeeList fees={shown.api?.announcedFees ?? MOCK_FEES} freeReturn={usesApi("pricing")} />
    </div>
  );
}
