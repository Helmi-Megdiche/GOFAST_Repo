"use client";

import { useTranslations } from "next-intl";
import type { BackofficeRole } from "@fastgo/domain";
import { Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canSeePayments, fetchInvoices, fetchPayments, type Payment } from "@/lib/invoices";
import { DateOnly, Money } from "../format";
import { InvoiceTable } from "../invoices/invoices-screen";
import { PaymentStatusBadge } from "../invoices/shared";
import { MoreFooter, usePagedList } from "../list";
import { LINK, SectionCard } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";

/** A11 "Factures et règlements": the invoices of one customer (DR25) and, for the accountant only, their payments (DR26). No total. */
export function CustomerInvoices({ id, role }: { id: string; role: BackofficeRole }) {
  return (
    <>
      <Invoices id={id} />
      {canSeePayments(role) ? <Payments id={id} /> : null}
    </>
  );
}

function Invoices({ id }: { id: string }) {
  const t = useTranslations("backoffice.invoices");
  const client = useTranslations("backoffice.client");
  const query = { customer_record_id: id };
  const { answer, reload } = useRead((api) => fetchInvoices(api, query), `invoices of ${id}`);
  return (
    <SectionCard id="invoices-title" title={t("title")}>
      {answer === null ? (
        <div className="p-5">
          <Loading>{t("loading")}</Loading>
        </div>
      ) : answer.status !== "ok" ? (
        <div className="p-5">
          <ReadError message={t("error")} retry={client("retry")} onRetry={reload} />
        </div>
      ) : (
        <InvoiceTable
          answer={answer}
          query={query}
          ofCustomer={{ empty: client("invoices.empty") }}
        />
      )}
    </SectionCard>
  );
}

function Payments({ id }: { id: string }) {
  const t = useTranslations("backoffice.payments");
  const client = useTranslations("backoffice.client");
  const { answer, reload } = useRead(
    (api) => fetchPayments(api, { customer_record_id: id }),
    `payments of ${id}`,
  );
  return (
    <SectionCard
      id="payments-title"
      title={t("title")}
      actions={
        <Link href="/reglements" className={`text-sm ${LINK}`}>
          {client("payments.all")}
        </Link>
      }
    >
      {answer === null ? (
        <div className="p-5">
          <Loading>{t("loading")}</Loading>
        </div>
      ) : answer.status !== "ok" ? (
        <div className="p-5">
          <ReadError message={t("error")} retry={client("retry")} onRetry={reload} />
        </div>
      ) : (
        <PaymentList id={id} answer={answer} />
      )}
    </SectionCard>
  );
}

function PaymentList({
  id,
  answer,
}: {
  id: string;
  answer: { status: "ok"; items: Payment[]; nextCursor: string | null };
}) {
  const t = useTranslations("backoffice.payments");
  const client = useTranslations("backoffice.client");
  const invoices = useTranslations("backoffice.invoices");
  const paged = usePagedList(answer, (api, cursor) =>
    fetchPayments(api, { customer_record_id: id }, cursor),
  );
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{client("payments.empty")}</p>
      ) : (
        <Table label={client("payments.caption")} caption={client("payments.caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.date")}</Th>
              <Th>{client("payments.invoice")}</Th>
              <Th>{t("columns.mode")}</Th>
              <Th>{t("columns.reference")}</Th>
              <Th alignEnd>{t("columns.amount")}</Th>
              <Th>{t("columns.status")}</Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((payment) => (
              <Tr
                key={payment.id}
                tone={payment.status === "canceled" ? "error" : "default"}
                data-payment={payment.id}
              >
                <Td label={t("columns.date")}>
                  <DateOnly value={payment.paid_on} />
                </Td>
                <Td label={client("payments.invoice")}>
                  <Link
                    href={`/factures/${payment.invoice_id}`}
                    aria-label={invoices("openOf", { number: payment.invoice_number })}
                    className={`whitespace-nowrap ${LINK}`}
                  >
                    <Ltr mono>{payment.invoice_number}</Ltr>
                  </Link>
                </Td>
                <Td label={t("columns.mode")}>{t(`methods.${payment.method}`)}</Td>
                <Td label={t("columns.reference")}>
                  {payment.reference ? (
                    <Ltr mono>{payment.reference}</Ltr>
                  ) : (
                    <span className="text-muted">{t("noReference")}</span>
                  )}
                </Td>
                <Td alignEnd label={t("columns.amount")} className="whitespace-nowrap">
                  <Money millimes={payment.amount_millimes} />
                </Td>
                <Td label={t("columns.status")}>
                  <div className="flex flex-col items-start gap-1">
                    <PaymentStatusBadge status={payment.status} />
                    {payment.status === "canceled" && payment.cancel_reason ? (
                      <span className="text-2xs text-muted">
                        {t.rich("canceledReason", {
                          reason: payment.cancel_reason,
                          b: (chunks) => <b>{chunks}</b>,
                        })}
                      </span>
                    ) : null}
                  </div>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
      <MoreFooter
        count={paged.items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
    </>
  );
}
