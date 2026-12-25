"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Checkbox } from "@fastgo/ui";
import { isQuoteValid } from "@fastgo/domain";
import { useSignInRedirect } from "@/components/account/use-sign-in-redirect";
import { Money } from "@/components/money";
import { FeeText } from "@/components/order/fee-list";
import { NetworkError, ServerError } from "@/lib/api/errors";
import { recurringPort } from "@/lib/data";
import type { OrderCopyView, RecurringView } from "@/lib/data/ports";
import { getSession, sessionOwner } from "@/lib/data/session";
import { now } from "@/lib/order/clock";
import { answerable, reasonKey, refusalKey } from "@/lib/order/recurring-orders";
import { ChangedFees, ChangedPrice, DayAt, DayPrice, DriverCalls, LONG_LABEL } from "./parts";
import { MOCK_FEES, useDayQuote } from "./use-day-quote";

export type DayOutcome =
  { kind: "ordered"; code: string } | { kind: "skipped" } | { kind: "conflict" };

const DAY_REFUSALS = [
  "returnFeeDue",
  "invoiceOverdue",
  "creditLimitExceeded",
  "contractRequired",
  "freightPayerRequired",
  "slotInvalid",
  "unknown",
] as const;

/**
 * A day that waits (CMD-11, R205): why, then on demand its price today, and a yes or a skip. A yes
 * whose answer is lost is sent again as it was, with its key (R202).
 */
export function WaitingDay({
  item,
  waiting,
  inApp,
  skipping,
  onSkip,
  onDone,
}: {
  item: RecurringView;
  waiting: RecurringView["waiting"][number];
  inApp: boolean;
  skipping: boolean;
  onSkip: () => void;
  onDone: (outcome: DayOutcome) => void;
}) {
  const t = useTranslations("recurring");
  const review = useTranslations("order.review");
  const errorsT = useTranslations("forms.errors");
  /** R607: the freight and return fee that were accepted; either one moving needs a new tick. */
  const [freightFor, setFreightFor] = useState<string | null>(null);
  const [freightMissing, setFreightMissing] = useState(false);
  const signInAgain = useSignInRedirect();
  const [copy, setCopy] = useState<OrderCopyView | null>(null);
  const [opening, setOpening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [lost, setLost] = useState<{
    price: { quoteId: string; acceptedTotalMillimes: number; freightPayerAccepted: boolean };
    key: string;
  } | null>(null);
  const busyRef = useRef(false);
  const quote = useDayQuote(copy, copy ? waiting.startAt : null);
  const price = quote.quote;
  const onDelivery = item.paymentMode === "cashDelivery";
  const returnFee = (price?.api?.announcedFees ?? MOCK_FEES).returnFeeMillimes ?? 0;
  const freightTerms = price ? `${price.totalMillimes}:${returnFee}` : null;
  const freight = freightTerms !== null && freightFor === freightTerms;
  const freightId = `recurring-freight-${item.id}-${waiting.day}`;
  const reason = reasonKey(waiting.reason);
  const size = inApp ? "lg" : undefined;
  const long = `${LONG_LABEL} ${inApp ? "min-h-[54px]" : "min-h-11"}`;

  /** The creation form's words name choices this card lacks: some refusals have their own here. */
  const refusalText = (refusal: string) => {
    const key = refusalKey(refusal);
    const own = DAY_REFUSALS.find((known) => known === key);
    return own ? t(`waiting.refusals.${own}`) : t(`refusals.${key}`);
  };

  async function run(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      await action();
    } catch (error) {
      if (!signInAgain(error)) {
        if (!(error instanceof NetworkError || error instanceof ServerError)) throw error;
        setProblem("failed");
      }
    } finally {
      busyRef.current = false;
    }
  }

  const open = () =>
    run(async () => {
      const session = getSession();
      if (!session) return;
      setOpening(true);
      setProblem(null);
      try {
        const found = await recurringPort().getCopy(session, item.id);
        if (sessionOwner() === session.userId) setCopy(found);
      } finally {
        setOpening(false);
      }
    });

  async function send(attempt: NonNullable<typeof lost>) {
    const session = getSession();
    if (!session) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await recurringPort().orderDay(
        session,
        item.id,
        waiting.day,
        attempt.price,
        attempt.key,
      );
      if (sessionOwner() !== session.userId) return;
      setLost(null);
      if (result.status === "ok") onDone({ kind: "ordered", code: result.value });
      else if (result.status === "conflict") onDone({ kind: "conflict" });
      else if (result.status === "requote") {
        quote.requote();
        setProblem("requote");
      } else setProblem(result.reason);
    } catch (error) {
      if (error instanceof NetworkError || error instanceof ServerError) setLost(attempt);
      else if (!signInAgain(error)) throw error;
    } finally {
      setBusy(false);
    }
  }

  const order = () =>
    run(async () => {
      if (lost) return send(lost);
      if (!price || quote.changedFrom !== null) return;
      if (onDelivery && !freight) {
        setFreightMissing(true);
        document.getElementById(freightId)?.focus();
        return;
      }
      // R205: a price past its 15 minutes is asked again, and seen, before a yes.
      if (!isQuoteValid(price, now())) {
        quote.requote();
        setProblem("requote");
        return;
      }
      return send({
        price: {
          quoteId: price.id,
          acceptedTotalMillimes: price.totalMillimes,
          freightPayerAccepted: onDelivery && freight,
        },
        key: crypto.randomUUID(),
      });
    });

  return (
    <section
      className="flex flex-col gap-3 rounded-lg bg-warning-light p-3 sm:p-4"
      data-testid="waiting-day"
    >
      <div className="flex flex-col gap-1 text-sm text-alert-warning">
        <b>{t.rich("waiting.title", { day: () => <DayAt startAt={waiting.startAt} /> })}</b>
        <span>{t(`reasons.${reason}`)}</span>
      </div>

      {copy ? (
        <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4">
          {/* One under the other when the two amounts do not fit side by side (largest text size of the phone). */}
          <dl className="flex flex-wrap gap-3 text-sm">
            <div className="flex-1">
              <dt className="text-xs text-muted">{t("waiting.before")}</dt>
              <dd className="font-semibold" data-testid="price-before">
                <Money millimes={item.agreedTotalMillimes} />
              </dd>
            </div>
            <div className="flex-1">
              <dt className="text-xs text-muted">{t("waiting.now")}</dt>
              <dd className="font-semibold" data-testid="price-now">
                {price ? <Money millimes={price.totalMillimes} /> : "…"}
              </dd>
            </div>
          </dl>
          {price ? (
            <ChangedFees before={item.agreedFees} after={price.api?.announcedFees ?? MOCK_FEES} />
          ) : null}
          <DriverCalls />
          <hr className="border-line" />
          <DayPrice quote={quote} inApp={inApp} />
          <ChangedPrice quote={quote} />
          <p className="text-sm">{t("waiting.next")}</p>
          {onDelivery && price ? (
            <Checkbox
              id={freightId}
              checked={freight}
              disabled={busy || lost !== null}
              error={freightMissing ? errorsT("freightPayerRequired") : undefined}
              onChange={(event) => {
                setFreightFor(event.target.checked ? freightTerms : null);
                setFreightMissing(false);
              }}
              label={review.rich("freight.accept", {
                freight: () => <Money millimes={price.totalMillimes} />,
                fee: () => <FeeText millimes={returnFee} freeWhenZero />,
              })}
            />
          ) : null}
        </div>
      ) : null}

      {problem ? (
        <Alert tone={problem === "requote" ? "warning" : "error"} role="alert">
          {problem === "requote"
            ? t("new.requoted")
            : problem === "failed"
              ? t("list.actionFailed")
              : refusalText(problem)}
        </Alert>
      ) : null}
      {lost ? (
        <Alert tone="warning" role="alert">
          {t("waiting.lost")}
        </Alert>
      ) : null}

      <div className="flex flex-wrap gap-2 max-sm:flex-col">
        {copy ? (
          <Button
            size={size}
            aria-disabled={busy || (!lost && (!price || quote.changedFrom !== null)) || undefined}
            onClick={() => void order()}
          >
            {busy ? t("waiting.ordering") : lost ? t("waiting.retry") : t("waiting.order")}
          </Button>
        ) : answerable(waiting.reason) ? (
          <Button
            size={size}
            className={long}
            aria-disabled={opening || undefined}
            onClick={() => void open()}
          >
            {t("waiting.see")}
          </Button>
        ) : null}
        <Button
          variant="secondary"
          size={size}
          className={long}
          aria-disabled={skipping || busy || undefined}
          onClick={() => {
            if (!busyRef.current) onSkip();
          }}
        >
          {t("waiting.skip")}
        </Button>
      </div>
    </section>
  );
}
