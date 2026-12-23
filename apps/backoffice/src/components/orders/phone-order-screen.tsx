"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Field,
  Input,
  KeyValue,
  Ltr,
  PageHeader,
  RadioCard,
  Select,
  Textarea,
} from "@fastgo/ui";
import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import { Link, useRouter } from "@/i18n/navigation";
import {
  emptyForm,
  fetchCatalog,
  findCustomer,
  keepsKey,
  nextAttempt,
  orderBody,
  parseCount,
  placeOrder,
  problems as findProblems,
  quoteKey,
  quoteRequest,
  requestQuote,
  setCount,
  slotOptions,
  zoneOptions,
  canCreateOrder,
  type Attempt,
  type CustomerAnswer,
  type PhoneOrderForm,
  type PlaceAnswer,
  type Quote,
  type QuoteAnswer,
} from "@/lib/phone-order";
import { DateTime, Money, Name } from "../format";
import { useSession } from "../session";
import { useRole } from "./order-actions";
import { FieldError, SlotSelect, ZoneSelect, useSlotLabel } from "./order-form-fields";
import { ForbiddenPage, Loading, ReadError } from "./read-states";
import { useSurchargeRows } from "./surcharge-rows";
import { useRead } from "./use-read";

/**
 * A04 (BO-04, DR04): an order taken by phone, on one page. Find the customer account by phone (existing accounts only: staff-created
 * accounts are phase 2), fill the form, calculate the price (POST /v1/quotes), read it to the customer, then create the order for the
 * account (POST /v1/orders with `customer_id`). The customer's phone is the query of the lookup only, never in the address of the page.
 * Not drawn, because the API does not answer it: the customer's saved addresses and their unpaid balance (mockup).
 */
export function PhoneOrderScreen() {
  const role = useRole();
  const t = useTranslations("backoffice.orders.phoneOrder");
  // Until the role is known nothing is drawn and nothing is asked of the API. A role the matrix does not give DR04 (logistics and
  // customer service can open the orders): the same page as a refused screen, and nothing is asked either.
  if (role === null)
    return (
      <>
        <PageHeader title={t("title")} subtitle={t("subtitle")} />
        <Loading>{t("loading")}</Loading>
      </>
    );
  return canCreateOrder(role) ? <WithCatalog /> : <ForbiddenPage />;
}

function WithCatalog() {
  const t = useTranslations("backoffice.orders.phoneOrder");
  const locale = useLocale() as Locale;
  const { answer, reload } = useRead((client) => fetchCatalog(client), "catalog");
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("catalogError")} retry={t("retry")} onRetry={reload} />
      ) : (
        <PhoneOrderForm catalog={answer.catalog} locale={locale} />
      )}
    </>
  );
}

type Catalog = Extract<Awaited<ReturnType<typeof fetchCatalog>>, { status: "ok" }>["catalog"];
type Lookup = { status: "idle" } | { status: "busy" } | CustomerAnswer;
type QuoteState = { key: string; answer: QuoteAnswer };
type OrderCreate = components["schemas"]["OrderCreate"];
type Attempted = Exclude<PlaceAnswer, { status: "created" }>;

function PhoneOrderForm({ catalog, locale }: { catalog: Catalog; locale: Locale }) {
  const t = useTranslations("backoffice.orders.phoneOrder");
  const errors = useTranslations("forms.errors");
  const sections = useTranslations("backoffice.orders.phoneOrder.sections");
  const sender = useTranslations("order.sender");
  const recipient = useTranslations("order.recipient");
  const parcel = useTranslations("order.parcel");
  const service = useTranslations("order.service");
  const offers = useTranslations("offers");
  const payments = useTranslations("order.review.payments");
  const address = useTranslations("order.address");
  const placeholders = useTranslations("placeholders");
  const router = useRouter();
  const { client, reload: reloadSession } = useSession();
  const slotLabelOf = useSlotLabel();

  const [phone, setPhone] = useState("");
  const [lookup, setLookup] = useState<Lookup>({ status: "idle" });
  const [form, setForm] = useState<PhoneOrderForm>(() => emptyForm(""));
  // R206: a merchant's offers are those of its contract's grid, which may have one the general grid lacks, or the reverse.
  const [ownOffers, setOwnOffers] = useState<Catalog["offers"] | null>(null);
  const [offersMissing, setOffersMissing] = useState(false);
  const choices = ownOffers ?? catalog.offers;
  const [now, setNow] = useState(() => Date.now());
  const [shown, setShown] = useState(false);
  const [quoteState, setQuoteState] = useState<QuoteState | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [sending, setSending] = useState(false);
  const [attempted, setAttempted] = useState<Attempted | null>(null);
  // R202: the attempt whose answer is not known. While it is set the form is frozen and only a retry of the same bytes can go.
  const [pending, setPending] = useState<Attempt | null>(null);

  const customer =
    lookup.status === "found" && lookup.customer.phoneVerified ? lookup.customer : null;
  const kind = customer?.kind ?? "customer";
  const slots = useMemo(() => slotOptions(now), [now]);
  const slotLabel = slotLabelOf(now);
  const zones = useMemo(
    () =>
      zoneOptions(catalog.zones, locale, (name, governorate) =>
        t("zoneLabel", { name, governorate }),
      ),
    [catalog.zones, locale, t],
  );
  const key = quoteKey(form, locale, slots, customer?.id);
  // A quote lives only while the priced fields are the ones it was asked for: any change clears it.
  const current = quoteState !== null && quoteState.key === key ? quoteState.answer : null;
  const quote = current?.status === "ok" ? current.quote : null;
  const found = findProblems(form, { kind, locale, slots, quote });
  const frozen = pending !== null;
  // A quote answer that lands while frozen must not touch the quote or the freight tick: the pending bytes are fixed.
  const frozenRef = useRef(false);
  useEffect(() => {
    frozenRef.current = frozen;
  }, [frozen]);
  const refused = attempted?.status === "refused" ? attempted.problems : {};

  const err = (field: string) => {
    const code = shown ? found[field] : undefined;
    return code ? errors(code) : undefined;
  };
  const setSender = (patch: Partial<PhoneOrderForm["sender"]>) =>
    setForm((f) => ({ ...f, sender: { ...f.sender, ...patch } }));
  const setRecipient = (patch: Partial<PhoneOrderForm["recipient"]>) =>
    setForm((f) => ({ ...f, recipient: { ...f.recipient, ...patch } }));
  const patch = (next: Partial<PhoneOrderForm>) => setForm((f) => ({ ...f, ...next }));

  const search = (event: FormEvent) => {
    event.preventDefault();
    if (lookup.status === "busy") return;
    setNow(Date.now());
    setLookup({ status: "busy" });
    void findCustomer(client, phone).then(async (answer) => {
      if (answer.status === "unauthorized") return reloadSession();
      const own =
        answer.status === "found" && answer.customer.kind === "merchant"
          ? await fetchCatalog(client, answer.customer.id)
          : null;
      // A cut leaves the general offers: the quote still decides.
      const next = own?.status === "ok" ? own.catalog.offers : null;
      setOwnOffers(next);
      setOffersMissing(own !== null && next === null);
      setForm((f) =>
        (next ?? catalog.offers).some((o) => o.code === f.service) ? f : { ...f, service: "" },
      );
      setLookup(answer);
      if (answer.status === "found") setSender({ name: answer.customer.name });
    });
  };

  const calculate = () => {
    const request = quoteRequest(form, locale, slots, customer?.id);
    setShown(true);
    if (request === null || key === null || quoting) return;
    setQuoting(true);
    void requestQuote(client, request).then((answer) => {
      setQuoting(false);
      if (frozenRef.current) return;
      if (answer.status === "unauthorized") return reloadSession();
      // R607: a new quote is a new price: the freight box starts unticked.
      setForm((f) => ({ ...f, freightQuoteId: null }));
      setQuoteState({ key, answer });
    });
  };

  const create = (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    setAttempted(null);
    let current: Attempt;
    const retrying = pending !== null;
    if (pending !== null) {
      // R202: the answer of the last try is not known. The same key and the same bytes go again, nothing is rebuilt from the form.
      current = pending;
    } else {
      setShown(true);
      if (!customer || !quote || Object.keys(found).length > 0) return;
      const body = orderBody(form, quote, customer, locale, slots);
      if (body === null) return;
      current = nextAttempt(null, JSON.stringify(body), () => crypto.randomUUID());
    }
    setPending(current);
    setSending(true);
    void placeOrder(client, JSON.parse(current.body) as OrderCreate, current.key).then((answer) => {
      setSending(false);
      // Only an answer that proves nothing was written lifts the freeze and drops the key (a 401/403 on a retry proves nothing).
      setPending(keepsKey(answer, retrying) ? current : null);
      if (answer.status === "created") return router.push(`/commandes/${answer.id}`);
      if (answer.status === "unauthorized") return reloadSession();
      if (
        answer.status === "quoteExpired" ||
        (answer.status === "refused" && answer.problems.quote !== undefined)
      ) {
        setQuoteState(null);
        setForm((f) => ({ ...f, freightQuoteId: null }));
      }
      setAttempted(answer);
    });
  };

  const locked = customer === null;
  const merchant = customer?.kind === "merchant";
  const n = parseCount(form.count) ?? 1;

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="flex min-w-0 flex-col gap-6">
        <Card as="section" aria-labelledby="po-customer" className="flex flex-col gap-4">
          <h2 id="po-customer" className="text-h4">
            {sections("customer")}
          </h2>
          <form onSubmit={search} className="flex flex-col gap-3" noValidate>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t("customer.phone")} className="min-w-52 flex-1">
                <Input
                  type="tel"
                  dir="ltr"
                  autoComplete="off"
                  inputMode="tel"
                  value={phone}
                  // Read-only while it searches: the answer is about the number that was sent.
                  readOnly={lookup.status === "busy"}
                  disabled={frozen}
                  onChange={(e) => {
                    setPhone(e.target.value);
                    setLookup({ status: "idle" });
                  }}
                />
              </Field>
              <Button
                type="submit"
                variant="secondary"
                disabled={lookup.status === "busy" || frozen}
              >
                {lookup.status === "busy" ? t("customer.searching") : t("customer.search")}
              </Button>
            </div>
            <CustomerNote lookup={lookup} refusal={refused.customer} />
          </form>
          {locked ? <p className="text-sm text-muted">{t("locked")}</p> : null}
        </Card>

        <form id="po-order" onSubmit={create} noValidate className="flex min-w-0 flex-col gap-6">
          <fieldset
            disabled={locked || frozen}
            className="m-0 flex min-w-0 flex-col gap-6 border-0 p-0"
          >
            <div className="grid gap-6 md:grid-cols-2">
              <Card as="section" aria-labelledby="po-pickup" className="flex flex-col gap-4">
                <h2 id="po-pickup" className="text-h4">
                  {sections("pickup")}
                </h2>
                <Field label={t("pickup.name")} required error={err("senderName")}>
                  <Input
                    autoComplete="off"
                    value={form.sender.name}
                    onChange={(e) => setSender({ name: e.target.value })}
                  />
                </Field>
                <Field label={t("pickup.phone")} hint={t("pickup.phoneHint")}>
                  <Input
                    dir="ltr"
                    readOnly
                    value={customer?.phone ?? ""}
                    onChange={() => undefined}
                  />
                </Field>
                <Field label={sender("address")} required error={err("senderAddress")}>
                  <Input
                    autoComplete="off"
                    value={form.sender.address}
                    onChange={(e) => setSender({ address: e.target.value })}
                  />
                </Field>
                <Field label={sender("landmark")}>
                  <Input
                    autoComplete="off"
                    value={form.sender.landmark}
                    onChange={(e) => setSender({ landmark: e.target.value })}
                  />
                </Field>
                <Field label={address("delegation")} required error={err("senderZone")}>
                  <ZoneSelect
                    zones={zones}
                    placeholder={address("delegationPlaceholder")}
                    value={form.sender.zoneId}
                    onChange={(zoneId) => setSender({ zoneId })}
                  />
                </Field>
                <Field
                  label={sender("slot")}
                  required
                  hint={t("pickup.slotsProvisional")}
                  error={err("senderSlot") ?? (refused.senderSlot ? errors("slotPast") : undefined)}
                >
                  <SlotSelect
                    slots={slots}
                    placeholder={sender("slotPlaceholder")}
                    label={slotLabel}
                    value={form.sender.slotId}
                    onChange={(slotId) => setSender({ slotId })}
                  />
                </Field>
              </Card>

              <Card as="section" aria-labelledby="po-delivery" className="flex flex-col gap-4">
                <h2 id="po-delivery" className="text-h4">
                  {sections("delivery")}
                </h2>
                <Field label={recipient("name")} required error={err("recipientName")}>
                  <Input
                    autoComplete="off"
                    value={form.recipient.name}
                    onChange={(e) => setRecipient({ name: e.target.value })}
                  />
                </Field>
                <Field label={recipient("phone")} required error={err("recipientPhone")}>
                  <Input
                    type="tel"
                    dir="ltr"
                    autoComplete="off"
                    inputMode="tel"
                    value={form.recipient.phone}
                    onChange={(e) => setRecipient({ phone: e.target.value })}
                  />
                </Field>
                <Field label={recipient("address")} required error={err("recipientAddress")}>
                  <Input
                    autoComplete="off"
                    value={form.recipient.address}
                    onChange={(e) => setRecipient({ address: e.target.value })}
                  />
                </Field>
                <Field label={recipient("landmark")}>
                  <Input
                    autoComplete="off"
                    value={form.recipient.landmark}
                    onChange={(e) => setRecipient({ landmark: e.target.value })}
                  />
                </Field>
                <Field label={address("delegation")} required error={err("recipientZone")}>
                  <ZoneSelect
                    zones={zones}
                    placeholder={address("delegationPlaceholder")}
                    value={form.recipient.zoneId}
                    onChange={(zoneId) => setRecipient({ zoneId })}
                  />
                </Field>
                <Field label={recipient("instructions")}>
                  <Textarea
                    value={form.recipient.instructions}
                    onChange={(e) => setRecipient({ instructions: e.target.value })}
                  />
                </Field>
                <Field label={recipient("smsLanguage")}>
                  <Select
                    value={form.recipient.smsLocale}
                    onChange={(e) =>
                      setRecipient({ smsLocale: e.target.value as "fr" | "ar" | "en" })
                    }
                  >
                    {(["fr", "ar", "en"] as const).map((code) => (
                      <option key={code} value={code}>
                        {recipient(`languages.${code}`)}
                      </option>
                    ))}
                  </Select>
                </Field>
              </Card>
            </div>

            <Card as="section" aria-labelledby="po-parcels" className="flex flex-col gap-4">
              <h2 id="po-parcels" className="text-h4">
                {sections("parcels")}
              </h2>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={parcel("typeLegend")} required error={err("parcelType")}>
                  <Select
                    value={form.parcelType}
                    onChange={(e) =>
                      patch({ parcelType: e.target.value as PhoneOrderForm["parcelType"] })
                    }
                  >
                    <option value="">{parcel("typeLegend")}</option>
                    {catalog.parcel_types.map((type) => (
                      <option key={type.code} value={type.code}>
                        {parcel(`types.${type.code}.name`)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field
                  label={parcel("count")}
                  required
                  error={err("count") ?? (refused.parcels ? t("errors.tooManyParcels") : undefined)}
                >
                  <Input
                    dir="ltr"
                    inputMode="numeric"
                    autoComplete="off"
                    value={form.count}
                    onChange={(e) => setForm((f) => setCount(f, e.target.value))}
                  />
                </Field>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                {form.weights.slice(0, n).map((weight, i) => (
                  <Field
                    key={`w${i}`}
                    label={n === 1 ? parcel("weight") : parcel("weightN", { n: i + 1 })}
                    required
                    error={err(`weight:${i}`)}
                  >
                    <Input
                      dir="ltr"
                      inputMode="decimal"
                      autoComplete="off"
                      value={weight}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          weights: f.weights.map((w, k) => (k === i ? e.target.value : w)),
                        }))
                      }
                    />
                  </Field>
                ))}
                {merchant
                  ? form.cod.slice(0, n).map((amount, i) => (
                      <Field
                        key={`c${i}`}
                        label={n === 1 ? t("parcels.cod") : t("parcels.codN", { n: i + 1 })}
                        hint={i === 0 ? t("parcels.codHint") : undefined}
                        error={
                          err(`cod:${i}`) ??
                          (i === 0 && refused.cod
                            ? t(`errors.${refused.cod as "codMerchantOnly" | "codAboveCeiling"}`)
                            : undefined)
                        }
                      >
                        <Input
                          dir="ltr"
                          inputMode="decimal"
                          autoComplete="off"
                          value={amount}
                          onChange={(e) =>
                            setForm((f) => ({
                              ...f,
                              cod: f.cod.map((c, k) => (k === i ? e.target.value : c)),
                            }))
                          }
                        />
                      </Field>
                    ))
                  : null}
              </div>
              <Field label={parcel("content")} required error={err("content")}>
                <Input
                  autoComplete="off"
                  value={form.content}
                  onChange={(e) => patch({ content: e.target.value })}
                />
              </Field>
              <Field label={parcel("declaredValue")} error={err("declaredValue")}>
                <Input
                  dir="ltr"
                  inputMode="decimal"
                  autoComplete="off"
                  value={form.declaredValue}
                  onChange={(e) => patch({ declaredValue: e.target.value })}
                />
              </Field>
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="mb-1 text-xs font-medium text-ink">{parcel("option")}</legend>
                <Checkbox
                  label={parcel("fragile")}
                  checked={form.fragile}
                  onChange={(e) => patch({ fragile: e.target.checked })}
                />
                <Checkbox
                  label={parcel("packaging")}
                  checked={form.packaging}
                  onChange={(e) => patch({ packaging: e.target.checked })}
                />
              </fieldset>
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="mb-1 text-xs font-medium text-ink">{service("legend")}</legend>
                <div className="grid gap-2 sm:grid-cols-3">
                  {choices.map((offer) => (
                    <RadioCard
                      key={offer.code}
                      name="service"
                      value={offer.code}
                      checked={form.service === offer.code}
                      onChange={() => patch({ service: offer.code })}
                      title={offers(`${offer.code}.name`)}
                      description={offers(`${offer.code}.delay`)}
                    />
                  ))}
                </div>
                {offersMissing ? <p className="text-2xs text-muted">{t("offersMissing")}</p> : null}
                {err("service") ? <FieldError>{err("service")}</FieldError> : null}
              </fieldset>
              {form.service === "scheduled" ? (
                <Field
                  label={service("slot")}
                  required
                  error={
                    err("deliverySlot") ?? (refused.deliverySlot ? errors("slotPast") : undefined)
                  }
                >
                  <SlotSelect
                    slots={slots}
                    placeholder={sender("slotPlaceholder")}
                    label={slotLabel}
                    value={form.deliverySlotId}
                    onChange={(deliverySlotId) => patch({ deliverySlotId })}
                  />
                </Field>
              ) : null}
            </Card>

            <Card as="section" aria-labelledby="po-payment" className="flex flex-col gap-3">
              <h2 id="po-payment" className="text-h4">
                {sections("payment")}
              </h2>
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="sr-only">{sections("payment")}</legend>
                {(merchant
                  ? (["cashPickup", "cashDelivery", "account"] as const)
                  : (["cashPickup", "cashDelivery"] as const)
                ).map((mode) => (
                  <RadioCard
                    key={mode}
                    name="payment"
                    value={mode}
                    checked={form.payment === mode}
                    onChange={() => patch({ payment: mode, freightQuoteId: null })}
                    title={payments(`${mode}.title`)}
                    description={payments(`${mode}.text`)}
                  />
                ))}
                {err("payment") ? <FieldError>{err("payment")}</FieldError> : null}
                {refused.payment ? (
                  <FieldError>
                    {t(`errors.${refused.payment as "contractRequired" | "returnFeeDue"}`)}
                  </FieldError>
                ) : null}
              </fieldset>
              {form.payment === "cashDelivery" ? (
                <Checkbox
                  label={t.rich("payment.freightAccept", {
                    freight: () =>
                      quote ? <Money millimes={quote.total_millimes} /> : <Ltr>[PRIX]</Ltr>,
                    // The fee the accepted quote announced (R504): the order keeps it, not today's catalog.
                    fee: () =>
                      quote ? (
                        <Money millimes={quote.announced_fees.return_fee_millimes} />
                      ) : (
                        <Ltr>{placeholders("fee")}</Ltr>
                      ),
                  })}
                  checked={quote !== null && form.freightQuoteId === quote.id}
                  disabled={quote === null}
                  onChange={(e) =>
                    patch({ freightQuoteId: e.target.checked && quote ? quote.id : null })
                  }
                  error={
                    err("freight") ?? (refused.freight ? errors("freightPayerRequired") : undefined)
                  }
                />
              ) : null}
            </Card>
          </fieldset>
        </form>
      </div>

      <Card
        as="aside"
        aria-labelledby="po-price"
        className="flex flex-col gap-4 lg:sticky lg:top-4"
      >
        <h2 id="po-price" className="text-h4">
          {t("price.title")}
        </h2>
        {quote ? (
          <QuoteLines quote={quote} />
        ) : (
          <p className="text-sm text-muted">{t("price.empty")}</p>
        )}
        {quote ? (
          <p className="text-xs text-muted">
            {t.rich("price.valid", {
              time: () => <DateTime value={quote.expires_at} style="time" />,
            })}
          </p>
        ) : null}
        {quote ? <AttemptFees fees={quote.announced_fees} /> : null}
        {current && current.status !== "ok" ? (
          <Alert tone="warning">{quoteMessage(current, t, service)}</Alert>
        ) : null}
        <Button
          type="button"
          variant="secondary"
          disabled={locked || frozen || quoting}
          aria-busy={quoting || undefined}
          onClick={calculate}
        >
          {quoting ? t("price.calculating") : t("price.calculate")}
        </Button>
        <p className="text-xs text-muted">{t("price.hint")}</p>
        <Checkbox
          form="po-order"
          label={t("terms")}
          disabled={locked || frozen}
          checked={form.termsAccepted}
          onChange={(e) => patch({ termsAccepted: e.target.checked })}
          error={err("terms")}
        />
        {refused.quote ? <Alert tone="warning">{t("errors.quoteChanged")}</Alert> : null}
        {attempted ? <Alert tone="error">{attemptMessage(attempted, t)}</Alert> : null}
        {frozen && !sending ? <Alert tone="warning">{t("frozen")}</Alert> : null}
        {shown && !locked && !frozen && Object.keys(found).length > 0 ? (
          <Alert tone="warning">{t("fixFields")}</Alert>
        ) : null}
        {shown && !quote && !locked && !frozen ? (
          <p className="text-sm text-muted">{t("price.needQuote")}</p>
        ) : null}
        <Button type="submit" form="po-order" size="lg" fullWidth disabled={locked || sending}>
          {sending ? t("creating") : frozen ? t("retryCreate") : t("create")}
        </Button>
        <Button as={Link} href="/commandes" variant="ghost" fullWidth>
          {frozen ? t("checkOrders") : t("cancel")}
        </Button>
      </Card>
    </div>
  );
}

type T = ReturnType<typeof useTranslations<"backoffice.orders.phoneOrder">>;

/** What a quote that did not come back says, and what to do about it. */
function quoteMessage(
  answer: Exclude<QuoteAnswer, { status: "ok" }>,
  t: T,
  service: ReturnType<typeof useTranslations<"order.service">>,
): string {
  switch (answer.status) {
    case "zoneRefused":
      return [
        answer.sides.departure ? t("errors.zoneDeparture") : null,
        answer.sides.arrival ? t("errors.zoneArrival") : null,
      ]
        .filter(Boolean)
        .join(" ");
    case "priceUnavailable":
      return service("unavailable");
    case "parcelsRefused":
      return service("parcelsRefused");
    case "limited":
      return t("customer.limited");
    case "forbidden":
      return t("errors.forbidden");
    default:
      return t("errors.quoteUnavailable");
  }
}

/** The refusals of POST /v1/orders that have no field of their own. A refusal on a field is shown on that field. */
function attemptMessage(answer: Attempted, t: T): string {
  switch (answer.status) {
    case "quoteExpired":
      return t("errors.quoteExpired");
    case "customerNotFound":
      return t("errors.customerNotFound");
    case "conflict":
      return t("errors.conflict");
    case "forbidden":
      return t("errors.forbidden");
    case "refused":
      return answer.problems.form ? t("errors.invalid") : t("fixFields");
    default:
      return t("errors.unavailable");
  }
}

/** What the lookup answered: the account, or why the form stays locked. */
function CustomerNote({ lookup, refusal }: { lookup: Lookup; refusal?: string }) {
  const t = useTranslations("backoffice.orders.phoneOrder");
  const errors = useTranslations("forms.errors");
  if (refusal === "phoneNotVerified")
    return <Alert tone="warning">{t("customer.notVerified")}</Alert>;
  if (refusal === "phoneRequired") return <Alert tone="warning">{t("errors.phoneRequired")}</Alert>;
  if (refusal === "accountSuspended")
    return <Alert tone="error">{t("errors.accountSuspended")}</Alert>;
  if (lookup.status === "found")
    return lookup.customer.phoneVerified ? (
      <Alert tone="success">
        {t.rich("customer.found", {
          name: () => <Name>{lookup.customer.name}</Name>,
          kind: t(`customer.kinds.${lookup.customer.kind}`),
        })}
      </Alert>
    ) : (
      <Alert tone="warning">{t("customer.notVerified")}</Alert>
    );
  switch (lookup.status) {
    case "invalidPhone":
      return <Alert tone="warning">{errors("phoneInvalid")}</Alert>;
    case "notFound":
      return <Alert tone="info">{t("customer.notFound")}</Alert>;
    case "limited":
      return <Alert tone="warning">{t("customer.limited")}</Alert>;
    case "forbidden":
      return <Alert tone="error">{t("errors.forbidden")}</Alert>;
    case "unavailable":
      return <Alert tone="error">{t("customer.unavailable")}</Alert>;
    default:
      return null;
  }
}

/** R504 R505 T43: the fees the quote announces for a failed pickup or delivery, read to the customer. 0 reads "free". */
function AttemptFees({ fees }: { fees: Quote["announced_fees"] }) {
  const t = useTranslations("order.review.attempts");
  const feeText = (millimes: number) =>
    millimes === 0 ? t("free") : <Money millimes={millimes} />;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">{t("title")}</h3>
      <KeyValue
        items={[
          { term: t("newAttempt"), value: feeText(fees.retry_fee_millimes) },
          { term: t("return"), value: feeText(fees.return_fee_millimes) },
          { term: t("failedPickup"), value: feeText(fees.travel_fee_millimes) },
        ]}
      />
    </div>
  );
}

/** R204: every line of the quote in the order the API gives, then the total. A line with no amount yet shows its placeholder, never 0. */
function QuoteLines({ quote }: { quote: Quote }) {
  const t = useTranslations("order.price");
  const p = useTranslations("placeholders");
  const offers = useTranslations("offers");
  const surcharges = quote.surcharges ?? [];
  const surchargeRows = useSurchargeRows();
  const label = (line: Quote["lines"][number]) => {
    switch (line.kind) {
      case "base":
        return t("lines.base", {
          service: offers(`${quote.service}.name`),
          zone: quote.arrival.zone_name,
        });
      case "surcharge":
        // Shown when no surcharge is in the price; else one row per surcharge below.
        return t("lines.noSurcharge");
      default:
        return t(`lines.${line.kind}`);
    }
  };
  const total =
    quote.tax_basis === "ttc"
      ? t("total")
      : quote.tax_basis === "ht"
        ? t("totalHt")
        : t("totalPlain");
  return (
    <KeyValue
      items={[
        ...quote.lines.flatMap((line): { term: ReactNode; value: ReactNode }[] => {
          // R207: every surcharge of the price on its own row, with its name, amount and ceiling.
          if (line.kind === "surcharge" && surcharges.length > 0) return surchargeRows(surcharges);
          return [
            {
              term: (
                <>
                  {label(line)}
                  {line.count > 1 && line.unit_millimes !== null ? (
                    <span className="block text-2xs text-muted">
                      {t.rich("unitTimes", {
                        unit: () => <Money millimes={line.unit_millimes!} />,
                        count: line.count,
                      })}
                    </span>
                  ) : null}
                </>
              ),
              value:
                line.millimes === null ? (
                  <Ltr>{line.kind === "vat" ? p("vat") : p("price")}</Ltr>
                ) : (
                  <Money millimes={line.millimes} />
                ),
            },
          ];
        }),
        {
          term: <b>{total}</b>,
          value: (
            <b className="text-xl">
              <Money millimes={quote.total_millimes} />
            </b>
          ),
        },
      ]}
    />
  );
}
