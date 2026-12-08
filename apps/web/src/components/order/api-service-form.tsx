"use client";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field, Icon, RadioCard, Select } from "@fastgo/ui";
import { isQuoteValid, isSlotInFuture, type ServiceCode } from "@fastgo/domain";
import { Money } from "@/components/money";
import { pricingPort } from "@/lib/data";
import type { QuoteAnswer } from "@/lib/data/ports";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { now } from "@/lib/order/clock";
import type { DraftQuote, OrderDraft } from "@/lib/order/draft";
import { exampleAvailableSlots } from "@/lib/order/example-data";
import { handOffUnconfirmed, serviceCard, withZoneRefusal } from "@/lib/order/funnel";
import { QUOTE_MARGIN_MS, quoteDesk } from "@/lib/order/quotes";
import { quoteAskOf, quoteMatches, withNewQuote } from "@/lib/order/steps";
import { useSlotLabel } from "./slot-label";
import { useCatalog } from "./use-catalog";
import { useNow } from "./use-now";
import type { useOrderStep } from "./use-order-step";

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
  };
}

/** W14 on the API (GH-158): one quote per offer that can be priced, and no amount without one. */
export function ApiServiceForm({
  draft,
  save,
  goTo,
}: { draft: OrderDraft } & Pick<ReturnType<typeof useOrderStep>, "save" | "goTo">) {
  const t = useTranslations("order.service");
  const o = useTranslations("offers");
  const p = useTranslations("placeholders");
  const price = useTranslations("order.price");
  const c = useTranslations("cmd");
  const message = useErrorMessage();
  const slotLabel = useSlotLabel();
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
            ? taken(latest, service, answer.quote)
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
    for (const service of SERVICES) {
      if (serviceCard(draft, service, catalog) !== "quote") continue;
      const held = heldQuote(draft, service);
      const ask = quoteAskOf(draft, service);
      const request = held
        ? Promise.resolve<QuoteAnswer>({ status: "ok", quote: held })
        : ask
          ? quoteDesk.ask(ask)
          : Promise.resolve(null);
      void request.then((answer) => {
        if (active && answer) answered(service, answer);
      });
    }
    return () => {
      active = false;
    };
    // When the catalog arrives and on "try again": the priced fields do not change on this step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, round]);

  const current = useNow();
  // A price past its 15 minutes is no price: the card says it is being asked, and it is.
  const quoteOf = (service: ServiceCode) => {
    const answer = answers[service];
    return answer?.status === "ok" && isQuoteValid(answer.quote, current) ? answer.quote : null;
  };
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

  function onContinue() {
    const code = draft.service.code;
    if (!code || !quoteOf(code) || !quoteMatches(draft)) {
      setError("serviceRequired");
      const first = SERVICES.find((service) => quoteOf(service));
      if (first) setFocusTarget({ selector: `#service-${first}` });
      return;
    }
    if (code === "scheduled" && !isSlotInFuture(draft.service.slot, now())) {
      setSlotError(draft.service.slot ? "slotPast" : "slotRequired");
      setFocusTarget({ selector: 'select[name="delivery-slot"]' });
      return;
    }
    goTo("review");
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
    return service === "standard"
      ? t("delays.standard", { time: p("time") })
      : t(`delays.${service}`);
  }

  const all = Object.values(answers);
  const unpriced = failed || all.some((answer) => answer.status === "unavailable");
  const tooBig = all.some((answer) => answer.status === "parcelsRefused");
  // R207: shown only when the quote has a surcharge, with its own amount.
  const chosen = quoteMatches(draft) ? draft.quote : null;
  const surcharge = chosen?.api?.surcharge ? chosen.lines.surcharge : undefined;
  const ceiling = chosen?.surcharge.ceilingMillimes;

  function retry() {
    setAnswers({});
    if (failed) reload();
    else setRound((n) => n + 1);
  }

  return (
    <div className="flex flex-col gap-4">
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
      {unpriced ? (
        <Alert tone="error">
          <div className="flex flex-col items-start gap-2">
            <span>{t("quoteFailed")}</span>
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
            <Button variant="secondary" size="sm" onClick={() => goTo("parcel")}>
              {t("changeParcels")}
            </Button>
          </div>
        </Alert>
      ) : null}
      {surcharge ? (
        <Alert tone="info">
          {t.rich("surcharge", {
            name: price(`surchargeNames.${chosen!.surcharge.code}`),
            amount: () => <Money millimes={surcharge.totalMillimes} />,
            ceiling: () => (ceiling == null ? p("ceiling") : <Money millimes={ceiling} />),
          })}
        </Alert>
      ) : null}
      <div className="flex flex-wrap-reverse items-center justify-between gap-3">
        <Button
          variant="ghost"
          className="border-transparent text-orange-dark"
          onClick={() => goTo("parcel")}
        >
          {c("back")}
        </Button>
        <Button size="lg" onClick={onContinue}>
          {t("submit")}
          <Icon name="ar" />
        </Button>
      </div>
    </div>
  );
}
