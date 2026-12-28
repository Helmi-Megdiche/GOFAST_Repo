"use client";

import { useId, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Card, Checkbox, Field, Input, Ltr, PageHeader } from "@fastgo/ui";
import { Link, useRouter } from "@/i18n/navigation";
import type { ApiClient } from "@/lib/api";
import { fetchTicket } from "@/lib/claims";
import { todayTunis } from "@/lib/dates";
import {
  blankQuoteForm,
  canPrepareQuote,
  createQuote,
  fetchQuote,
  formFromQuote,
  parseQuoteForm,
  type Quote,
  type QuoteErrors,
  type QuoteForm,
  type QuoteRefusal,
} from "@/lib/merchant-quotes";
import type { Company } from "@/lib/merchants";
import { fetchCatalog } from "@/lib/phone-order";
import { fetchPriceLists } from "@/lib/price-grids";
import { CompanyPicker } from "../merchants/contracts";
import { LINK, useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { PriceCards, useFocusInvalid } from "../pricing/price-cards";
import type { Catalog } from "../pricing/shared";
import { StepFields } from "../step-fields";
import { useCreateStepWith } from "../use-step";

/** DR15: the page of a new merchant quote. `?demande=` is the request it answers, `?modele=` the quote it starts from. */
export function NewQuoteScreen() {
  const role = useRole();
  return role && canPrepareQuote(role) ? <NewQuote /> : <ForbiddenPage />;
}

type Start = {
  status: "ok";
  catalog: Catalog;
  form: QuoteForm;
  company: Pick<Company, "id" | "legal_name"> | null;
  /** The quote request the new quote answers, with what the merchant wrote. */
  request: { ref: string; text: string } | null;
  /** The request asked for by the address is not one, or cannot be read. */
  noRequest: boolean;
  noModel: boolean;
};

async function load(
  client: ApiClient,
  ref: string | null,
  model: string | null,
  locale: Locale,
): Promise<Start | { status: "unauthorized" | "forbidden" | "unavailable" }> {
  const [catalog, again] = await Promise.all([
    fetchCatalog(client),
    model ? fetchQuote(client, model) : null,
  ]);
  if (catalog.status !== "ok") return { status: catalog.status };
  if (again && again.status !== "ok" && again.status !== "notFound") return again;
  const quote: Quote | null = again?.status === "ok" ? again.item : null;
  const asked = ref ?? quote?.ticket_ref ?? null;
  const read = asked ? await fetchTicket(client, asked) : null;
  if (read && (read.status === "unauthorized" || read.status === "unavailable"))
    return { status: read.status };
  const ticket = read?.status === "ok" ? read.item : null;
  const contact = ticket?.contact?.request_type === "quote" ? ticket.contact : null;
  const request =
    ticket && contact ? { ref: ticket.ref, text: ticket.messages[0]?.body ?? "" } : null;
  let form: QuoteForm;
  if (quote) form = formFromQuote(quote, locale);
  else {
    const grids = await fetchPriceLists(client, { scope: "general", in_force: true });
    if (grids.status !== "ok")
      return { status: grids.status === "rejected" ? "unavailable" : grids.status };
    form = blankQuoteForm(
      grids.items[0] ?? null,
      locale,
      contact ? { shop: contact.name, phone: contact.phone, email: contact.email } : {},
    );
  }
  return {
    status: "ok",
    catalog: catalog.catalog,
    form,
    company:
      quote?.company_id && quote.company_name
        ? { id: quote.company_id, legal_name: quote.company_name }
        : null,
    request,
    noRequest: asked !== null && request === null,
    noModel: model !== null && quote === null,
  };
}

function NewQuote() {
  const t = useTranslations("backoffice.quotes");
  const locale = useLocale() as Locale;
  const params = useSearchParams();
  const ref = params.get("demande");
  const model = params.get("modele");
  const { answer, reload } = useRead(
    (client) => load(client, ref, model, locale),
    `new-quote:${ref ?? ""}:${model ?? ""}`,
  );
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader
        title={t("new")}
        subtitle={t("form.subtitle")}
        actions={
          <Link href="/contrats?onglet=devis" className={LINK}>
            {t("back")}
          </Link>
        }
      />
      {answer === null ? (
        <Loading>{t("form.loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("form.error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <>
          {answer.noModel ? <Alert tone="warning">{t("form.noModel")}</Alert> : null}
          {answer.noRequest ? <Alert tone="warning">{t("form.noRequest")}</Alert> : null}
          <div
            className={
              answer.request
                ? "grid grid-cols-[minmax(0,1fr)] items-start gap-5 xl:grid-cols-[minmax(0,1fr)_320px]"
                : "min-w-0"
            }
          >
            {answer.request ? <RequestText {...answer.request} /> : null}
            <Form start={answer} />
          </div>
        </>
      )}
    </>
  );
}

/** What the merchant wrote: above the form on a small screen, beside it on a wide one. */
function RequestText({ ref, text }: { ref: string; text: string }) {
  const t = useTranslations("backoffice.quotes.form");
  return (
    <Card
      as="aside"
      aria-labelledby="quote-request"
      className="flex min-w-0 flex-col gap-2 xl:order-last"
    >
      <h2 id="quote-request" className="text-h4">
        {t("request")}
      </h2>
      <p dir="auto" className="text-sm break-words whitespace-pre-wrap text-ink">
        {text}
      </p>
      <Link href={`/reclamations/${ref}`} className={LINK}>
        {t.rich("requestLink", { ref: () => <Ltr mono>{ref}</Ltr> })}
      </Link>
    </Card>
  );
}

function Form({ start }: { start: Start }) {
  const t = useTranslations("backoffice.quotes.form");
  const contracts = useTranslations("backoffice.contracts.create");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const today = todayTunis();
  const [values, setValues] = useState(start.form);
  const [company, setCompany] = useState(start.company);
  const [typed, setTyped] = useState("");
  const [notPicked, setNotPicked] = useState(false);
  // Stays true until the page of the new quote replaces this one: a second click would make a second quote.
  const [made, setMade] = useState(false);
  const [errors, setErrors] = useState<QuoteErrors | null>(null);
  const refusals = useTranslations("backoffice.quotes.errors");
  const step = useCreateStepWith<Quote, QuoteRefusal>((refusal) => refusals(refusal));
  const send = useId();
  const { form, flag } = useFocusInvalid();
  const set = (patch: Partial<QuoteForm>) => setValues((v) => ({ ...v, ...patch }));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = parseQuoteForm(
      values,
      { companyId: company?.id ?? null, ticketRef: start.request?.ref ?? null },
      locale,
      today,
    );
    const loose = company === null && typed.trim() !== "";
    setNotPicked(loose);
    setErrors(parsed.ok ? null : parsed.errors);
    if (!parsed.ok || loose) {
      flag();
      return;
    }
    const done = await step.run(JSON.stringify(parsed.body), (client, key) =>
      createQuote(client, parsed.body, key),
    );
    if (!done) return;
    setMade(true);
    router.push(`/contrats/devis/${done.id}`);
  }

  return (
    <form
      ref={form}
      noValidate
      onSubmit={(e) => void submit(e)}
      className="flex min-w-0 flex-col gap-4"
    >
      <StepFields step={step} send={send} className="flex flex-col gap-4">
        <Card as="section" aria-labelledby="quote-who" className="flex flex-col gap-4">
          <h2 id="quote-who" className="text-h4">
            {t("who")}
          </h2>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <Field
              label={t("shop")}
              required
              error={
                errors?.shop
                  ? t(errors.shop === "required" ? "shopRequired" : "shopTooLong")
                  : undefined
              }
            >
              <Input
                dir="auto"
                autoComplete="off"
                value={values.shop}
                onChange={(e) => set({ shop: e.target.value })}
              />
            </Field>
            <Field
              label={t("phone")}
              required
              error={errors?.phone ? t("phoneInvalid") : undefined}
            >
              <Input
                dir="ltr"
                type="tel"
                autoComplete="off"
                value={values.phone}
                onChange={(e) => set({ phone: e.target.value })}
              />
            </Field>
            <Field label={t("email")} error={errors?.email ? t("emailInvalid") : undefined}>
              <Input
                dir="ltr"
                type="email"
                autoComplete="off"
                value={values.email}
                onChange={(e) => set({ email: e.target.value })}
              />
            </Field>
            <Field
              label={t("validUntil")}
              required
              error={
                errors?.validUntil
                  ? t(errors.validUntil === "past" ? "validPast" : "validRequired")
                  : undefined
              }
            >
              <Input
                type="date"
                dir="ltr"
                min={today}
                value={values.validUntil}
                onChange={(e) => set({ validUntil: e.target.value })}
              />
            </Field>
          </div>
          <div className="flex flex-col gap-1">
            <CompanyPicker
              value={company}
              onPick={setCompany}
              onText={setTyped}
              error={
                notPicked && company === null && typed.trim() !== ""
                  ? t("companyNotPicked")
                  : undefined
              }
              optional
            />
            <p className="text-xs text-muted">{t("companyOptional")}</p>
          </div>
        </Card>
        <Card as="section" aria-labelledby="quote-terms" className="flex flex-col gap-4">
          <h2 id="quote-terms" className="text-h4">
            {t("terms")}
          </h2>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <Field
              label={contracts("limit")}
              required
              error={errors?.limit ? contracts("limitInvalid") : undefined}
            >
              <Input
                dir="ltr"
                inputMode="decimal"
                autoComplete="off"
                value={values.limit}
                onChange={(e) => set({ limit: e.target.value })}
              />
            </Field>
            <Field
              label={contracts("terms")}
              required
              error={errors?.terms ? contracts("termsInvalid") : undefined}
            >
              <Input
                dir="ltr"
                inputMode="numeric"
                autoComplete="off"
                value={values.terms}
                onChange={(e) => set({ terms: e.target.value })}
              />
            </Field>
          </div>
          <p>
            <span className="block text-xs font-medium text-ink">{contracts("cycle")}</span>
            {contracts("cycleText")}
          </p>
          <Checkbox
            label={contracts("offsets")}
            checked={values.offsets}
            onChange={(e) => set({ offsets: e.target.checked })}
          />
        </Card>
        <PriceCards
          lines={values.lines}
          fees={values.fees}
          errors={errors}
          catalog={start.catalog}
          narrow={start.request !== null}
          onChange={set}
          onLineCount={() => setErrors((e) => (e ? { ...e, lines: [], noLines: undefined } : e))}
        />
      </StepFields>
      {step.error ? <Alert tone="error">{step.error}</Alert> : null}
      <Button
        id={send}
        type="submit"
        className="self-start"
        disabled={step.busy || made}
        aria-busy={step.busy || made}
      >
        {step.busy || made ? t("sending") : t("submit")}
      </Button>
    </form>
  );
}
