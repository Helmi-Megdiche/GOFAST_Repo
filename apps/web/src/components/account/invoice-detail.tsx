"use client";

import { Fragment } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatMonth, type Locale } from "@fastgo/i18n";
import {
  Alert,
  Badge,
  Button,
  Card,
  Icon,
  KeyValue,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { ApiFileButton } from "@/components/api-file";
import { DateTime, Money } from "@/components/money";
import { Day } from "@/components/pro/parts";
import { Link } from "@/i18n/navigation";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { invoicesPort } from "@/lib/data";
import {
  type CreditNoteDetail,
  type InvoiceDetail,
  type InvoiceLineView,
} from "@/lib/data/invoices";
import { invoiceLineLabelKey, transportMillimes } from "@/lib/data/invoice-model";
import { InvoiceStatusBadge } from "./invoices-list";
import { useLoader } from "./use-loader";

/** A monthly invoice can carry hundreds of orders: over this many, their number is shown, not their list. */
const ORDER_LINKS_MAX = 5;

/**
 * C05 (ESP-05): one invoice or credit note of the account. The buyer is read from the snapshot only. `hideBackLink` is for a
 * screen with its own back button (the app). `space` says where its links go (RC4).
 */
export function InvoiceDetailView({
  number,
  hideBackLink = false,
  space = "customer",
}: {
  number: string;
  hideBackLink?: boolean;
  space?: OrderSpace;
}) {
  const t = useTranslations("invoices.detail");
  const locale = useLocale();
  const port = invoicesPort(undefined, locale);
  const { state, reload } = useLoader(
    (session) => port.get(session, number),
    `${number}|${locale}`,
  );
  const example = port.kind === "mock";
  const { invoices, merchant } = ORDER_SPACES[space];

  if (state.status === "loading") {
    return (
      <p aria-busy="true" className="text-muted">
        {t("loading")}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <Alert tone="error">
        <span className="flex flex-col items-start gap-2">
          {t("error.title")}
          <Button size="sm" variant="secondary" onClick={reload}>
            {t("error.retry")}
          </Button>
        </span>
      </Alert>
    );
  }
  const result = state.data;
  if (result.status === "notFound") {
    return (
      <Card className="flex flex-col items-start gap-3">
        <h2 className="text-h4">{t("notFound.title")}</h2>
        <p className="text-muted">{t(merchant ? "notFound.textCompany" : "notFound.text")}</p>
        <Button as={Link} href={invoices} variant="secondary">
          {t("back")}
        </Button>
      </Card>
    );
  }
  return result.kind === "invoice" ? (
    <InvoiceView invoice={result.invoice} example={example} back={!hideBackLink} space={space} />
  ) : (
    <CreditNoteView note={result.creditNote} example={example} back={!hideBackLink} space={space} />
  );
}

function BackLink({ space }: { space: OrderSpace }) {
  const t = useTranslations("invoices.detail");
  return (
    <Link href={ORDER_SPACES[space].invoices} className="text-sm font-semibold text-orange-dark">
      {t("back")}
    </Link>
  );
}

type ViewProps = { example: boolean; back: boolean; space: OrderSpace };

function InvoiceView({ invoice, example, back, space }: { invoice: InvoiceDetail } & ViewProps) {
  const t = useTranslations("invoices.detail");
  const l = useTranslations("invoices.detail.lines");
  const o = useTranslations("offers");
  const p = useTranslations("placeholders");
  const e = useTranslations("invoices");
  const price = useTranslations("order.price.lines");
  const surchargeName = useTranslations("order.price.surchargeNames");
  const locale = useLocale() as Locale;
  const { base, claims, invoices } = ORDER_SPACES[space];
  const lineLabel = (line: InvoiceLineView): string => {
    const key = invoiceLineLabelKey(line.kind);
    if (key === "returnFee") return l(key, { index: line.parcelIndex ?? 1 });
    if (key !== "freight") return l(key);
    const service = o(`${line.service}.name`);
    return line.parcelIndex === null
      ? l("freight", { service })
      : l("freightParcel", { service, index: line.parcelIndex });
  };
  return (
    <div className="flex flex-col gap-6">
      {back ? <BackLink space={space} /> : null}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col items-start gap-2">
          <h2 className="text-2xl font-semibold text-ink">
            {t.rich("heading", { num: () => <Ltr mono>{invoice.number}</Ltr> })}
          </h2>
          <InvoiceStatusBadge status={invoice.status} />
        </div>
        <div className="flex flex-wrap gap-3">
          <ApiFileButton
            href={invoice.pdfHref}
            fileName={`${invoice.number}.pdf`}
            variant="secondary"
          >
            <Icon name="dl" />
            {t("downloadInvoice")}
          </ApiFileButton>
          {invoice.receiptHref ? (
            <ApiFileButton
              href={invoice.receiptHref}
              fileName={`receipt-${invoice.number}.pdf`}
              variant="secondary"
            >
              <Icon name="dl" />
              {t("downloadReceipt")}
            </ApiFileButton>
          ) : null}
        </div>
      </div>

      <div className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_340px]">
        <Card className="flex min-w-0 flex-col gap-6">
          <KeyValue
            items={[
              { term: t("issuedOn"), value: <DateTime value={invoice.issuedAt} style="date" /> },
              ...(invoice.period
                ? [{ term: t("period"), value: <span>{formatMonth(invoice.period, locale)}</span> }]
                : []),
              ...(invoice.dueOn
                ? [
                    {
                      term: t("dueOn"),
                      value: (
                        <span className="flex flex-col items-end gap-1">
                          <span className="whitespace-nowrap">
                            <Day value={invoice.dueOn} />
                          </span>
                          {invoice.overdue ? (
                            <Badge tone="danger" icon="warn">
                              {t("overdue")}
                            </Badge>
                          ) : null}
                        </span>
                      ),
                    },
                  ]
                : []),
              {
                term: t("issuer"),
                value: (
                  <span className="flex flex-col items-end">
                    {t("issuerName")}
                    <span>{p("address")}</span>
                    <span>{t("issuerTaxId", { value: p("taxId") })}</span>
                  </span>
                ),
              },
              {
                term: t("buyer"),
                value: (
                  <span className="flex flex-col items-end">
                    <bdi>{invoice.buyer.name}</bdi>
                    {invoice.buyer.address ? <bdi>{invoice.buyer.address}</bdi> : null}
                    {invoice.buyer.taxNumber ? (
                      <span>
                        {t.rich("buyerTaxId", { num: () => <Ltr>{invoice.buyer.taxNumber}</Ltr> })}
                      </span>
                    ) : null}
                  </span>
                ),
              },
              {
                term: t("orders"),
                value:
                  invoice.orderCodes.length > ORDER_LINKS_MAX ? (
                    <span>{t("ordersCount", { count: invoice.orderCodes.length })}</span>
                  ) : (
                    <span className="flex flex-col items-end">
                      {invoice.orderCodes.map((code) => (
                        <Link
                          key={code}
                          href={`${base}/${code}`}
                          className="inline-flex min-h-6 items-center text-orange-dark"
                        >
                          <Ltr mono>{code}</Ltr>
                        </Link>
                      ))}
                    </span>
                  ),
              },
            ]}
          />

          <Table label={l("caption")} caption={l("caption")}>
            <THead>
              <Tr>
                <Th>{l("service")}</Th>
                <Th alignEnd>{l("amount")}</Th>
              </Tr>
            </THead>
            <TBody>
              {invoice.lines.map((line, index) => (
                <Fragment key={index}>
                  <Tr>
                    <Td>
                      <span className="flex flex-col">
                        {lineLabel(line)}
                        <Link
                          href={`${base}/${line.orderCode}`}
                          className="inline-flex min-h-6 items-center self-start text-xs text-orange-dark underline"
                        >
                          <Ltr mono>{line.orderCode}</Ltr>
                        </Link>
                      </span>
                    </Td>
                    <Td alignEnd>
                      {/* CMD-10, R207: the transport alone, then each surcharge, then the discount. */}
                      <Money millimes={transportMillimes(line)} />
                    </Td>
                  </Tr>
                  {line.surcharges?.map((part) => (
                    <Tr key={part.code}>
                      <Td>
                        {price("namedSurcharge", {
                          name: surchargeName(part.code),
                        })}
                      </Td>
                      <Td alignEnd>
                        <Money millimes={part.millimes} />
                      </Td>
                    </Tr>
                  ))}
                  {line.discountMillimes ? (
                    <Tr>
                      <Td>{price("discount")}</Td>
                      <Td alignEnd>
                        <Money millimes={-line.discountMillimes} />
                      </Td>
                    </Tr>
                  ) : null}
                </Fragment>
              ))}
            </TBody>
          </Table>

          <KeyValue
            items={[
              { term: t("totals.subtotal"), value: <Money millimes={invoice.netMillimes} /> },
              {
                term: t("totals.vat"),
                value:
                  invoice.vatMillimes === null ? (
                    <span>{p("vat")}</span>
                  ) : (
                    <Money millimes={invoice.vatMillimes} />
                  ),
              },
              {
                term: t("totals.stamp"),
                value:
                  invoice.stampMillimes === null ? (
                    <span>{p("stamp")}</span>
                  ) : (
                    <Money millimes={invoice.stampMillimes} />
                  ),
              },
              {
                term: <strong className="text-ink">{t("totals.total")}</strong>,
                value: (
                  <strong>
                    <Money millimes={invoice.totalMillimes} />
                  </strong>
                ),
              },
            ]}
          />
          {example ? <p className="text-sm text-muted">{e("example")}</p> : null}
        </Card>

        <div className="flex min-w-0 flex-col gap-4">
          <Card className="flex flex-col gap-3">
            <KeyValue
              items={[
                { term: t("status"), value: <InvoiceStatusBadge status={invoice.status} /> },
                ...(invoice.paidAt
                  ? [{ term: t("paidOn"), value: <DateTime value={invoice.paidAt} style="date" /> }]
                  : []),
                ...(invoice.dueMillimes > 0
                  ? [{ term: t("due"), value: <Money millimes={invoice.dueMillimes} /> }]
                  : []),
              ]}
            />
            {invoice.receiptHref ? <p className="text-sm text-muted">{t("receipt")}</p> : null}
          </Card>

          {invoice.ttn ? (
            <Card className="flex flex-col gap-2">
              <p className="font-medium">{t("ttn.registered")}</p>
              <p className="text-sm">
                {t.rich("ttn.id", { num: () => <Ltr>{invoice.ttn?.id}</Ltr> })}
              </p>
              {/* A stand-in box: the real QR is printed on the PDF. */}
              {example ? (
                <div
                  role="img"
                  aria-label={t("ttn.qr")}
                  className="flex size-28 items-center justify-center rounded-md border border-line text-center text-2xs text-muted"
                >
                  {t("ttn.qr")}
                </div>
              ) : null}
            </Card>
          ) : null}

          {invoice.creditNotes.length > 0 ? (
            <Card className="flex flex-col gap-2">
              <h3 className="text-h5">{t("creditNotes.title")}</h3>
              <ul className="flex flex-col gap-2">
                {invoice.creditNotes.map((note) => (
                  <li key={note.number} className="flex flex-col gap-0.5 text-sm">
                    <Link href={`${invoices}/${note.number}`} className="text-orange-dark">
                      {t.rich("creditNotes.item", {
                        num: () => <Ltr mono>{note.number}</Ltr>,
                      })}
                    </Link>
                    <KeyValue
                      items={[
                        {
                          term: t("creditNotes.amount"),
                          value: <Money millimes={-note.totalMillimes} />,
                        },
                      ]}
                    />
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}

          <Button
            as={Link}
            href={{ pathname: `${claims}/nouvelle`, query: { facture: invoice.number } }}
            variant="secondary"
          >
            {t("contest")}
          </Button>
          {example ? <p className="text-xs text-muted">{t("exampleFiles")}</p> : null}
        </div>
      </div>
    </div>
  );
}

function CreditNoteView({ note, example, back, space }: { note: CreditNoteDetail } & ViewProps) {
  const t = useTranslations("invoices.creditNote");
  const d = useTranslations("invoices.detail");
  const e = useTranslations("invoices");
  return (
    <div className="flex flex-col gap-6">
      {back ? <BackLink space={space} /> : null}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <h2 className="text-2xl font-semibold text-ink">
          {t.rich("heading", { num: () => <Ltr mono>{note.number}</Ltr> })}
        </h2>
        <ApiFileButton href={note.pdfHref} fileName={`${note.number}.pdf`} variant="secondary">
          <Icon name="dl" />
          {t("download")}
        </ApiFileButton>
      </div>
      <Card className="flex max-w-xl flex-col gap-4">
        <KeyValue
          items={[
            { term: t("issuedOn"), value: <DateTime value={note.issuedAt} style="date" /> },
            { term: t("amount"), value: <Money millimes={-note.totalMillimes} /> },
          ]}
        />
        <Link
          href={`${ORDER_SPACES[space].invoices}/${note.invoiceNumber}`}
          className="text-orange-dark"
        >
          {t.rich("of", { num: () => <Ltr mono>{note.invoiceNumber}</Ltr> })}
        </Link>
        {example ? (
          <>
            <p className="text-sm text-muted">{e("example")}</p>
            <p className="text-xs text-muted">{d("exampleFiles")}</p>
          </>
        ) : null}
      </Card>
    </div>
  );
}
