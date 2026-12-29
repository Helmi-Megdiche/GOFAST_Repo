"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Field, RadioCard, Select } from "@fastgo/ui";
import { Money } from "@/components/money";
import { getQuote } from "@/lib/data/pricing";
import { type ServiceCode, sumLines, isQuoteValid, isSlotInFuture } from "@fastgo/domain";
import { usesApi } from "@/lib/api/domains";
import { examplePriceLines, exampleAvailableSlots } from "@/lib/order/example-data";
import { EXAMPLE_SURCHARGES } from "@/lib/data/fixtures/pricing";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { now } from "@/lib/order/clock";
import {
  lacksPackagingPrice,
  offeredServices,
  priceInputOf,
  quoteMatches,
} from "@/lib/order/steps";
import { ApiServiceForm, type ServiceFormProps } from "./api-service-form";
import { StepBusy } from "./busy";
import { PriceFrom, PricePending, PriceTotal } from "./price-aside";
import { PickupSlotField } from "./pickup-slot-field";
import { useSlotLabel } from "./slot-label";
import { formClass, StepActions, StepBody, useAppChrome } from "./step-chrome";
import { useTerms } from "./use-catalog";
import { useNow } from "./use-now";
import { useOrderStep } from "./use-order-step";
import { SurchargeNotice } from "./surcharge-notice";

const SERVICES: ServiceCode[] = ["express", "standard", "scheduled"];

/** W14: when it must arrive. Every card shows its price; the chosen one is the quote. */
export function ServiceStep({ heading }: { heading: ReactNode }) {
  const step = useOrderStep("service");
  const current = useNow();
  const matching = step.draft && quoteMatches(step.draft) ? step.draft.quote : null;
  // An API price past its validity is not shown: the cards ask again.
  const quote = matching?.api && !isQuoteValid(matching, current) ? null : matching;
  // The lowest price on the cards. Null while none is known: never an amount that no card shows.
  const [lowest, setLowest] = useState<number | null>(null);
  const before =
    lowest != null && step.draft && !step.draft.service.code ? (
      <PriceFrom millimes={lowest} draft={step.draft} />
    ) : (
      <PricePending quoting />
    );
  const Form = usesApi("pricing") ? ApiServiceForm : ServiceForm;
  return (
    <StepBody
      heading={heading}
      price={quote && step.draft ? <PriceTotal quote={quote} draft={step.draft} /> : before}
    >
      {step.draft ? (
        <Form
          key={step.draft.idempotencyKey}
          draft={step.draft}
          save={step.save}
          goTo={step.goTo}
          onLowest={setLowest}
        />
      ) : (
        <StepBusy />
      )}
    </StepBody>
  );
}

function ServiceForm({ draft, save, goTo, onLowest }: ServiceFormProps) {
  const t = useTranslations("order.service");
  const o = useTranslations("offers");
  const p = useTranslations("placeholders");
  const app = useAppChrome();
  const terms = useTerms();
  const [pickupError, setPickupError] = useState<string | undefined>();
  const message = useErrorMessage();
  const slotLabel = useSlotLabel();
  const slots = useMemo(() => exampleAvailableSlots(now()), []);
  const [error, setError] = useState<string | undefined>();
  const [slotError, setSlotError] = useState<string | undefined>();
  // Moved once the error is on screen, so it is read with the control.
  const [focusTarget, setFocusTarget] = useState<{ selector: string } | null>(null);
  useEffect(() => {
    if (focusTarget) document.querySelector<HTMLElement>(focusTarget.selector)?.focus();
  }, [focusTarget]);

  const available = new Set(offeredServices(draft));
  const inputFor = (service: ServiceCode) =>
    priceInputOf({ ...draft, service: { ...draft.service, code: service } });
  const totalFor = (service: ServiceCode) => {
    const input = inputFor(service);
    return input ? sumLines(examplePriceLines(input)) : 0;
  };

  const lowest = Math.min(...[...available].map(totalFor));
  useEffect(() => onLowest(Number.isFinite(lowest) ? lowest : null), [lowest, onLowest]);

  // The mock's terms are always known; with none, the sentence without a number.
  function delayOf(service: ServiceCode) {
    if (service === "scheduled") return t("delays.scheduled");
    const hours = terms?.promiseExpressHours;
    const days = terms?.promiseStandardDays;
    if (service === "express" && hours != null) return t("delays.express", { hours });
    if (service === "standard" && days != null) return t("delays.standard", { days });
    return o("delayUnknown");
  }

  async function choose(service: ServiceCode) {
    setError(undefined);
    // A disabled card is never priced, even if it is reached another way.
    if (!available.has(service)) return;
    const input = inputFor(service);
    if (!input) return;
    const result = await getQuote(
      input,
      draft.sender.address.zone,
      draft.recipient.address.zone,
      now(),
    );
    if (result.status === "outOfZone") {
      goTo("outOfZone");
      return;
    }
    if (result.status !== "ok") return;
    // The customer sees and picks this price: it is the accepted quote (R205 starts here).
    save((current) => ({
      ...current,
      service: { code: service, slot: service === "scheduled" ? current.service.slot : null },
      quote: result.quote,
      acceptedQuoteId: result.quote.id,
    }));
  }

  // A priced field changed since the quote (e.g. the weight on W13): take a new quote. A service
  // an address no longer offers (changed on W11 or W12) is cleared instead, and never priced.
  useEffect(() => {
    const code = draft.service.code;
    if (code && !available.has(code)) {
      save((current) => ({
        ...current,
        service: { code: null, slot: null },
        quote: null,
        acceptedQuoteId: null,
      }));
      // eslint-disable-next-line react-hooks/set-state-in-effect -- a stale quote is replaced once, on open
    } else if (code && !quoteMatches(draft)) void choose(code);
    // Only when the step opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onContinue() {
    if (!draft.service.code || !available.has(draft.service.code) || !quoteMatches(draft)) {
      setError("serviceRequired");
      const first = SERVICES.find((service) => available.has(service));
      if (first) setFocusTarget({ selector: `#service-${first}` });
      return;
    }
    if (app && !isSlotInFuture(draft.sender.slot, now())) {
      setPickupError("slotPast");
      setFocusTarget({ selector: 'select[name="pickup-slot"]' });
      return;
    }
    if (draft.service.code === "scheduled" && !isSlotInFuture(draft.service.slot, now())) {
      setSlotError(draft.service.slot ? "slotPast" : "slotRequired");
      setFocusTarget({ selector: 'select[name="delivery-slot"]' });
      return;
    }
    goTo("review");
  }

  return (
    <div className={formClass(app)}>
      <fieldset
        className="flex flex-col gap-2"
        aria-describedby={error ? "service-error" : undefined}
      >
        <legend className="sr-only">{t("legend")}</legend>
        {SERVICES.map((service) => {
          const enabled = available.has(service);
          return (
            <div key={service} className="flex flex-col gap-2">
              <RadioCard
                id={`service-${service}`}
                name="service"
                value={service}
                checked={draft.service.code === service}
                disabled={!enabled}
                onChange={() => void choose(service)}
                title={o(`${service}.name`)}
                end={enabled ? <Money millimes={totalFor(service)} /> : null}
                description={
                  !enabled
                    ? lacksPackagingPrice(draft, service)
                      ? t("unavailablePackaging")
                      : t("unavailable")
                    : delayOf(service)
                }
              />
              {service === "scheduled" && draft.service.code === "scheduled" ? (
                <Field label={t("slot")} error={message(slotError)} required className="ps-4">
                  <Select
                    name="delivery-slot"
                    value={slots.find((slot) => slot.id === draft.service.slot?.id)?.id ?? ""}
                    onChange={(event) => {
                      setSlotError(undefined);
                      const slot = slots.find((item) => item.id === event.target.value) ?? null;
                      save((current) => ({ ...current, service: { ...current.service, slot } }));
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
            save((current) => ({ ...current, sender: { ...current.sender, slot } }));
          }}
        />
      ) : null}
      <SurchargeNotice surcharges={EXAMPLE_SURCHARGES} />
      <StepActions back={() => goTo("parcel")} onNext={onContinue}>
        {t("submit")}
      </StepActions>
    </div>
  );
}
