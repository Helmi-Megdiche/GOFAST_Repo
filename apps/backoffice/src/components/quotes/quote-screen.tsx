"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { formatPhone } from "@fastgo/domain";
import { Alert, Card, KeyValue, Ltr, PageHeader } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { ApiClient } from "@/lib/api";
import { canReadQuotes, fetchQuote, type Quote } from "@/lib/merchant-quotes";
import { fetchCatalog } from "@/lib/phone-order";
import { DateOnly, DateTime, Money, Name } from "../format";
import { LINK, useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { Fees, Prices } from "../pricing/grid-detail";
import type { Catalog } from "../pricing/shared";
import { QuoteActions } from "./quote-actions";
import { QuoteBadges } from "./shared";

/** A25 (GES-10, DR14): one quote, its history and what can be done with it. */
export function QuoteScreen({ id }: { id: string }) {
  const role = useRole();
  return role && canReadQuotes(role) ? <Read id={id} /> : <ForbiddenPage />;
}

async function load(client: ApiClient, id: string) {
  const [quote, catalog] = await Promise.all([fetchQuote(client, id), fetchCatalog(client)]);
  if (quote.status !== "ok") return quote;
  if (catalog.status !== "ok") return { status: catalog.status };
  return { status: "ok" as const, item: quote.item, catalog: catalog.catalog };
}

function Read({ id }: { id: string }) {
  const t = useTranslations("backoffice.quotes");
  const { answer, reload, refresh } = useRead((client) => load(client, id), `quote:${id}`);
  // What a step answered: shown at once, without a read.
  const [done, setDone] = useState<{ quote: Quote; said: string } | null>(null);
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const back = (
    <Link href="/contrats?onglet=devis" className={LINK}>
      {t("back")}
    </Link>
  );
  if (answer === null)
    return (
      <>
        {back}
        <Loading>{t("detail.loading")}</Loading>
      </>
    );
  if (answer.status === "notFound")
    return (
      <>
        {back}
        <PageHeader title={t("detail.notFound")} />
      </>
    );
  if (answer.status !== "ok" || !("item" in answer))
    return (
      <>
        {back}
        <ReadError message={t("detail.error")} retry={t("retry")} onRetry={reload} />
      </>
    );
  return (
    <Detail
      quote={done?.quote ?? answer.item}
      catalog={answer.catalog}
      said={done?.said}
      back={back}
      onDone={(quote, said) => setDone({ quote, said })}
      // A refusal means the quote on screen is old.
      onStale={() => {
        setDone(null);
        refresh();
      }}
    />
  );
}

function Detail({
  quote,
  catalog,
  said,
  back,
  onDone,
  onStale,
}: {
  quote: Quote;
  catalog: Catalog;
  said: string | undefined;
  back: React.ReactNode;
  onDone: (quote: Quote, said: string) => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.quotes");
  const d = useTranslations("backoffice.quotes.detail");
  const contracts = useTranslations("backoffice.contracts.create");
  const approve = useTranslations("backoffice.contracts.approve");
  const invoice = useTranslations("backoffice.invoices.detail.placeholders");
  return (
    <>
      <PageHeader
        // The title is plain text: the isolate marks keep the number left-to-right in Arabic.
        title={d("title", { number: `\u2066${quote.number}\u2069` })}
        subtitle={<Name>{quote.shop}</Name>}
        actions={
          <>
            <QuoteBadges quote={quote} />
            {back}
          </>
        }
      />
      {said ? <Alert tone="success">{said}</Alert> : null}
      {quote.expired ? <Alert tone="warning">{d("expired")}</Alert> : null}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-5">
          <div className="grid items-start gap-5 md:grid-cols-2">
            <Card as="section" aria-labelledby="quote-who" className="flex min-w-0 flex-col gap-3">
              <h2 id="quote-who" className="text-h4">
                {t("form.who")}
              </h2>
              <KeyValue
                items={[
                  { term: d("shop"), value: <Name>{quote.shop}</Name> },
                  {
                    term: d("company"),
                    value: quote.company_name ? <Name>{quote.company_name}</Name> : d("noCompany"),
                  },
                  {
                    term: d("phone"),
                    value: <Ltr>{formatPhone(quote.phone) || quote.phone}</Ltr>,
                  },
                  {
                    term: d("email"),
                    value: quote.email ? (
                      <Ltr className="break-all">{quote.email}</Ltr>
                    ) : (
                      d("noEmail")
                    ),
                  },
                  { term: d("validUntil"), value: <DateOnly value={quote.valid_until} /> },
                  ...(quote.ticket_ref
                    ? [
                        {
                          term: d("request"),
                          value: (
                            <Link href={`/reclamations/${quote.ticket_ref}`} className={LINK}>
                              <Ltr mono>{quote.ticket_ref}</Ltr>
                            </Link>
                          ),
                        },
                      ]
                    : []),
                ]}
              />
            </Card>
            <Card
              as="section"
              aria-labelledby="quote-terms"
              className="flex min-w-0 flex-col gap-3"
            >
              <h2 id="quote-terms" className="text-h4">
                {t("form.terms")}
              </h2>
              <KeyValue
                items={[
                  {
                    term: d("limit"),
                    value: <Money millimes={quote.terms.credit_limit_millimes} />,
                  },
                  {
                    term: contracts("terms"),
                    value: <Ltr>{quote.terms.payment_terms_days}</Ltr>,
                  },
                  { term: contracts("cycle"), value: contracts("cycleText") },
                  {
                    term: approve("offsets"),
                    value: approve(quote.terms.cod_offsets_overdue ? "offsetsYes" : "offsetsNo"),
                  },
                ]}
              />
            </Card>
          </div>
          <Card as="section" flush aria-labelledby="quote-prices" className="min-w-0">
            <h2 id="quote-prices" className="px-5 pt-5 pb-3 text-h4">
              {d("prices")}
            </h2>
            <Prices grid={quote} catalog={catalog} diff={null} />
            <div className="grid gap-5 border-t border-line p-5 md:grid-cols-2">
              <Fees grid={quote} diff={null} />
              <div className="flex min-w-0 flex-col gap-2">
                <h3 className="text-sm font-semibold text-ink">{d("taxes")}</h3>
                <KeyValue
                  items={[
                    { term: d("vat"), value: <Ltr>{invoice("vat")}</Ltr> },
                    { term: d("stamp"), value: <Ltr>{invoice("stamp")}</Ltr> },
                  ]}
                />
              </div>
            </div>
          </Card>
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <QuoteActions quote={quote} onDone={onDone} onStale={onStale} />
          <History quote={quote} />
        </div>
      </div>
    </>
  );
}

/** Who did what, and when (CC4). */
function History({ quote }: { quote: Quote }) {
  const t = useTranslations("backoffice.quotes");
  const h = useTranslations("backoffice.quotes.history");
  const who = (name: string | null, at: string | null) =>
    h.rich("byOn", {
      name: () => <Name>{name ?? t("list.nameMissing")}</Name>,
      date: () => (at ? <DateTime value={at} /> : null),
    });
  const answered =
    quote.status === "contracted"
      ? "accepted"
      : quote.status === "draft" || quote.status === "approved"
        ? null
        : quote.status;
  const entries: [string, React.ReactNode][] = [
    [h("prepared"), who(quote.created_by_name, quote.created_at)],
    ...(quote.approved_at
      ? [
          [h("approved"), who(quote.approved_by_name, quote.approved_at)] as [
            string,
            React.ReactNode,
          ],
        ]
      : []),
    ...(answered && quote.closed_at
      ? [[h(answered), who(quote.closed_by_name, quote.closed_at)] as [string, React.ReactNode]]
      : []),
    // The API keeps the date of the contract, not who made it.
    ...(quote.contracted_at
      ? [
          [h("contracted"), <DateTime key="at" value={quote.contracted_at} />] as [
            string,
            React.ReactNode,
          ],
        ]
      : []),
  ];
  return (
    <Card as="section" aria-labelledby="quote-history" className="flex flex-col gap-3">
      <h2 id="quote-history" className="text-h4">
        {h("title")}
      </h2>
      <dl className="flex flex-col gap-3 text-sm">
        {entries.map(([term, value]) => (
          <div key={term}>
            <dt className="text-muted">{term}</dt>
            <dd className="font-medium">{value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
