"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Card, Checkbox, cn, RadioCard } from "@fastgo/ui";
import { AccountExists } from "@/components/auth/code-verification";
import { Money } from "@/components/money";
import { Link, useRouter } from "@/i18n/navigation";
import { signInUrl } from "@/lib/api/unauthorized";
import { orderAccountPort } from "@/lib/data";
import { getQuote } from "@/lib/data/pricing";
import { ContractNotice } from "@/components/pro/contract-notice";
import { canPayOnAccount, getSession, whoAsked } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import { now } from "@/lib/order/clock";
import { exampleAvailableSlots } from "@/lib/order/example-data";
import {
  NEW_ATTEMPT_FEE_MILLIMES,
  RETURN_FEE_MILLIMES,
  FAILED_PICKUP_FEE_MILLIMES,
  type PaymentCode,
  isQuoteValid,
  msLeft,
  isSlotInFuture,
} from "@fastgo/domain";
import { loadDraft, type OrderDraft } from "@/lib/order/draft";
import { handOffUnconfirmed, totalLabel, withZoneRefusal } from "@/lib/order/funnel";
import { quoteDesk } from "@/lib/order/quotes";
import { parseCount } from "@/lib/order/schemas";
import {
  draftPhoneProven,
  draftProof,
  priceInputOf,
  quoteAskOf,
  STEP_PATHS,
  withNewQuote,
  withoutRefusedPromo,
  type StepId,
} from "@/lib/order/steps";
import {
  clearRefusal,
  handOffRefusal,
  peekRefusal,
  resolveLostSubmit,
  submitOrder,
} from "@/lib/order/submit";
import { quoteMinutes } from "@/lib/order/quote-minutes";
import { StepBusy } from "./busy";
import { PriceLines, TotalAmount } from "./price-aside";
import { PromoNotice } from "./promo-code";
import { useSlotLabel } from "./slot-label";
import { StepActions, useAppChrome } from "./step-chrome";
import { markStepChange } from "./step-heading";
import { FeeList, FeeText } from "./fee-list";
import { termsOf, useCatalog } from "./use-catalog";
import { useNow } from "./use-now";
import { useOrderStep } from "./use-order-step";
import { usePhoneState } from "./use-phone-state";
import { useReturnBalance } from "./use-return-balance";

/** W15: check everything, choose how to pay, accept the CGV, validate (CMD-04, CMD-05). */
export function ReviewStep({ heading }: { heading: ReactNode }) {
  const step = useOrderStep("review");
  const app = useAppChrome();
  return (
    <div className={app ? "flex flex-1 flex-col gap-4" : "flex flex-col gap-4"}>
      {app ? null : heading}
      {step.draft ? (
        <Review draft={step.draft} save={step.save} goTo={step.goTo} reload={step.reload} />
      ) : (
        <StepBusy />
      )}
    </div>
  );
}

type Problem =
  | { kind: "error"; code: string }
  /** `cause`: an answer came back (api), so it is not called a network cut. */
  | { kind: "lost"; cause?: "server" | "limited" }
  | { kind: "unavailable" }
  /** Api: no price could be had. No amount is shown. `limited`: too many quotes asked. */
  | { kind: "quoteFailed"; limited?: boolean }
  | null;

function Review({
  draft,
  save,
  goTo,
  reload,
}: { draft: OrderDraft } & Pick<ReturnType<typeof useOrderStep>, "save" | "goTo" | "reload">) {
  const t = useTranslations("order.review");
  const locale = useLocale() as Locale;
  const price = useTranslations("order.price");
  const o = useTranslations("offers");
  const addressT = useTranslations("order.address");
  const p = useTranslations("placeholders");
  const formErrors = useTranslations("forms.errors");
  const authNotices = useTranslations("auth.notices");
  const serviceT = useTranslations("order.service");
  const app = useAppChrome();
  const apiErrors = useTranslations("apiErrors");
  const { api, catalog, reload: reloadCatalog } = useCatalog();
  const servicesT = useTranslations("services");
  const router = useRouter();
  const slotLabel = useSlotLabel();
  const current = useNow();
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  // A refusal handed over by the code step (W20) is shown here, once.
  const [problem, setProblem] = useState<Problem>(() => {
    if (draft.pendingSubmit) return { kind: "lost", cause: draft.pendingSubmit.cause };
    const refusal = peekRefusal();
    if (refusal === "unavailable") return { kind: "unavailable" };
    // CMD-10: a refused code is told by its own notice, kept in the draft.
    return refusal && refusal !== "promoInvalid" ? { kind: "error", code: refusal } : null;
  });
  useEffect(() => clearRefusal(), []);
  const [fieldErrors, setFieldErrors] = useState<{
    payment?: string;
    terms?: string;
    freight?: string;
  }>({});
  // Moved once the new errors (or the accepted price) are on screen, so they are read with the control.
  const [focusTarget, setFocusTarget] = useState<{ selector: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    if (!focusTarget) return;
    const target = document.querySelector<HTMLElement>(focusTarget.selector);
    target?.focus();
    // In the app the bottom bar covers the page: the control and its error are brought above it.
    // A control of the bar itself (terms, "Valider") moves nothing.
    if (app && target && !target.closest("[data-app-bar]"))
      (target.closest("fieldset") ?? target).scrollIntoView({ block: "center" });
  }, [focusTarget, app]);
  const recalculating = useRef(false);

  // Drawn again when the copy changes (its contract is read on the way in, see `suspended()`).
  useSession();
  const session = getSession();
  const allowAccount = canPayOnAccount(session);
  // R605: what the account owes for returned parcels, shown before it blocks the order. Asked again
  // when the server refuses for it, so the warning is there to say why.
  const [balanceAsked, setBalanceAsked] = useState(0);
  const returnBalance = useReturnBalance(balanceAsked) ?? 0;
  // For the SMS note only: the click asks again.
  const proven = draftPhoneProven(draft);
  const phoneState = usePhoneState(proven ? null : draft.sender.phone);
  // "Compte client" chosen before a sign-out (or by another account) is not offered any more.
  const accountRefused = draft.payment === "account" && !allowAccount;
  useEffect(() => {
    if (accountRefused) save((latest) => ({ ...latest, payment: null }));
  }, [accountRefused, save]);
  const payments: PaymentCode[] = allowAccount
    ? ["cashPickup", "cashDelivery", "account"]
    : ["cashPickup", "cashDelivery"];
  const quote = draft.quote;
  const accepted = quote != null && draft.acceptedQuoteId === quote.id;
  const locked = problem?.kind === "lost" || busy;
  const proof = draftProof(draft);

  // Api: a new quote of the same order, never posted before the customer accepts it.
  async function requote(): Promise<boolean> {
    // The saved draft: a refused order has just changed it (CMD-10: its code is off).
    const ask = quoteAskOf(loadDraft() ?? draft);
    if (!ask || recalculating.current) return false;
    recalculating.current = true;
    setProblem((shown) => (shown?.kind === "quoteFailed" ? null : shown));
    let answer = await quoteDesk.ask(ask);
    // CMD-10: the code is refused now: told, and priced without it, to be accepted (R205).
    if (answer?.status === "promoRefused" || answer?.status === "promoLimited") {
      const { status } = answer;
      save((latest) => withoutRefusedPromo(latest, status));
      answer = await quoteDesk.ask({ ...ask, promoCode: null });
    }
    recalculating.current = false;
    // The catalog may have been dropped with the refused quote: it is read again.
    reloadCatalog();
    setAnnouncement("");
    if (!answer) return false;
    if (answer.status === "ok") {
      save((latest) => withNewQuote(latest, answer.quote));
      return true;
    }
    if (answer.status === "zoneRefused") {
      save((latest) => withZoneRefusal(latest, answer.sides));
      const side = answer.sides.departure ? "sender" : "recipient";
      if (Object.values(answer.sides).includes("outOfZone")) goTo("outOfZone");
      else {
        handOffUnconfirmed(side);
        goTo(side);
      }
    } else if (answer.status === "unavailable" || answer.status === "limited") {
      setProblem({ kind: "quoteFailed", limited: answer.status === "limited" });
    } else {
      // An option or the parcels can no longer be priced: W14 says which.
      goTo("service");
    }
    return false;
  }

  // R205: at expiry, recalculate and ask the customer to validate the new price. The input is
  // rebuilt from the draft: a stale quote input would be refused again and again.
  async function recalculate(): Promise<boolean> {
    if (api) return requote();
    const input = priceInputOf(draft);
    if (!input || recalculating.current) return false;
    recalculating.current = true;
    const result = await getQuote(
      input,
      draft.sender.address.zone,
      draft.recipient.address.zone,
      now(),
    );
    recalculating.current = false;
    setAnnouncement("");
    if (result.status !== "ok") {
      goTo("outOfZone");
      return false;
    }
    save((latest) => withNewQuote(latest, result.quote));
    return true;
  }

  const left = quote ? msLeft(quote, current) : 0;
  // Api: an expired price is not shown, so it is asked again even if it was never accepted.
  const expired = quote != null && (accepted || quote.api != null) && left === 0;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a new price, asked once per expiry
    if (expired && !locked) void recalculate();
    // recalculate reads the latest draft through save(); run it once per expiry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expired, locked]);

  async function onValidate() {
    if (busyRef.current || locked) return; // double click: one order attempt at a time (R202)
    const errors: { payment?: string; terms?: string; freight?: string } = {};
    if (!draft.payment || accountRefused) errors.payment = "paymentRequired";
    // R607: paying on delivery means accepting that the freight and the return are the sender's if refused.
    if (draft.payment === "cashDelivery" && draft.freightPayerAccepted !== true)
      errors.freight = "freightPayerRequired";
    if (!draft.termsAccepted) errors.terms = "termsRequired";
    setFieldErrors(errors);
    if (errors.payment || errors.freight || errors.terms) {
      setFocusTarget({
        selector: errors.payment
          ? `#payment-${payments[0]}`
          : errors.freight
            ? "#order-freight"
            : "#order-terms",
      });
      return;
    }
    if (!isQuoteValid(quote, now())) {
      await recalculate();
      return;
    }
    if (!accepted) {
      setProblem({ kind: "error", code: "quoteNotAccepted" });
      return;
    }
    if (!isSlotInFuture(draft.sender.slot, now())) {
      setProblem({ kind: "error", code: "slotPast" });
      return;
    }
    // CMD-03: without a verified phone, the code step comes first.
    if (!draftPhoneProven(draft)) {
      busyRef.current = true; // before the await: a second click sends nothing
      setBusy(true);
      setProblem(null);
      const left = whoAsked();
      const state = await orderAccountPort().phoneState(draft.sender.phone);
      busyRef.current = false;
      setBusy(false);
      if (left()) return;
      if (state === "signedOut") return goToSignIn();
      if (state === "unavailable") return setProblem({ kind: "unavailable" });
      if (state === "needsCode") return goTo("code");
    }
    await send();
  }

  // The server wants a (new) proof: the code step is told, so it asks even for a verified phone.
  function askForCode() {
    handOffRefusal("phoneNotVerified");
    goTo("code");
  }

  // After sign-in the customer comes back here (same-site path only).
  function goToSignIn() {
    window.location.assign(signInUrl(locale, window.location.pathname));
  }

  async function send() {
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    const result = await submitOrder(draft);
    busyRef.current = false;
    setBusy(false);
    if (result.status === "left") return;
    if (result.status === "created") {
      markStepChange();
      router.push(`/commander/confirmation?n=${result.code}`);
    } else if (result.status === "lost") {
      setProblem({ kind: "lost", cause: result.cause });
    } else if (result.status === "signIn") {
      goToSignIn();
    } else if (result.status === "unavailable") {
      setProblem({ kind: "unavailable" });
    } else if (result.status === "refused") {
      // The proof ran out or is missing: submitOrder forgot it, ask for a new one.
      if (result.error === "phoneNotVerified") {
        askForCode();
        return;
      }
      // "It was recalculated" is said only once it was.
      // CMD-10: the saved draft has no code any more; the screen reads it before the new price.
      if (result.error === "promoInvalid") reload();
      if (
        (result.error === "quoteExpired" || result.error === "promoInvalid") &&
        !(await recalculate())
      )
        return;
      if (result.error === "returnFeeDue") setBalanceAsked((n) => n + 1);
      setProblem(result.error === "promoInvalid" ? null : { kind: "error", code: result.error });
    } else if (result.status === "changed") {
      // Another tab changed the order: show what is saved (the step guard may send it to W14).
      setProblem({ kind: "error", code: "draftChanged" });
      reload();
    } else {
      goTo("sender");
    }
  }

  async function onRetry() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const result = await submitOrder(draft);
    busyRef.current = false;
    setBusy(false);
    if (result.status === "left") return;
    if (result.status === "created") {
      markStepChange();
      router.push(`/commander/confirmation?n=${result.code}`);
      return;
    }
    if (result.status === "lost") {
      setProblem({ kind: "lost", cause: result.cause });
      return;
    }
    if (result.status === "signIn") {
      goToSignIn();
      return;
    }
    // Only a refusal can free the key. The account could not be read: the retry stays offered.
    if (result.status === "unavailable") return;
    if (result.status !== "refused") {
      // Another tab settled or changed this order. Unless the saved one still waits for its answer, the
      // retry goes away: the next click passes every check of onValidate (a new price is accepted first).
      reload();
      const waiting = loadDraft()?.pendingSubmit;
      setProblem(
        waiting ? { kind: "lost", cause: waiting.cause } : { kind: "error", code: "draftChanged" },
      );
      return;
    }
    // The answer came back as a refusal: a new key is allowed only once no order exists for the old one.
    const resolved = await resolveLostSubmit(draft);
    if ("code" in resolved) {
      markStepChange();
      router.push(`/commander/confirmation?n=${resolved.code}`);
      return;
    }
    // The verified code ran out while the answer was missing: a new code, then the new key is sent.
    if (result.error === "phoneNotVerified") {
      askForCode();
      return;
    }
    reload(); // the draft now has a new key and no pending answer
    if (result.error === "returnFeeDue") setBalanceAsked((n) => n + 1);
    // A guest's retry after a sign-in: "sign in" is already done, the next click sends as the account.
    const signedInSince = result.error === "accountExists" && getSession() !== null;
    const told = signedInSince || result.error === "promoInvalid";
    setProblem(told ? null : { kind: "error", code: result.error });
  }

  const editLink = (target: StepId, section: string) =>
    locked ? null : (
      <Link
        href={STEP_PATHS[target]}
        onClick={() => markStepChange()}
        // Starts with the visible "Modifier" (label in name), then says which section.
        aria-label={t("editSection", { section })}
        className={
          app
            ? "inline-flex min-h-12 items-center text-sm font-semibold text-orange-dark"
            : "text-sm font-semibold text-orange-dark"
        }
      >
        {t("edit")}
      </Link>
    );

  // A pin stores no text: its label is shown in the current language (final review I3).
  const addressText = (address: OrderDraft["sender"]["address"]) =>
    address.pin && address.text === "" ? addressT("pinText") : address.text;
  // CMD-02: said under an address whose pin is sent with it.
  const pinNote = (address: OrderDraft["sender"]["address"]) =>
    api && address.pin ? <dd className="text-xs text-muted">{addressT("pinText")}</dd> : null;
  const count = parseCount(draft.parcel.count) ?? 1;
  // W15: the service and its delay, from the settings; the name alone while they are not known.
  const service = draft.service.code;
  const times = termsOf({ api, catalog });
  const hours = times?.promiseExpressHours;
  const days = times?.promiseStandardDays;
  const serviceLine = !service
    ? null
    : service === "express"
      ? hours != null
        ? t("serviceLines.express", { service: o("express.name"), hours })
        : o("express.name")
      : service === "standard"
        ? days != null
          ? t("serviceLines.standard", { service: o("standard.name"), days })
          : o("standard.name")
        : draft.service.slot
          ? t("serviceLines.scheduled", {
              service: o("scheduled.name"),
              slot: slotLabel(draft.service.slot),
            })
          : o("scheduled.name");
  // Api: a price past its validity is no price. Nothing of it is shown while the new one is asked.
  const shownQuote = quote && (!quote.api || isQuoteValid(quote, current)) ? quote : null;
  // Api: the fees are those the shown quote announces (R504, R505), never the catalog's: the order
  // keeps them. With no quote on screen, no fee is drawn.
  const fees = api
    ? shownQuote?.api?.announcedFees
    : {
        retryFeeMillimes: NEW_ATTEMPT_FEE_MILLIMES,
        returnFeeMillimes: RETURN_FEE_MILLIMES,
        travelFeeMillimes: FAILED_PICKUP_FEE_MILLIMES,
      };
  const minutesLeft = Math.ceil(left / 60_000);
  const clock = `${String(Math.floor(left / 60_000)).padStart(2, "0")}:${String(Math.floor((left % 60_000) / 1000)).padStart(2, "0")}`;

  const deliveryAndPayment = (
    <>
      <Card className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-h4">{t("delivery")}</h2>
          {editLink("sender", t("delivery"))}
        </div>
        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs text-muted">{t("pickup")}</dt>
            <dd>
              {t("person", {
                name: draft.sender.name,
                address: addressText(draft.sender.address),
              })}
            </dd>
            {pinNote(draft.sender.address)}
            <dd className="text-muted">
              {draft.sender.slot ? slotLabel(draft.sender.slot) : null}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted">{t("dropoff")}</dt>
            <dd>
              {t("person", {
                name: draft.recipient.name,
                address: addressText(draft.recipient.address),
              })}
            </dd>
            {pinNote(draft.recipient.address)}
            <dd className="text-muted">{serviceLine}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">{t("parcel")}</dt>
            <dd>
              {t.rich("parcelSummary", {
                w: (chunks) => <span dir="ltr">{chunks}</span>,
                count,
                type: draft.parcel.type ?? "none",
                weight: draft.parcel.weights.slice(0, count).join(" + "),
                packaging: draft.parcel.packaging ? "yes" : "no",
                fragile: draft.parcel.fragile ? "yes" : "no",
              })}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted">{t("proof")}</dt>
            <dd>{t(`proofs.${proof.rule}`)}</dd>
          </div>
        </dl>
      </Card>

      {session?.kind === "merchant" && !allowAccount ? (
        <ContractNotice title={t("contractPending.title")}>
          {t("contractPending.text")}
        </ContractNotice>
      ) : null}

      <fieldset
        className="flex flex-col gap-2"
        disabled={locked}
        aria-describedby={fieldErrors.payment ? "payment-error" : undefined}
      >
        <legend className="text-h4 pb-2">{t("paymentLegend")}</legend>
        {payments.map((code) => (
          <RadioCard
            key={code}
            id={`payment-${code}`}
            name="payment"
            value={code}
            checked={!accountRefused && draft.payment === code}
            onChange={() => {
              setFieldErrors((errors) => ({ ...errors, payment: undefined, freight: undefined }));
              // Each way of paying is accepted on its own: a box ticked for port dû does not carry over.
              save((latest) => ({ ...latest, payment: code, freightPayerAccepted: false }));
            }}
            title={t(`payments.${code}.title`)}
            description={t(`payments.${code}.text`)}
          />
        ))}
        {fieldErrors.payment ? (
          <p id="payment-error" className="text-2xs font-medium text-danger">
            {formErrors(fieldErrors.payment as "paymentRequired")}
          </p>
        ) : null}
      </fieldset>

      {draft.payment === "cashDelivery" && shownQuote && fees ? (
        <Checkbox
          id="order-freight"
          checked={draft.freightPayerAccepted === true}
          disabled={locked}
          error={
            fieldErrors.freight
              ? formErrors(fieldErrors.freight as "freightPayerRequired")
              : undefined
          }
          onChange={(event) => {
            const checked = event.target.checked;
            setFieldErrors((errors) => ({ ...errors, freight: undefined }));
            save((latest) => ({ ...latest, freightPayerAccepted: checked }));
          }}
          label={t.rich("freight.accept", {
            freight: () => <Money millimes={shownQuote.totalMillimes} />,
            fee: () => <FeeText millimes={fees.returnFeeMillimes} freeWhenZero />,
          })}
        />
      ) : null}

      {/* It arrives after the page: the region is there first, so a screen reader says it. */}
      <div aria-live="polite" className="empty:sr-only">
        {returnBalance > 0 ? (
          <Alert tone="warning">
            <div className="flex flex-col gap-1">
              <b>{t("returnBalance.title")}</b>
              <span>
                {t.rich("returnBalance.text", {
                  amount: () => <Money millimes={returnBalance} />,
                })}
              </span>
            </div>
          </Alert>
        ) : null}
      </div>

      <Card as="section" aria-labelledby="attempts-title" className="flex flex-col gap-3">
        <h2 id="attempts-title" className="text-h4">
          {t("attempts.title")}
        </h2>
        {/* The mock shows its return fee as an amount; an API return fee of 0 is "free". */}
        {fees ? <FeeList fees={fees} freeReturn={api} /> : null}
      </Card>
    </>
  );
  const priceHead = (
    <>
      <h2 id="price-detail" className="text-h4">
        {price("detail")}
      </h2>
      {quote && !shownQuote && !locked && problem?.kind !== "quoteFailed" ? (
        <p className="text-sm text-muted" role="status">
          {serviceT("pricing")}
        </p>
      ) : null}
      {problem?.kind === "quoteFailed" ? (
        <Alert tone="error">
          <div className="flex flex-col items-start gap-2">
            <span>
              {problem.limited ? apiErrors("TOO_MANY_ATTEMPTS") : serviceT("quoteFailed")}
            </span>
            <Button variant="secondary" size="sm" onClick={() => void recalculate()}>
              {serviceT("retry")}
            </Button>
          </div>
        </Alert>
      ) : null}
      <PromoNotice notice={draft.promoNotice} />
    </>
  );
  const timer = shownQuote ? (
    <p className="text-2xs text-muted">
      <span role="timer" aria-live="off">
        {price("timeLeft", { time: clock })}
      </span>{" "}
      {shownQuote.api ? null : price("example")}
      {/* Announced at a few thresholds only, not every second. */}
      <span className="sr-only" role="status">
        {minutesLeft === 5 || minutesLeft === 1
          ? price("timeLeftShort", { minutes: minutesLeft })
          : ""}
      </span>
    </p>
  ) : null;
  const newPrice =
    shownQuote && !accepted ? (
      <Alert tone="warning">
        <div className="flex flex-col gap-2">
          <b>{price("expired.title")}</b>
          {!shownQuote.api ? (
            <span>
              {price.rich("expired.text", {
                minutes: quoteMinutes(shownQuote),
                next: () => <Money millimes={shownQuote.totalMillimes} />,
                previous: () =>
                  draft.previousTotalMillimes != null ? (
                    <Money millimes={draft.previousTotalMillimes} />
                  ) : (
                    p("price")
                  ),
              })}
            </span>
          ) : draft.previousTotalMillimes != null &&
            draft.previousTotalMillimes !== shownQuote.totalMillimes ? (
            // Api: the price can change without any expiry: old and new, then a new click.
            <span>
              {price.rich("changed", {
                previous: () => <Money millimes={draft.previousTotalMillimes!} />,
                next: () => <Money millimes={shownQuote.totalMillimes} />,
              })}
            </span>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            className="self-start"
            onClick={() => {
              setProblem(null);
              save((latest) => ({
                ...latest,
                acceptedQuoteId: latest.quote?.id ?? null,
                promoNotice: null,
              }));
              // The alert and its button go away: the focus goes to the next action.
              setAnnouncement(price("expired.accepted"));
              setFocusTarget({ selector: "#order-submit" });
            }}
          >
            {price("expired.accept")}
          </Button>
        </div>
      </Alert>
    ) : null;
  const priceLines = shownQuote ? (
    <>
      <PriceLines quote={shownQuote} serviceName={o(`${shownQuote.input.service}.name`)} />
      <hr className="border-line" />
      <div className={cn("flex items-center justify-between gap-3", app && "flex-wrap")}>
        <span className="font-semibold">{price(totalLabel(shownQuote))}</span>
        <TotalAmount millimes={shownQuote.totalMillimes} app={app !== null} />
      </div>
    </>
  ) : null;
  // FE-03: what the box below is about, once GOFAST has set the list.
  const forbidden = catalog?.forbiddenObjects?.[locale].trim();
  const terms = (
    <>
      {forbidden ? (
        <div
          id="order-forbidden"
          // The app's box sits in the bottom bar: a long list scrolls inside it.
          tabIndex={app ? 0 : undefined}
          className={`text-xs text-muted ${app ? "max-h-24 overflow-y-auto" : ""}`}
        >
          <b className="block text-ink">{servicesT("forbiddenLabel")}</b>
          <span className="block break-words whitespace-pre-line">{forbidden}</span>
        </div>
      ) : null}
      <Checkbox
        id="order-terms"
        aria-describedby={forbidden ? "order-forbidden" : undefined}
        checked={draft.termsAccepted}
        disabled={locked}
        error={fieldErrors.terms ? formErrors(fieldErrors.terms as "termsRequired") : undefined}
        onChange={(event) => {
          const checked = event.target.checked;
          setFieldErrors((errors) => ({ ...errors, terms: undefined }));
          save((latest) => ({ ...latest, termsAccepted: checked }));
        }}
        label={t.rich("terms", {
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
    </>
  );
  const problems = (
    <>
      {problem?.kind !== "error" ? null : problem.code === "accountExists" ? (
        // CMD-03: the same card as on the code step.
        <div role="alert">
          <AccountExists
            fromOrder
            signInHref={`/${locale}/connexion?next=${encodeURIComponent(STEP_PATHS.review)}`}
          />
        </div>
      ) : (
        <Alert tone="error">
          {t(`errors.${problem.code}` as "errors.network")}
          {/* The app asks the slot on step 4, not on step 1. It opens on the next slot when the
              chosen one is past: with it kept, the step guard would send back to step 1. */}
          {app && problem.code === "slotPast" ? (
            <button
              type="button"
              onClick={() => {
                save((latest) => {
                  if (isSlotInFuture(latest.sender.slot, now())) return latest;
                  const slot = exampleAvailableSlots(now())[0] ?? null;
                  return { ...latest, sender: { ...latest.sender, slot } };
                });
                goTo("service");
              }}
              aria-label={t("editSection", { section: t("pickup") })}
              className="flex min-h-12 cursor-pointer items-center font-semibold underline"
            >
              {t("edit")}
            </button>
          ) : null}
        </Alert>
      )}

      {problem?.kind === "unavailable" ? (
        <Alert tone="error">{authNotices("unavailable")}</Alert>
      ) : null}

      {problem?.kind === "lost" ? (
        <Alert tone="warning">
          <div className="flex flex-col gap-2">
            <b>
              {problem.cause === "limited"
                ? apiErrors("TOO_MANY_ATTEMPTS")
                : t(problem.cause === "server" ? "lost.serverTitle" : "lost.title")}
            </b>
            <span>{t("lost.text")}</span>
            <span className="text-2xs">{t("lost.editBlocked")}</span>
          </div>
        </Alert>
      ) : null}
    </>
  );
  const tail = (
    <>
      <p className="sr-only" role="status">
        {announcement}
      </p>
      {!proven && phoneState === "needsCode" ? (
        <p className="text-2xs text-muted">{t("phoneCheckNote")}</p>
      ) : null}
    </>
  );

  // AC10: one column; the alerts that block, the terms box and the button stay in the bar.
  if (app)
    return (
      <div className="flex flex-1 flex-col gap-4">
        {deliveryAndPayment}
        <Card as="section" aria-labelledby="price-detail" className="flex flex-col gap-4">
          {priceHead}
          {priceLines}
          {accepted && shownQuote ? timer : null}
        </Card>
        {tail}
        <StepActions
          id={problem?.kind === "lost" ? undefined : "order-submit"}
          onNext={() => void (problem?.kind === "lost" ? onRetry() : onValidate())}
          disabled={busy || (problem?.kind !== "lost" && !accepted)}
          above={
            <>
              {problems}
              {newPrice}
              {terms}
            </>
          }
        >
          {busy ? (
            t("submitting")
          ) : problem?.kind === "lost" ? (
            t("lost.retry")
          ) : shownQuote && accepted ? (
            <span>
              {t.rich("submitAmount", {
                amount: () => <Money millimes={shownQuote.totalMillimes} />,
              })}
            </span>
          ) : (
            t("submit")
          )}
        </StepActions>
      </div>
    );

  return (
    <div className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_340px]">
      <div className="flex min-w-0 flex-col gap-4">{deliveryAndPayment}</div>

      <Card
        as="aside"
        aria-labelledby="price-detail"
        className="flex flex-col gap-4 md:sticky md:top-4"
      >
        {priceHead}
        {shownQuote ? (
          <>
            {priceLines}
            {accepted ? timer : newPrice}
          </>
        ) : null}

        {terms}
        {problems}
        {problem?.kind === "lost" ? (
          <Button
            size="lg"
            fullWidth
            aria-disabled={busy || undefined}
            onClick={() => void onRetry()}
          >
            {busy ? t("submitting") : t("lost.retry")}
          </Button>
        ) : (
          <Button
            id="order-submit"
            size="lg"
            fullWidth
            aria-disabled={busy || !accepted || undefined}
            onClick={() => void onValidate()}
          >
            {busy ? t("submitting") : t("submit")}
          </Button>
        )}
        {tail}
      </Card>
    </div>
  );
}
