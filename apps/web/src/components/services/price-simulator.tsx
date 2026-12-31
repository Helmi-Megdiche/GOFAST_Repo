"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { ParcelTypeCode, ServiceCode } from "@fastgo/domain";
import { Alert, Button, Card, Field, Input, Select } from "@fastgo/ui";
import { Money } from "@/components/money";
import { DelegationSelect } from "@/components/order/delegation-select";
import { FeeList } from "@/components/order/fee-list";
import { PriceLines } from "@/components/order/price-aside";
import { SurchargeNotice } from "@/components/order/surcharge-notice";
import { useCatalog } from "@/components/order/use-catalog";
import { useRouter } from "@/i18n/navigation";
import { pricingPort } from "@/lib/data";
import type { QuoteAnswer, QuoteAsk, Terms } from "@/lib/data/ports";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { now } from "@/lib/order/clock";
import { seedFromSimulator, type AddressDraft, type DraftQuote } from "@/lib/order/draft";
import { useOfferDelay } from "@/lib/offer-delay";
import { totalLabel, zoneName } from "@/lib/order/funnel";
import { parcelWeightsG } from "@/lib/order/schemas";

const ORDER_BUTTON = "simulator-order";
const TYPES: ParcelTypeCode[] = ["document", "small", "medium", "large"];

/** What is shown under the form. `expired`: the price passed its validity (R205) and was taken off. */
type Shown = QuoteAnswer | { status: "expired" };

type Fields = {
  departure: string;
  arrival: string;
  parcelType: ParcelTypeCode;
  weight: string;
  /** "" until picked: the Standard offer, else the catalog's first. */
  service: ServiceCode | "";
};

/**
 * FE-10 (W02, "Estimer un prix"), API mode: the price the server quotes for two délégations and one
 * parcel. No amount is computed or added here. Changing any field takes the price off at once.
 */
export function PriceSimulator() {
  const t = useTranslations("simulator");
  const hero = useTranslations("home.hero");
  const address = useTranslations("order.address");
  const parcel = useTranslations("order.parcel");
  const service = useTranslations("order.service");
  const offers = useTranslations("offers");
  const zonesT = useTranslations("zones");
  const locale = useLocale();
  const message = useErrorMessage();
  const router = useRouter();
  const { catalog, failed, reload } = useCatalog();
  const [fields, setFields] = useState<Fields>({
    departure: "",
    arrival: "",
    parcelType: "small",
    weight: "1",
    service: "",
  });
  const [errors, setErrors] = useState<Partial<Record<keyof Fields, string>>>({});
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<Shown | null>(null);
  // A change of a field or a new ask makes an answer still on its way worthless.
  const round = useRef(0);
  const form = useRef<HTMLFormElement>(null);

  const codes = catalog?.offers.map((offer) => offer.code) ?? [];
  const chosen: ServiceCode | "" =
    fields.service && codes.includes(fields.service)
      ? fields.service
      : codes.includes("standard")
        ? "standard"
        : (codes[0] ?? "");

  function change(next: Partial<Fields>) {
    round.current += 1;
    setFields((current) => ({ ...current, ...next }));
    setErrors({});
    setAsking(false);
    setAnswer(null);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (asking || !catalog || !chosen) return;
    const weights = parcelWeightsG("1", [fields.weight]);
    const found: typeof errors = {
      departure: fields.departure ? undefined : address("delegationMissing"),
      arrival: fields.arrival ? undefined : address("delegationMissing"),
      weight: weights ? undefined : message("weightInvalid"),
    };
    setErrors(found);
    const first = (["departure", "arrival", "weight"] as const).find((name) => found[name]);
    if (first || !weights) {
      form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
      return;
    }
    const place = (zoneId: string): AddressDraft => ({
      text: zoneName(catalog, zoneId, locale, ""),
      confirmed: true,
      pin: null,
      zone: null,
      landmark: "",
      zoneId,
    });
    const ask: QuoteAsk = {
      input: {
        service: chosen,
        parcelType: fields.parcelType,
        parcels: weights.map((weightG) => ({ weightG })),
        fragile: false,
        packaging: false,
        zone: "",
        from: "",
        to: "",
      },
      departure: place(fields.departure),
      arrival: place(fields.arrival),
      declaredValueMillimes: null,
      pickupStartAt: null,
      promoCode: null,
    };
    const mine = ++round.current;
    setAsking(true);
    setAnswer(null);
    const next = await pricingPort().quote(ask, now());
    if (mine !== round.current) return;
    setAsking(false);
    setAnswer(next);
  }

  function order(quote: DraftQuote) {
    // Choices never go into the URL: they go into the order draft (CMD-07, decision 3).
    seedFromSimulator({
      departureZoneId: fields.departure,
      arrivalZoneId: fields.arrival,
      parcelType: quote.input.parcelType,
      weight: fields.weight,
      service: quote.input.service,
    });
    router.push("/commander");
  }

  const quote = answer?.status === "ok" ? answer.quote : null;
  const expiresAt = quote?.expiresAt;
  // R205: a price is not shown past its validity. Read every second, so a phone that slept catches up.
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setInterval(() => {
      if (now() < Date.parse(expiresAt)) return;
      // "Commander" goes away with the price: a keyboard that was on it goes to the button that asks again.
      if (document.activeElement?.id === ORDER_BUTTON)
        form.current?.querySelector<HTMLElement>('[type="submit"]')?.focus();
      setAnswer({ status: "expired" });
    }, 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  return (
    <Card
      as="section"
      id="simulateur"
      aria-labelledby="simulator-title"
      // A price makes the card taller than a screen: it then scrolls with the page.
      className={`flex scroll-mt-4 flex-col gap-4 ${quote ? "" : "md:sticky md:top-4"}`}
    >
      <h2 id="simulator-title" className="text-h4">
        {t("title")}
      </h2>
      {failed ? (
        <Alert tone="error">
          <div className="flex flex-col items-start gap-2">
            <span>{address("delegationsFailed")}</span>
            <Button variant="secondary" size="sm" onClick={reload}>
              {service("retry")}
            </Button>
          </div>
        </Alert>
      ) : (
        <form ref={form} method="post" noValidate onSubmit={submit} className="flex flex-col gap-3">
          {(["departure", "arrival"] as const).map((side) => (
            <Field
              key={side}
              label={
                <span className="inline-flex items-center gap-2">
                  {/* The route marks of the home form: a ring at the departure, a dot at the arrival. */}
                  <span
                    aria-hidden="true"
                    className={`size-3 rounded-full ${
                      side === "departure" ? "border-[3px] border-orange" : "bg-orange"
                    }`}
                  />
                  {hero(side)}
                </span>
              }
              error={errors[side]}
              required
            >
              <DelegationSelect
                name={side}
                zones={catalog?.zones ?? []}
                value={catalog ? fields[side] : ""}
                onChange={(event) => change({ [side]: event.target.value })}
              />
            </Field>
          ))}
          {/* Stacked on a phone: side by side, "Small parcel" is cut at 360 px. */}
          <div className="grid items-start gap-3 min-[420px]:grid-cols-2">
            <Field label={parcel("typeLegend")}>
              <Select
                name="parcelType"
                value={fields.parcelType}
                onChange={(event) => change({ parcelType: event.target.value as ParcelTypeCode })}
              >
                {TYPES.map((type) => (
                  <option key={type} value={type}>
                    {parcel(`types.${type}.name`)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={parcel("weight")} error={errors.weight}>
              <Input
                name="weight"
                inputMode="decimal"
                dir="ltr"
                value={fields.weight}
                onChange={(event) => change({ weight: event.target.value })}
              />
            </Field>
          </div>
          <Field label={t("offer")}>
            <Select
              name="service"
              value={chosen}
              onChange={(event) => change({ service: event.target.value as ServiceCode })}
            >
              {codes.map((code) => (
                <option key={code} value={code}>
                  {offers(`${code}.name`)}
                </option>
              ))}
            </Select>
          </Field>
          <Button type="submit" fullWidth aria-disabled={asking || !chosen || undefined}>
            {asking ? service("pricing") : t("submit")}
          </Button>
        </form>
      )}

      <div aria-live="polite" className="flex flex-col gap-3 empty:-mt-4">
        {answer && answer.status !== "ok" ? <Refusal answer={answer} /> : null}
        {quote ? <Price quote={quote} terms={catalog?.terms ?? null} /> : null}
      </div>
      {quote ? (
        <Button id={ORDER_BUTTON} size="lg" fullWidth onClick={() => order(quote)}>
          {zonesT("inZone.order")}
        </Button>
      ) : null}
    </Card>
  );
}

function Price({ quote, terms }: { quote: DraftQuote; terms: Terms | null }) {
  const t = useTranslations("simulator");
  const price = useTranslations("order.price");
  const review = useTranslations("order.review.attempts");
  const offers = useTranslations("offers");
  const delay = useOfferDelay();
  const code = quote.input.service;
  const fees = quote.api?.announcedFees;
  const unpriced = quote.api?.unpricedLines ?? [];
  return (
    <>
      <div className="flex flex-col gap-3 rounded-lg border border-orange-border bg-orange-light p-4">
        <div>
          <p className="text-xs font-medium text-ink">{t("estimated")}</p>
          <p className="font-display text-[34px] leading-tight font-bold" data-testid="estimate">
            <Money millimes={quote.totalMillimes} />
          </p>
          <p className="text-sm text-ink">
            {offers(`${code}.name`)} · {delay(code, terms)}
          </p>
        </div>
        <hr className="border-orange-border" />
        {/* R204: every line; the muted terms need the darker text on the tint. */}
        <div className="[--fg-muted:var(--fg-ink)]">
          <PriceLines quote={quote} serviceName={offers(`${code}.name`)} />
        </div>
        <p className="flex items-center justify-between gap-3 border-t border-orange-border pt-3 font-semibold">
          <span>{price(totalLabel(quote))}</span>
          <Money millimes={quote.totalMillimes} />
        </p>
      </div>
      <SurchargeNotice surcharges={quote.surcharges} />
      <p className="text-2xs text-muted">
        {t("weighed")} {t("beforeOrder")}
        {unpriced.includes("vat") || unpriced.includes("stamp") ? ` ${t("taxPending")}` : null}
      </p>
      {fees ? (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">{review("title")}</h3>
          <FeeList fees={fees} freeReturn />
        </div>
      ) : null}
    </>
  );
}

function Refusal({ answer }: { answer: Exclude<Shown, { status: "ok" }> }) {
  const hero = useTranslations("home.hero");
  const apiErrors = useTranslations("apiErrors");
  const service = useTranslations("order.service");
  const warning = (text: ReactNode) => <Alert tone="warning">{text}</Alert>;
  switch (answer.status) {
    case "zoneRefused":
      return warning(
        (["departure", "arrival"] as const).map((side) => {
          const reason = answer.sides[side];
          return reason ? (
            <span key={side} className="block">
              <b className="block">{hero(side)}</b>
              {apiErrors(reason)}
            </span>
          ) : null;
        }),
      );
    case "priceUnavailable":
      return warning(apiErrors("priceUnavailable"));
    case "parcelsRefused":
      return warning(apiErrors(answer.reason));
    case "expired":
      return warning(apiErrors("QUOTE_EXPIRED"));
    case "limited":
      return warning(apiErrors("TOO_MANY_ATTEMPTS"));
    default:
      return <Alert tone="error">{service("quoteFailed")}</Alert>;
  }
}
