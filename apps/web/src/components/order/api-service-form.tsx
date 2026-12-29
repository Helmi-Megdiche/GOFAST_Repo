"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field, RadioCard, Select } from "@fastgo/ui";
import { isQuoteValid, isSlotInFuture, normalizePromoCode, type ServiceCode } from "@fastgo/domain";
import { Money } from "@/components/money";
import { pricingPort } from "@/lib/data";
import type { QuoteAnswer } from "@/lib/data/ports";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { now } from "@/lib/order/clock";
import type { DraftQuote, OrderDraft } from "@/lib/order/draft";
import { exampleAvailableSlots } from "@/lib/order/example-data";
import { handOffUnconfirmed, serviceCard, withZoneRefusal } from "@/lib/order/funnel";
import { QUOTE_MARGIN_MS, quoteDesk } from "@/lib/order/quotes";
import { quoteAskOf, quoteMatches, withNewQuote, withoutRefusedPromo } from "@/lib/order/steps";
import { PickupSlotField } from "./pickup-slot-field";
import { PromoCodeField, PromoNotice } from "./promo-code";
import { useSlotLabel } from "./slot-label";
import { formClass, StepActions, useAppChrome } from "./step-chrome";
import { useCatalog } from "./use-catalog";
import { useNow } from "./use-now";
import type { useOrderStep } from "./use-order-step";
import { SurchargeNotice } from "./surcharge-notice";

const SERVICES: ServiceCode[] = ["express", "standard", "scheduled"];

/** The quote the draft already holds for this service, when it still stands. */
function heldQuote(draft: OrderDraft, service: ServiceCode): DraftQuote | null {
  if (draft.service.code !== service || !quoteMatches(draft)) return null;
  return draft.quote && isQuoteValid(draft.quote, now() + QUOTE_MARGIN_MS) ? draft.quote : null;
}

/** The customer sees and picks this price: it is the accepted quote (R205 starts here). */
function taken(draft: OrderDraft, service: ServiceCode, quote: DraftQuote): OrderDraft {
  const next = draft.quote?.id === quote.id ? draft : withNewQuote(draft, quote);
  return {
    ...next,
    service: { code: service, slot: service === "scheduled" ? draft.service.slot : null },
    quote,
    acceptedQuoteId: quote.id,
    previousTotalMillimes: null,
    promoNotice: null,
  };
}

export type ServiceFormProps = {
  draft: OrderDraft;
  /** The lowest price on the cards, or null while none is known. */
  onLowest: (millimes: number | null) => void;
} & Pick<ReturnType<typeof useOrderStep>, "save" | "goTo">;

/** W14 on the API (GH-158): one quote per offer that can be priced, and no amount without one. */
export function ApiServiceForm({ draft, save, goTo, onLowest }: ServiceFormProps) {
  const t = useTranslations("order.service");
  const o = useTranslations("offers");
  const p = useTranslations("placeholders");
  const app = useAppChrome();
  const [pickupError, setPickupError] = useState<string | undefined>();
  const message = useErrorMessage();
  const slotLabel = useSlotLabel();
  const promoT = useTranslations("order.promo");
  const apiErrors = useTranslations("apiErrors");
  const [typed, setTyped] = useState("");
  // `blocked`: Continue was pressed with a code that could not be applied.
  const [promoError, setPromoError] = useState<{
    kind: "required" | "invalid" | "limited" | "failed";
    blocked: boolean;
  } | null>(null);
  const [applying, setApplying] = useState(false);
  const applyingRef = useRef(false);
  // Counts the times the step was left: what waits for an answer then goes no further.
  const leftRef = useRef(0);
  useEffect(
    () => () => {
      leftRef.current += 1;
    },
    [],
  );
  const [announcement, setAnnouncement] = useState("");
  // Pickup and delivery slots have no API source yet: the API checks them (422 slotInvalid).
  const slots = useMemo(() => exampleAvailableSlots(now()), []);
  const { catalog, failed, reload } = useCatalog();
  const [answers, setAnswers] = useState<Partial<Record<ServiceCode, QuoteAnswer>>>({});
  const [round, setRound] = useState(0);
  const [error, setError] = useState<string | undefined>();
  const [slotError, setSlotError] = useState<string | undefined>();
  const [focusTarget, setFocusTarget] = useState<{ selector: string } | null>(null);
  useEffect(() => {
    if (focusTarget) document.querySelector<HTMLElement>(focusTarget.selector)?.focus();
  }, [focusTarget]);

  function answered(service: ServiceCode, answer: QuoteAnswer) {
    setAnswers((all) => ({ ...all, [service]: answer }));
    if (answer.status === "ok") {
      // The chosen service was priced again (a weight changed on W13, the price expired). Read in
      // the save: another card may have been picked while this answer was on its way.
      if (draft.service.code)
        save((latest) =>
          latest.service.code === service && !heldQuote(latest, service)
            ? // CMD-10: after a code was taken off, the new price waits to be accepted (W15).
              latest.promoNotice
              ? withNewQuote(latest, answer.quote)
              : taken(latest, service, answer.quote)
            : latest,
        );
    } else if (answer.status === "zoneRefused") {
      save((latest) => withZoneRefusal(latest, answer.sides));
      const step = answer.sides.departure ? "sender" : "recipient";
      if (Object.values(answer.sides).includes("outOfZone")) goTo("outOfZone");
      else {
        handOffUnconfirmed(step);
        goTo(step);
      }
    } else if (answer.status === "promoRefused" || answer.status === "promoLimited") {
      save((latest) => withoutRefusedPromo(latest, answer.status));
      setAnswers({});
      setRound((n) => n + 1);
    } else if (answer.status === "priceUnavailable" && answer.fields.includes("fragile")) {
      pricingPort().forgetCatalog();
      goTo("parcel");
    }
  }

  // One request per offer and key (the quote desk): reopening the step asks nothing again.
  useEffect(() => {
    if (!catalog) return;
    // An address changed since to a zone or a catalog without the chosen service: never priced.
    const code = draft.service.code;
    if (code && serviceCard(draft, code, catalog) !== "quote") {
      save((latest) => ({
        ...latest,
        service: { code: null, slot: null },
        quote: null,
        acceptedQuoteId: null,
      }));
    }
    let active = true;
    const priceable = SERVICES.filter((item) => serviceCard(draft, item, catalog) === "quote");
    async function price(service: ServiceCode) {
      const held = heldQuote(draft, service);
      const ask = quoteAskOf(draft, service);
      const request = held
        ? Promise.resolve<QuoteAnswer>({ status: "ok", quote: held })
        : ask
          ? quoteDesk.ask(ask)
          : Promise.resolve(null);
      const answer = await request;
      if (active && answer) answered(service, answer);
      return answer;
    }
    // CMD-10: with a code one offer is asked first, so a refused code is one wrong try, not three.
    const lead = draft.promoCode
      ? (priceable.find((item) => item === draft.service.code) ?? priceable[0])
      : undefined;
    const others = priceable.filter((item) => item !== lead);
    if (!lead) others.forEach((item) => void price(item));
    else
      void price(lead).then((answer) => {
        if (!active) return;
        if (answer?.status === "promoRefused" || answer?.status === "promoLimited") return;
        others.forEach((item) => void price(item));
      });
    return () => {
      active = false;
    };
    // When the catalog arrives and on "try again": the priced fields do not change on this step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, round]);

  const current = useNow();
  // A price past its validity is no price: the card says it is being asked, and it is.
  const quoteOf = (service: ServiceCode) => {
    const answer = answers[service];
    return answer?.status === "ok" &&
      isQuoteValid(answer.quote, current) &&
      // CMD-10: the cards never mix prices with and without the code.
      (answer.quote.api?.promoCode ?? null) === (draft.promoCode ?? null)
      ? answer.quote
      : null;
  };
  // Known once every offer has answered: a cheaper one may still be on its way.
  const totals = SERVICES.filter(
    (item) => catalog && serviceCard(draft, item, catalog) === "quote",
  ).map((item) => {
    const answer = answers[item];
    if (answer && answer.status !== "ok") return Infinity;
    return quoteOf(item)?.totalMillimes ?? null;
  });
  const cheapest = totals.includes(null) ? Infinity : Math.min(...totals.map(Number));
  const lowest = Number.isFinite(cheapest) ? cheapest : null;
  useEffect(() => onLowest(lowest), [lowest, onLowest]);

  const stale = Object.values(answers).some(
    (answer) => answer.status === "ok" && !isQuoteValid(answer.quote, current),
  );
  useEffect(() => {
    if (!stale) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- new prices, asked once per expiry
    setAnswers({});
    setRound((n) => n + 1);
  }, [stale]);

  function choose(service: ServiceCode) {
    setError(undefined);
    const quote = quoteOf(service);
    if (quote) save((latest) => taken(latest, service, quote));
  }

  /** CMD-10: asks the chosen offer's price with the typed code; the code is kept only if priced. */
  async function apply(blocked = false): Promise<boolean> {
    if (applyingRef.current) return false;
    setPromoError(null);
    setAnnouncement("");
    const wanted = normalizePromoCode(typed);
    if (!wanted) {
      setPromoError({ kind: typed.trim() === "" ? "required" : "invalid", blocked });
      return false;
    }
    const priceable = catalog
      ? SERVICES.filter((item) => serviceCard(draft, item, catalog) === "quote")
      : [];
    const service = priceable.find((item) => item === draft.service.code) ?? priceable[0];
    const ask = service ? quoteAskOf(draft, service) : null;
    if (!service || !ask) {
      setPromoError({ kind: "failed", blocked });
      return false;
    }
    applyingRef.current = true;
    setApplying(true);
    const visit = leftRef.current;
    const request = { ...ask, promoCode: wanted };
    let answer = await quoteDesk.ask(request);
    // The desk dropped it (the price expired, another account): asked once more, else it is said.
    if (!answer && leftRef.current === visit) answer = await quoteDesk.ask(request);
    applyingRef.current = false;
    setApplying(false);
    if (answer?.status !== "ok") {
      setPromoError({
        kind:
          answer?.status === "promoRefused"
            ? "invalid"
            : answer?.status === "promoLimited"
              ? "limited"
              : "failed",
        blocked,
      });
      // An offer still being priced without the code was dropped by this newer ask: ask it again.
      setRound((n) => n + 1);
      return false;
    }
    const quote = answer.quote;
    setTyped("");
    setAnswers({ [service]: answer });
    save((latest) => {
      const next = { ...latest, promoCode: quote.api?.promoCode ?? wanted, promoNotice: null };
      return next.service.code === service ? taken(next, service, quote) : next;
    });
    setRound((n) => n + 1);
    return true;
  }

  async function onApply() {
    if (await apply()) setFocusTarget({ selector: "#promo-remove" });
    else setFocusTarget({ selector: 'input[name="promo-code"]' });
  }

  function onRemove() {
    save((latest) => ({ ...latest, promoCode: null, promoNotice: null }));
    setAnswers({});
    setRound((n) => n + 1);
    setAnnouncement(promoT("removed"));
    setFocusTarget({ selector: 'input[name="promo-code"]' });
  }

  async function onContinue() {
    if (applyingRef.current) return;
    // CMD-10: a typed code is never dropped silently: it is applied first.
    if (!draft.promoCode && typed.trim() !== "") {
      const visit = leftRef.current;
      const applied = await apply(true);
      // The customer went back while the code was on its way: the step they are on stays.
      if (leftRef.current !== visit) return;
      if (!applied) {
        setFocusTarget({ selector: 'input[name="promo-code"]' });
        return;
      }
    }
    const code = draft.service.code;
    if (!code || !quoteOf(code) || !quoteMatches(draft)) {
      setError("serviceRequired");
      const first = SERVICES.find((service) => quoteOf(service));
      if (first) setFocusTarget({ selector: `#service-${first}` });
      return;
    }
    if (app && !isSlotInFuture(draft.sender.slot, now())) {
      setPickupError("slotPast");
      setFocusTarget({ selector: 'select[name="pickup-slot"]' });
      return;
    }
    if (code === "scheduled" && !isSlotInFuture(draft.service.slot, now())) {
      setSlotError(draft.service.slot ? "slotPast" : "slotRequired");
      setFocusTarget({ selector: 'select[name="delivery-slot"]' });
      return;
    }
    goTo("review");
  }

  /** A way out the customer takes: the route has not changed yet, the step is left already. */
  function leave(target: Parameters<typeof goTo>[0]) {
    leftRef.current += 1;
    goTo(target);
  }

  function description(service: ServiceCode) {
    if (!catalog) return failed ? null : t("pricing");
    const card = serviceCard(draft, service, catalog);
    if (card === "notAvailable") return t("notAvailable");
    if (card === "notOffered") return t("unavailable");
    if (card === "noPackaging") return t("unavailablePackaging");
    const answer = answers[service];
    if (!answer) return t("pricing");
    if (answer.status === "priceUnavailable")
      return t(answer.fields.includes("packaging") ? "unavailablePackaging" : "notAvailable");
    if (answer.status !== "ok") return null;
    if (!quoteOf(service)) return t("pricing");
    const { promiseExpressHours: hours, promiseStandardDays: days } = catalog.terms;
    if (service === "scheduled") return t("delays.scheduled");
    if (service === "express") return hours === null ? null : t("delays.express", { hours });
    return days === null ? null : t("delays.standard", { days });
  }

  const all = Object.values(answers);
  const limited = all.some((answer) => answer.status === "limited");
  const unpriced = limited || failed || all.some((answer) => answer.status === "unavailable");
  const tooBig = all.some((answer) => answer.status === "parcelsRefused");
  // R207: every surcharge of the chosen quote, each with its own amount; nothing when it has none.
  const chosen = quoteMatches(draft) ? draft.quote : null;
  const promoText = promoError
    ? {
        required: message("required"),
        invalid: apiErrors("promoInvalid"),
        limited: apiErrors("TOO_MANY_ATTEMPTS"),
        failed: t("quoteFailed"),
      }[promoError.kind]
    : undefined;

  function retry() {
    setAnswers({});
    if (failed) reload();
    else setRound((n) => n + 1);
  }

  return (
    <div className={formClass(app)}>
      <fieldset
        className="flex flex-col gap-2"
        aria-describedby={error ? "service-error" : undefined}
      >
        <legend className="sr-only">{t("legend")}</legend>
        {SERVICES.map((service) => {
          const quote = quoteOf(service);
          return (
            <div key={service} className="flex flex-col gap-2">
              <RadioCard
                id={`service-${service}`}
                name="service"
                value={service}
                checked={draft.service.code === service}
                disabled={!quote}
                onChange={() => choose(service)}
                title={o(`${service}.name`)}
                end={quote ? <Money millimes={quote.totalMillimes} /> : null}
                description={description(service)}
              />
              {service === "scheduled" && draft.service.code === "scheduled" ? (
                <Field label={t("slot")} error={message(slotError)} required className="ps-4">
                  <Select
                    name="delivery-slot"
                    value={slots.find((slot) => slot.id === draft.service.slot?.id)?.id ?? ""}
                    onChange={(event) => {
                      setSlotError(undefined);
                      const slot = slots.find((item) => item.id === event.target.value) ?? null;
                      save((latest) => ({ ...latest, service: { ...latest.service, slot } }));
                    }}
                  >
                    <option value="">{p("time")}</option>
                    {slots.map((slot) => (
                      <option key={slot.id} value={slot.id}>
                        {slotLabel(slot)}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
            </div>
          );
        })}
        {error ? (
          <p id="service-error" className="text-2xs font-medium text-danger">
            {message(error)}
          </p>
        ) : null}
      </fieldset>
      {app ? (
        <PickupSlotField
          slot={draft.sender.slot}
          error={pickupError}
          onChange={(slot) => {
            setPickupError(undefined);
            save((latest) => ({ ...latest, sender: { ...latest.sender, slot } }));
            // R207: the night surcharge follows the pickup slot: the prices are asked again.
            setAnswers({});
            setRound((n) => n + 1);
          }}
        />
      ) : null}
      {unpriced ? (
        <Alert tone="error">
          <div className="flex flex-col items-start gap-2">
            <span>{limited ? apiErrors("TOO_MANY_ATTEMPTS") : t("quoteFailed")}</span>
            <Button variant="secondary" size="sm" onClick={retry}>
              {t("retry")}
            </Button>
          </div>
        </Alert>
      ) : null}
      {tooBig ? (
        <Alert tone="warning">
          <div className="flex flex-col items-start gap-2">
            <span>{t("parcelsRefused")}</span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                // FE-03: the limit that refused them may be newer than the catalog W13 holds.
                pricingPort().forgetCatalog();
                leave("parcel");
              }}
            >
              {t("changeParcels")}
            </Button>
          </div>
        </Alert>
      ) : null}
      <SurchargeNotice surcharges={chosen?.surcharges ?? []} />
      <PromoNotice notice={draft.promoNotice} />
      <PromoCodeField
        applied={draft.promoCode ?? null}
        value={typed}
        error={
          promoText && promoError?.blocked ? `${promoText} ${promoT("clearToContinue")}` : promoText
        }
        busy={applying}
        onChange={(value) => {
          setTyped(value);
          setPromoError(null);
        }}
        onApply={() => void onApply()}
        onRemove={onRemove}
      />
      <p className="sr-only" role="status">
        {announcement}
      </p>
      <StepActions
        back={() => leave("parcel")}
        onNext={() => void onContinue()}
        disabled={applying}
      >
        {t("submit")}
      </StepActions>
    </div>
  );
}
