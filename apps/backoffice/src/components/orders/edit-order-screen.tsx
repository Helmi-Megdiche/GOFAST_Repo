"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Field,
  Input,
  KeyValue,
  type KeyValueItem,
  Ltr,
  PageHeader,
  RadioCard,
  Select,
  Textarea,
} from "@fastgo/ui";
import { hasAccess, inOwnWork, type BackofficeRole, type OrderStatus } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Link } from "@/i18n/navigation";
import {
  canEdit,
  editBody,
  editOrder,
  editProblems,
  initialForm,
  isEmptyEdit,
  type EditForm,
  type EditRefusals,
  type OrderEditResult,
  TOTAL_REFUSALS,
  type TotalRefusal,
} from "@/lib/edit-order";
import { fetchOrder, type OrderDetail } from "@/lib/orders";
import { fetchCatalog, slotOptions, zoneOptions } from "@/lib/phone-order";
import { DateTime, Money } from "../format";
import { useSession } from "../session";
import { useRole } from "./order-actions";
import { useOfferDelay } from "./offer-delay";
import { FieldError, SlotSelect, ZoneSelect, useSlotLabel } from "./order-form-fields";
import { ForbiddenPage, Loading, ReadError } from "./read-states";
import { DiscountTerm } from "./discount-term";
import { useSurchargeRows } from "./surcharge-rows";
import { useRead } from "./use-read";

/**
 * The edit screen (BO-04, DR06): change an order before pickup. The form starts as the order is stored; "See the new price" asks PATCH /v1/orders/{id}
 * with a null total (nothing is written), the panel shows what changes and both totals, "Confirm" sends the same fields with the total
 * of that answer. Any edit of the form clears the preview. Not on the form: the customer, the sender's phone, the payment, the COD and
 * the number of parcels (the API does not change them). Fields the order does not return start empty, and empty means "unchanged".
 */
export function EditOrderScreen({ id }: { id: string }) {
  const role = useRole();
  const t = useTranslations("backoffice.orders.edit");
  // Until the role is known nothing is drawn and nothing is asked of the API; a role without DR06 gets the refused page and no read.
  if (role === null)
    return (
      <>
        <PageHeader title={t("title")} />
        <Loading>{t("loading")}</Loading>
      </>
    );
  return hasAccess(role, ["DR06"]) ? <WithData id={id} /> : <ForbiddenPage />;
}

/** DR06: an order outside logistics' own work can still be changed, by an agent: it has its own words. */
const blocked = (role: BackofficeRole, status: OrderStatus) =>
  inOwnWork(role, status) ? "notEditable" : "notYours";

type Catalog = Extract<Awaited<ReturnType<typeof fetchCatalog>>, { status: "ok" }>["catalog"];

function WithData({ id }: { id: string }) {
  const t = useTranslations("backoffice.orders.edit");
  const detail = useTranslations("backoffice.orders.detail");
  const role = useRole();
  const order = useRead((client) => fetchOrder(client, id), id);
  const catalog = useRead((client) => fetchCatalog(client), `catalog-${id}`);
  const back = (
    <Link href={`/commandes/${id}`} className="text-sm font-semibold text-orange-dark">
      {t("back")}
    </Link>
  );
  const retry = () => {
    order.reload();
    catalog.reload();
  };
  const [first, second] = [order.answer, catalog.answer];
  if (first?.status === "forbidden" || second?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      {back}
      {first === null || second === null ? (
        <>
          <PageHeader title={t("title")} />
          <Loading>{t("loading")}</Loading>
        </>
      ) : first.status === "notFound" ? (
        <>
          <PageHeader title={detail("notFound.title")} />
          <Card>
            <p className="text-muted">{detail("notFound.text")}</p>
          </Card>
        </>
      ) : first.status !== "ok" || second.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={retry} />
      ) : role !== null && !canEdit(role, first.order.status) ? (
        <>
          <PageHeader title={t("title")} />
          <Card>
            <h2 className="text-h4">{t(`${blocked(role, first.order.status)}.title`)}</h2>
            <p className="mt-2 text-muted">{t(`${blocked(role, first.order.status)}.text`)}</p>
          </Card>
        </>
      ) : (
        <EditFormScreen order={first.order} catalog={second.catalog} />
      )}
    </>
  );
}

type Step = "preview" | "confirm";
type Alerted =
  | "notEditable"
  | "missionOpen"
  | "quoteChanged"
  | TotalRefusal
  | "invalid"
  | "rejected"
  | "unavailable";
type Preview = { key: string; result: OrderEditResult };

function EditFormScreen({ order, catalog }: { order: OrderDetail; catalog: Catalog }) {
  const t = useTranslations("backoffice.orders.edit");
  const phoneOrder = useTranslations("backoffice.orders.phoneOrder");
  const errors = useTranslations("forms.errors");
  const sender = useTranslations("order.sender");
  const recipient = useTranslations("order.recipient");
  const parcel = useTranslations("order.parcel");
  const service = useTranslations("order.service");
  const offers = useTranslations("offers");
  const offerDelay = useOfferDelay(catalog.terms);
  const address = useTranslations("order.address");
  const lines = useTranslations("orders.detail.priceLines");
  const detail = useTranslations("backoffice.orders.detail");
  const surchargeRows = useSurchargeRows();
  const locale = useLocale() as Locale;
  const { client, reload: reloadSession } = useSession();
  const slotLabelOf = useSlotLabel();

  const [form, setForm] = useState<EditForm>(() => initialForm(order, locale));
  const [now, setNow] = useState(() => Date.now());
  const [shown, setShown] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [nothing, setNothing] = useState<string | null>(null);
  const [busy, setBusy] = useState<Step | null>(null);
  const [alerted, setAlerted] = useState<Alerted | null>(null);
  const [refused, setRefused] = useState<{ key: string; problems: EditRefusals } | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [gone, setGone] = useState(false);
  const [done, setDone] = useState<OrderEditResult | null>(null);
  const doneRef = useRef<HTMLDivElement>(null);

  const slots = useMemo(() => slotOptions(now), [now]);
  const slotLabel = slotLabelOf(now);
  const zones = useMemo(
    () =>
      zoneOptions(catalog.zones, locale, (name, governorate) =>
        phoneOrder("zoneLabel", { name, governorate }),
      ),
    [catalog.zones, locale, phoneOrder],
  );
  const found = editProblems(form, { order, locale, slots });
  const body = Object.keys(found).length === 0 ? editBody(form, order, locale, slots) : null;
  const key = body === null ? null : JSON.stringify(body);
  const current = preview !== null && preview.key === key ? preview.result : null;
  const fieldRefused = refused !== null && refused.key === key ? refused.problems : {};

  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  if (forbidden) return <ForbiddenPage />;
  if (gone)
    return (
      <>
        <PageHeader title={detail("notFound.title")} />
        <Card>
          <p className="text-muted">{detail("notFound.text")}</p>
        </Card>
      </>
    );

  const err = (field: string) => {
    const code = shown ? found[field] : undefined;
    return code ? errors(code) : undefined;
  };
  const refusedText = (field: string): string | undefined => {
    const refusal = fieldRefused[field];
    if (!refusal) return undefined;
    switch (refusal) {
      case "outOfZone":
        return address("outOfZone");
      case "slotPast":
        return errors("slotPast");
      case "addressUnconfirmed":
      case "parcelCountChanged":
      case "tooHeavy":
        return t(`errors.${refusal}`);
      default:
        return t("errors.invalid");
    }
  };
  const setSender = (patch: Partial<EditForm["sender"]>) =>
    setForm((f) => ({ ...f, sender: { ...f.sender, ...patch } }));
  const setRecipient = (patch: Partial<EditForm["recipient"]>) =>
    setForm((f) => ({ ...f, recipient: { ...f.recipient, ...patch } }));
  const patch = (next: Partial<EditForm>) => setForm((f) => ({ ...f, ...next }));

  const send = (step: Step) => {
    if (busy !== null) return;
    setAlerted(null);
    setShown(true);
    setNow(Date.now());
    if (body === null || key === null) return;
    if (isEmptyEdit(body)) {
      setNothing(key);
      setPreview(null);
      return;
    }
    if (step === "confirm" && current === null) return;
    setNothing(null);
    setBusy(step);
    const total = step === "confirm" && current ? current.total_millimes : null;
    void editOrder(client, order.id, body, total).then((answer) => {
      setBusy(null);
      switch (answer.status) {
        case "ok":
          if (step === "confirm" && answer.result.applied) setDone(answer.result);
          else setPreview({ key, result: answer.result });
          return;
        case "unauthorized":
          return reloadSession();
        case "forbidden":
          return setForbidden(true);
        case "notFound":
          return setGone(true);
        case "refused": {
          setPreview(null);
          const { status, quote, form: other, ...onFields } = answer.problems;
          if (status) return setAlerted(status === "missionOpen" ? "missionOpen" : "notEditable");
          if (quote)
            return setAlerted(TOTAL_REFUSALS.find((reason) => reason === quote) ?? "quoteChanged");
          setRefused({ key, problems: onFields as EditRefusals });
          if (other || Object.keys(onFields).length === 0) setAlerted("invalid");
          return;
        }
        case "rejected":
          return setAlerted("rejected");
        default:
          // A cut or a 5xx: the preview stays, so the same body and total go again (the route replays by state).
          return setAlerted("unavailable");
      }
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    send("preview");
  };

  if (done)
    return (
      <>
        <PageHeader title={t("title")} />
        <div
          ref={doneRef}
          tabIndex={-1}
          role="status"
          className="flex flex-col items-start gap-2 rounded-lg bg-success-light px-3.5 py-3 text-sm text-alert-success outline-none"
        >
          <b>{t("success.title")}</b>
          <span>
            {t.rich("success.text", { total: () => <Money millimes={done.total_millimes} /> })}
          </span>
          <Button as={Link} href={`/commandes/${order.id}`} size="sm" variant="secondary">
            {t("back")}
          </Button>
        </div>
      </>
    );

  const changeLabel = (name: string) => {
    const field = `fields.${name.replace(/\./g, "_")}`;
    return t.has(field as never) ? t(field as never) : name;
  };
  const n = form.weights.length;

  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t.rich("forOrder", { code: () => <Ltr>{order.tracking_number}</Ltr> })}
      />
      {alerted ? <Alert tone="error">{t(`errors.${alerted}`)}</Alert> : null}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <form id="eo-form" onSubmit={submit} noValidate className="flex min-w-0 flex-col gap-6">
          <fieldset
            disabled={busy !== null}
            className="m-0 flex min-w-0 flex-col gap-6 border-0 p-0"
          >
            <div className="grid gap-6 md:grid-cols-2">
              <Card as="section" aria-labelledby="eo-pickup" className="flex flex-col gap-4">
                <h2 id="eo-pickup" className="text-h4">
                  {phoneOrder("sections.pickup")}
                </h2>
                <Field label={phoneOrder("pickup.name")} required error={err("senderName")}>
                  <Input
                    autoComplete="off"
                    value={form.sender.name}
                    onChange={(e) => setSender({ name: e.target.value })}
                  />
                </Field>
                <Field
                  label={sender("address")}
                  required
                  hint={t("addressHint")}
                  error={err("senderAddress") ?? refusedText("senderAddress")}
                >
                  <Input
                    autoComplete="off"
                    value={form.sender.address}
                    onChange={(e) => setSender({ address: e.target.value })}
                  />
                </Field>
                <Field label={sender("landmark")} hint={t("landmarkHint")}>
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
                  hint={t("unchanged")}
                  error={err("senderSlot") ?? refusedText("senderSlot")}
                >
                  <SlotSelect
                    slots={slots}
                    placeholder={t("unchangedOption")}
                    label={slotLabel}
                    value={form.sender.slotId}
                    onChange={(slotId) => setSender({ slotId })}
                  />
                </Field>
                <p className="text-sm text-muted">
                  {t.rich("currentSlot", {
                    start: () => <DateTime value={order.pickup_slot.start_at} />,
                    end: () => <DateTime value={order.pickup_slot.end_at} style="time" />,
                  })}
                </p>
                <p className="text-2xs text-muted">{phoneOrder("pickup.slotsProvisional")}</p>
              </Card>

              <Card as="section" aria-labelledby="eo-delivery" className="flex flex-col gap-4">
                <h2 id="eo-delivery" className="text-h4">
                  {phoneOrder("sections.delivery")}
                </h2>
                <Field label={recipient("name")} required error={err("recipientName")}>
                  <Input
                    autoComplete="off"
                    value={form.recipient.name}
                    onChange={(e) => setRecipient({ name: e.target.value })}
                  />
                </Field>
                <Field
                  label={recipient("phone")}
                  required
                  hint={t("phoneHint")}
                  error={err("recipientPhone")}
                >
                  <Input
                    type="tel"
                    dir="ltr"
                    autoComplete="off"
                    inputMode="tel"
                    value={form.recipient.phone}
                    onChange={(e) => setRecipient({ phone: e.target.value })}
                  />
                </Field>
                <Field
                  label={recipient("address")}
                  required
                  hint={t("addressHint")}
                  error={err("recipientAddress") ?? refusedText("recipientAddress")}
                >
                  <Input
                    autoComplete="off"
                    value={form.recipient.address}
                    onChange={(e) => setRecipient({ address: e.target.value })}
                  />
                </Field>
                <Field label={recipient("landmark")} hint={t("landmarkHint")}>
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
                <Field label={recipient("instructions")} hint={t("unchanged")}>
                  <Textarea
                    value={form.recipient.instructions}
                    onChange={(e) => setRecipient({ instructions: e.target.value })}
                  />
                </Field>
                <Field label={recipient("smsLanguage")} hint={t("unchanged")}>
                  <Select
                    value={form.recipient.smsLocale}
                    onChange={(e) =>
                      setRecipient({
                        smsLocale: e.target.value as EditForm["recipient"]["smsLocale"],
                      })
                    }
                  >
                    <option value="">{t("unchangedOption")}</option>
                    {(["fr", "ar", "en"] as const).map((code) => (
                      <option key={code} value={code}>
                        {recipient(`languages.${code}`)}
                      </option>
                    ))}
                  </Select>
                </Field>
              </Card>
            </div>

            <Card as="section" aria-labelledby="eo-parcels" className="flex flex-col gap-4">
              <h2 id="eo-parcels" className="text-h4">
                {phoneOrder("sections.parcels")}
              </h2>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={parcel("typeLegend")} required>
                  <Select
                    value={form.parcelType}
                    onChange={(e) =>
                      patch({ parcelType: e.target.value as EditForm["parcelType"] })
                    }
                  >
                    {catalog.parcel_types.map((type) => (
                      <option key={type.code} value={type.code}>
                        {parcel(`types.${type.code}.name`)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field
                  label={parcel("count")}
                  hint={t("countFixed")}
                  error={fieldRefused.parcels ? refusedText("parcels") : undefined}
                >
                  <Input dir="ltr" readOnly value={String(n)} onChange={() => undefined} />
                </Field>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                {form.weights.map((weight, i) => (
                  <Field
                    key={`w${i}`}
                    label={n === 1 ? parcel("weight") : parcel("weightN", { n: i + 1 })}
                    required
                    error={err(`weight:${i}`) ?? refusedText(`weight:${i}`)}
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
              </div>
              <Field label={parcel("content")} hint={t("unchanged")}>
                <Input
                  autoComplete="off"
                  value={form.content}
                  onChange={(e) => patch({ content: e.target.value })}
                />
              </Field>
              <Field
                label={parcel("declaredValue")}
                hint={t("unchanged")}
                error={err("declaredValue")}
              >
                <Input
                  dir="ltr"
                  inputMode="decimal"
                  autoComplete="off"
                  value={form.declaredValue}
                  onChange={(e) => patch({ declaredValue: e.target.value })}
                />
              </Field>
              <Field label={parcel("packaging")} hint={t("unchanged")}>
                <Select
                  value={form.packaging}
                  onChange={(e) => patch({ packaging: e.target.value as EditForm["packaging"] })}
                >
                  <option value="">{t("unchangedOption")}</option>
                  <option value="yes">{t("yes")}</option>
                  <option value="no">{t("no")}</option>
                </Select>
              </Field>
              <Checkbox
                label={parcel("fragile")}
                checked={form.fragile}
                onChange={(e) => patch({ fragile: e.target.checked })}
              />
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="mb-1 text-xs font-medium text-ink">{service("legend")}</legend>
                <div className="grid gap-2 sm:grid-cols-3">
                  {catalog.offers.map((offer) => (
                    <RadioCard
                      key={offer.code}
                      name="service"
                      value={offer.code}
                      checked={form.service === offer.code}
                      onChange={() => patch({ service: offer.code })}
                      title={offers(`${offer.code}.name`)}
                      description={offerDelay(offer.code)}
                    />
                  ))}
                </div>
              </fieldset>
              {form.service === "scheduled" ? (
                <Field
                  label={service("slot")}
                  required={order.service !== "scheduled"}
                  hint={order.service === "scheduled" ? t("unchanged") : undefined}
                  error={err("deliverySlot") ?? refusedText("deliverySlot")}
                >
                  <SlotSelect
                    slots={slots}
                    placeholder={
                      order.service === "scheduled"
                        ? t("unchangedOption")
                        : sender("slotPlaceholder")
                    }
                    label={slotLabel}
                    value={form.deliverySlotId}
                    onChange={(deliverySlotId) => patch({ deliverySlotId })}
                  />
                </Field>
              ) : null}
            </Card>
          </fieldset>
        </form>

        <Card
          as="aside"
          aria-labelledby="eo-price"
          className="flex flex-col gap-4 lg:sticky lg:top-18"
        >
          <h2 id="eo-price" className="text-h4">
            {t("price.title")}
          </h2>
          <KeyValue
            items={[
              { term: t("price.previous"), value: <Money millimes={order.total_millimes} /> },
              ...(current
                ? [
                    {
                      term: <b>{t("price.new")}</b>,
                      value: (
                        <b className="text-xl">
                          <Money millimes={current.total_millimes} />
                        </b>
                      ),
                    },
                  ]
                : []),
            ]}
          />
          {current ? (
            <>
              <h3 className="text-sm font-semibold">{t("price.changes")}</h3>
              {current.changed.length > 0 ? (
                <ul className="m-0 list-disc ps-5 text-sm">
                  {current.changed.map((name) => (
                    <li key={name}>{changeLabel(name)}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted">{t("price.noChanges")}</p>
              )}
              <KeyValue
                items={current.lines.flatMap<KeyValueItem>((line) =>
                  // R207: before the change is confirmed, each surcharge on its own row.
                  line.kind === "surcharge" && current.surcharges?.length
                    ? surchargeRows(current.surcharges)
                    : [
                        {
                          term:
                            line.kind === "discount" && order.promo_code ? (
                              <DiscountTerm code={order.promo_code} />
                            ) : (
                              lines(line.kind)
                            ),
                          value:
                            line.millimes === null ? (
                              detail("lineNotConfirmed")
                            ) : (
                              <Money millimes={line.millimes} />
                            ),
                        },
                      ],
                )}
              />
              {current.address_unconfirmed ? (
                <Alert tone="warning">{detail("addressUnconfirmed")}</Alert>
              ) : null}
            </>
          ) : (
            <p className="text-sm text-muted">{t("price.empty")}</p>
          )}
          {nothing !== null && nothing === key ? (
            <p role="status" className="text-sm font-medium">
              {t("price.nothing")}
            </p>
          ) : null}
          {shown && Object.keys(found).length > 0 ? (
            <FieldError>{phoneOrder("fixFields")}</FieldError>
          ) : null}
          <Button
            type="submit"
            form="eo-form"
            variant={current ? "secondary" : "primary"}
            disabled={busy !== null}
            aria-busy={busy === "preview" || undefined}
          >
            {busy === "preview" ? t("price.previewing") : t("price.preview")}
          </Button>
          {current ? (
            <Button
              type="button"
              size="lg"
              fullWidth
              className="h-auto! min-h-12 py-2 text-center whitespace-normal!"
              disabled={busy !== null}
              aria-busy={busy === "confirm" || undefined}
              onClick={() => send("confirm")}
            >
              {/* One element: the button spaces out its children, brackets included. */}
              <span>
                {busy === "confirm"
                  ? t("price.confirming")
                  : t.rich("price.confirm", {
                      total: () => <Money millimes={current.total_millimes} />,
                    })}
              </span>
            </Button>
          ) : null}
          <p className="text-xs text-muted">{t("price.hint")}</p>
          <Button as={Link} href={`/commandes/${order.id}`} variant="ghost" fullWidth>
            {phoneOrder("cancel")}
          </Button>
        </Card>
      </div>
    </>
  );
}
