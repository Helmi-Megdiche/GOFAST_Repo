"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Checkbox, cn, Icon, Ltr, RadioCard } from "@fastgo/ui";
import { formatPhone, isQuoteValid, type PaymentCode } from "@fastgo/domain";
import { useLoader } from "@/components/account/use-loader";
import { useSignInRedirect } from "@/components/account/use-sign-in-redirect";
import { Money } from "@/components/money";
import { FeeText } from "@/components/order/fee-list";
import { useNow } from "@/components/order/use-now";
import { Link, useRouter } from "@/i18n/navigation";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { NetworkError, ServerError } from "@/lib/api/errors";
import { recurringPort } from "@/lib/data";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import type { OrderCopyView, RecurringCreateInput, RepeatSource } from "@/lib/data/ports";
import { canPayOnAccount, getSession, sessionOwner } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import { FINAL_ORDER_STATES } from "@/lib/data/states";
import { now } from "@/lib/order/clock";
import {
  firstPickup,
  pickupWindows,
  refusalKey,
  type PickupWindow,
} from "@/lib/order/recurring-orders";
import { ChangedPrice, DayAt, DayPrice, DriverCalls, WindowText } from "./parts";
import { MOCK_FEES, useDayQuote } from "./use-day-quote";

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

/** CMD-11: repeat a finished order on chosen weekdays, at the price of its first day (R205). */
export function RecurringNew({ space, inApp = false }: { space: OrderSpace; inApp?: boolean }) {
  const t = useTranslations("recurring.new");
  const listT = useTranslations("recurring.list");
  const { base } = ORDER_SPACES[space];
  const code = useSearchParams().get("commande") ?? "";
  const { state, reload } = useLoader(
    (session) => recurringPort().getSource(session, code),
    `recurring-source:${code}`,
  );

  const found =
    state.status === "ready" && state.data.status === "found" ? state.data.source : null;
  const repeatable =
    found &&
    FINAL_ORDER_STATES.includes(found.status) &&
    found.copy.service !== "scheduled" &&
    ![found.copy.sender.name, found.copy.recipient.name].includes(CLOSED_ACCOUNT_NAME)
      ? found
      : null;

  return (
    <div className="flex flex-col gap-4">
      {inApp ? null : (
        <Link
          href={found ? `${base}/${code}` : base}
          className="flex items-center gap-1.5 self-start text-sm font-semibold text-orange-dark"
        >
          <Icon name="al" size="sm" />
          {found ? t("back") : listT("back")}
        </Link>
      )}
      {state.status === "loading" ? (
        <p aria-busy="true" className="text-muted">
          {t("loading")}
        </p>
      ) : state.status === "error" ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {t("loadError")}
            <Button variant="secondary" size="sm" onClick={reload}>
              {t("retry")}
            </Button>
          </span>
        </Alert>
      ) : repeatable ? (
        <Form source={repeatable} space={space} code={code} inApp={inApp} />
      ) : (
        <Alert tone="info">{t("cannot")}</Alert>
      )}
    </div>
  );
}

type Errors = {
  days?: boolean;
  time?: boolean;
  payment?: boolean;
  freight?: boolean;
  terms?: boolean;
};

function Form({
  source,
  space,
  code,
  inApp,
}: {
  source: RepeatSource;
  space: OrderSpace;
  code: string;
  inApp: boolean;
}) {
  const t = useTranslations("recurring");
  const review = useTranslations("order.review");
  const errorsT = useTranslations("forms.errors");
  const priceT = useTranslations("order.price");
  const router = useRouter();
  const signInAgain = useSignInRedirect();
  const { base } = ORDER_SPACES[space];
  const current = useNow();
  useSession();
  const session = getSession();
  const payments: PaymentCode[] = canPayOnAccount(session)
    ? ["cashPickup", "cashDelivery", "account"]
    : ["cashPickup", "cashDelivery"];

  const [weekdays, setWeekdays] = useState<number[]>([]);
  const [slot, setSlot] = useState<PickupWindow | null>(null);
  const [payment, setPayment] = useState<PaymentCode | null>(null);
  /** R607: the freight and return fee that were accepted; either one moving needs a new tick. */
  const [freightFor, setFreightFor] = useState<string | null>(null);
  const [terms, setTerms] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  /** R202: a send with no answer, sent again as it was, with its key. The form is locked meanwhile. */
  const [lost, setLost] = useState<{ input: RecurringCreateInput; key: string } | null>(null);
  const busyRef = useRef(false);
  const focusOn = useRef<string | null>(null);
  useEffect(() => {
    if (!focusOn.current) return;
    document.getElementById(focusOn.current)?.focus();
    focusOn.current = null;
  });

  const first = firstPickup(weekdays, slot, current);
  const quote = useDayQuote(source.copy, first?.startAt ?? null);
  const price = quote.quote;
  const fees = price?.api?.announcedFees ?? MOCK_FEES;
  const freightTerms = price ? `${price.totalMillimes}:${fees.returnFeeMillimes}` : null;
  const freight = freightTerms !== null && freightFor === freightTerms;
  const locked = busy || lost !== null;

  function edit(days: number[], window: PickupWindow | null) {
    quote.reset(firstPickup(days, window, current)?.startAt ?? null);
    setRefusal(null);
    setErrors({});
  }

  async function send(input: RecurringCreateInput, key: string) {
    const asked = getSession();
    if (!asked) return;
    busyRef.current = true;
    setBusy(true);
    setRefusal(null);
    try {
      const result = await recurringPort().create(asked, input, key);
      if (sessionOwner() !== asked.userId) return;
      setLost(null);
      if (result.status === "ok") {
        router.push({ pathname: `${base}/recurrentes`, query: { activee: "1" } });
        return; // busy until the list replaces this screen: a second tap sends nothing
      }
      if (result.status === "requote") {
        quote.requote();
        setRefusal("requote");
      } else setRefusal(result.status === "refused" ? result.reason : "unknown");
    } catch (error) {
      if (signInAgain(error)) return;
      if (!(error instanceof NetworkError || error instanceof ServerError)) throw error;
      setLost({ input, key });
    }
    busyRef.current = false;
    setBusy(false);
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current) return;
    if (lost) return void send(lost.input, lost.key);
    const found: Errors = {
      days: weekdays.length === 0,
      time: !slot,
      payment: !payment || !payments.includes(payment),
      freight: payment === "cashDelivery" && price !== null && !freight,
      terms: !terms,
    };
    setErrors(found);
    const target = found.days
      ? "recurring-day-1"
      : found.time
        ? "recurring-window-0"
        : found.payment
          ? "recurring-payment-cashPickup"
          : found.freight
            ? "recurring-freight"
            : found.terms
              ? "recurring-terms"
              : null;
    if (target) {
      focusOn.current = target;
      return;
    }
    if (!price || !slot || !payment || quote.changedFrom !== null) return;
    // R205: a price past its validity is asked again, and seen, before a yes.
    if (!isQuoteValid(price, now())) {
      quote.requote();
      setRefusal("requote");
      return;
    }
    void send(
      {
        sourceOrderId: source.orderId,
        weekdays: [...weekdays].sort((a, b) => a - b),
        pickupStart: slot.start,
        pickupEnd: slot.end,
        paymentMode: payment,
        freightPayerAccepted: payment === "cashDelivery" && freight,
        quoteId: price.id,
        acceptedTotalMillimes: price.totalMillimes,
      },
      crypto.randomUUID(),
    );
  }

  const error = (id: string, message: string) => (
    <p id={id} className="flex items-center gap-1.5 text-2xs font-medium text-danger">
      <Icon name="warn" size="sm" />
      <span>{message}</span>
    </p>
  );

  return (
    <form
      noValidate
      onSubmit={onSubmit}
      className={cn("grid items-start gap-6", !inApp && "md:grid-cols-[minmax(0,1fr)_340px]")}
    >
      <div className="flex min-w-0 flex-col gap-6">
        <Summary copy={source.copy} code={code} />

        <fieldset
          disabled={locked}
          className="flex flex-col gap-2"
          aria-describedby={errors.days ? "recurring-days-error" : undefined}
        >
          <legend className="pb-2 text-h4">{t("new.days")}</legend>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {WEEKDAYS.map((day) => (
              <label
                key={day}
                className="flex min-h-12 cursor-pointer items-center gap-2.5 rounded-lg border-[1.5px] border-line bg-surface px-3 text-sm font-medium has-checked:border-orange has-checked:bg-orange-tint has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-orange-dark has-disabled:cursor-not-allowed has-disabled:opacity-60"
              >
                <input
                  id={`recurring-day-${day}`}
                  type="checkbox"
                  className="size-[18px] shrink-0 cursor-pointer accent-orange"
                  checked={weekdays.includes(day)}
                  onChange={(event) => {
                    const days = event.target.checked
                      ? [...weekdays, day]
                      : weekdays.filter((d) => d !== day);
                    edit(days, slot);
                    setWeekdays(days);
                  }}
                />
                {t(`weekdays.${day}`)}
              </label>
            ))}
          </div>
          {errors.days ? error("recurring-days-error", t("new.daysRequired")) : null}
        </fieldset>

        <fieldset
          disabled={locked}
          className="flex flex-col gap-2"
          aria-describedby={errors.time ? "recurring-time-error" : undefined}
        >
          <legend className="pb-2 text-h4">{t("new.time")}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {pickupWindows().map((option, index) => (
              <RadioCard
                key={option.start}
                id={`recurring-window-${index}`}
                name="recurring-window"
                checked={slot?.start === option.start}
                onChange={() => {
                  edit(weekdays, option);
                  setSlot(option);
                }}
                title={<WindowText {...option} />}
              />
            ))}
          </div>
          {errors.time ? error("recurring-time-error", t("new.timeRequired")) : null}
        </fieldset>

        <fieldset
          disabled={locked}
          className="flex flex-col gap-2"
          aria-describedby={errors.payment ? "recurring-payment-error" : undefined}
        >
          <legend className="pb-2 text-h4">{review("paymentLegend")}</legend>
          {payments.map((option) => (
            <RadioCard
              key={option}
              id={`recurring-payment-${option}`}
              name="recurring-payment"
              checked={payment === option}
              onChange={() => {
                setPayment(option);
                setFreightFor(null);
                setRefusal(null);
                setErrors((e) => ({ ...e, payment: false, freight: false }));
              }}
              title={review(`payments.${option}.title`)}
              description={review(`payments.${option}.text`)}
            />
          ))}
          {errors.payment ? error("recurring-payment-error", errorsT("paymentRequired")) : null}
        </fieldset>
      </div>

      <Card
        as="aside"
        aria-labelledby="recurring-price"
        className={cn("flex min-w-0 flex-col gap-4", !inApp && "md:sticky md:top-4")}
      >
        <h2 id="recurring-price" className="text-h4">
          {priceT("detail")}
        </h2>
        {first ? (
          <>
            <p className="text-sm" data-testid="first-pickup">
              {t.rich("new.firstPickup", { day: () => <DayAt startAt={first.startAt} /> })}
            </p>
            <DayPrice quote={quote} inApp={inApp} />
            <ChangedPrice quote={quote} />
          </>
        ) : (
          <p className="text-sm text-muted">{t("new.choose")}</p>
        )}

        <div className="flex flex-col gap-1.5 rounded-lg bg-page p-3 text-sm">
          <h3 className="font-semibold">{t("new.howTitle")}</h3>
          <ul className="flex list-disc flex-col gap-1 ps-5">
            <li>{t("new.how1")}</li>
            <li>{t("new.how2")}</li>
            <li>{t("new.how3")}</li>
            <li>{t("new.how4")}</li>
          </ul>
        </div>

        {payment === "cashDelivery" && price ? (
          <Checkbox
            id="recurring-freight"
            checked={freight}
            disabled={locked}
            error={errors.freight ? errorsT("freightPayerRequired") : undefined}
            onChange={(event) => {
              setFreightFor(event.target.checked ? freightTerms : null);
              setErrors((e) => ({ ...e, freight: false }));
            }}
            label={review.rich("freight.accept", {
              freight: () => <Money millimes={price.totalMillimes} />,
              fee: () => <FeeText millimes={fees.returnFeeMillimes ?? 0} freeWhenZero />,
            })}
          />
        ) : null}
        <Checkbox
          id="recurring-terms"
          checked={terms}
          disabled={locked}
          error={errors.terms ? errorsT("termsRequired") : undefined}
          onChange={(event) => {
            setTerms(event.target.checked);
            setErrors((e) => ({ ...e, terms: false }));
          }}
          label={review.rich("terms", {
            link: (chunks) => (
              <Link
                href="/legal/cgv"
                target="_blank"
                className="font-semibold text-orange-dark underline"
              >
                {chunks}
              </Link>
            ),
          })}
        />

        {refusal ? (
          <Alert tone={refusal === "requote" ? "warning" : "error"}>
            {refusal === "requote" ? t("new.requoted") : t(`refusals.${refusalKey(refusal)}`)}
            {refusal === "alreadyActive" ? (
              <>
                {" "}
                <Link href={`${base}/recurrentes`} className="font-semibold underline">
                  {t("new.seeList")}
                </Link>
              </>
            ) : null}
          </Alert>
        ) : null}
        {lost ? (
          <Alert tone="warning">
            <span className="flex flex-col gap-1">
              <b>{t("new.lostTitle")}</b>
              <span>{t("new.lostText")}</span>
            </span>
          </Alert>
        ) : null}

        <Button
          type="submit"
          size="lg"
          fullWidth
          aria-disabled={busy || (!lost && quote.changedFrom !== null) || undefined}
        >
          {busy ? t("new.activating") : lost ? t("new.retry") : t("new.activate")}
        </Button>
      </Card>
    </form>
  );
}

function Summary({ copy, code }: { copy: OrderCopyView; code: string }) {
  const t = useTranslations("recurring.new");
  const review = useTranslations("order.review");
  const address = useTranslations("order.address");
  const offers = useTranslations("offers");
  const decimal = useLocale() === "fr" ? "," : ".";
  const { parcel, sender, recipient } = copy;
  const cod = parcel.codMillimes
    .map((millimes, index) => ({ millimes, n: index + 1 }))
    .filter((line) => line.millimes > 0);
  // A pin stores no text: its label is shown.
  const text = (value: string) => value || address("pinText");
  const row = (term: string, value: ReactNode) => (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{term}</dt>
      <dd className="break-words">{value}</dd>
    </div>
  );
  return (
    <Card as="section" aria-labelledby="recurring-summary" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="recurring-summary" className="text-h4">
          {t("summary")}
        </h2>
        <Ltr mono className="text-sm text-muted">
          {code}
        </Ltr>
      </div>
      <dl className="grid gap-4 text-sm sm:grid-cols-2">
        {row(
          t("recipient"),
          <>
            <bdi>{recipient.name}</bdi> · <Ltr>{formatPhone(recipient.phone)}</Ltr>
          </>,
        )}
        {row(t("offer"), offers(`${copy.service}.name`))}
        {row(t("pickup"), <bdi>{text(sender.address.text)}</bdi>)}
        {row(t("dropoff"), <bdi>{text(recipient.address.text)}</bdi>)}
        {row(
          t("parcels"),
          review.rich("parcelSummary", {
            w: (chunks) => <span dir="ltr">{chunks}</span>,
            count: parcel.weightsG.length,
            type: parcel.type,
            weight: parcel.weightsG.map((g) => String(g / 1000).replace(".", decimal)).join(" + "),
            packaging: parcel.packaging ? "yes" : "no",
            fragile: parcel.fragile ? "yes" : "no",
          }),
        )}
        {cod.length > 0
          ? row(
              t("cod"),
              <span className="flex flex-col" data-testid="recurring-cod">
                {cod.map((line) => (
                  <span key={line.n}>
                    {t.rich("codLine", {
                      n: line.n,
                      amount: () => <Money millimes={line.millimes} />,
                    })}
                  </span>
                ))}
                <b>{t("codSame")}</b>
              </span>,
            )
          : null}
      </dl>
      <DriverCalls />
    </Card>
  );
}
