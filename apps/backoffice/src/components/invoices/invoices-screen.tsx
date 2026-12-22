"use client";

import { useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { isBackofficeRole } from "@fastgo/domain";
import {
  Button,
  Card,
  Chip,
  Field,
  Input,
  Ltr,
  PageHeader,
  Select,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { DateTime, Money } from "@/components/format";
import { Link, usePathname, useRouter } from "@/i18n/navigation";
import {
  creditNoteDate,
  fetchCreditNotes,
  fetchInvoices,
  type CreditNote,
  type InvoiceSummary,
} from "@/lib/invoices";
import {
  CREDIT_STATUSES,
  INVOICE_VIEWS,
  creditNoteQuery,
  filtersToSearch,
  invoiceQuery,
  isInvoiceNumber,
  parseInvoiceFilters,
  readKey,
  withCredit,
  withNumber,
  withView,
  type CreditNoteStatus,
  type InvoiceFilters,
} from "@/lib/invoices-filters";
import { canIssueDrafts } from "@/lib/invoice-drafts";
import { useSession } from "../session";
import { DraftList } from "./draft-list";
import { IssueMonth } from "./issue-month";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { MoreFooter, usePagedList } from "../list";
import { CreditNotePdfLink, CreditStatusBadge, InvoicePdfLink, InvoiceStatusBadge } from "./shared";

/**
 * A19 (FIN-04, FIN-07, DR25): the invoices, newest first. The address is the source of truth: the chip (`vue`), the exact invoice number
 * (`numero`) and, on the credit-note chip, the step (`avoir`). "Non réglées" is the FIN-07 list (unpaid and partial), a list only: no reminder.
 * FIN-02: the "Brouillons" chip lists the monthly drafts of merchants, and the accountant issues the months that are over from the header.
 * Not drawn, because the API does not return it or the ticket leaves it out: the customer name (the list carries `customer_id` only), the tiles,
 * the due date column, the El Fatoora column and the export.
 */
export function InvoicesScreen() {
  const t = useTranslations("backoffice.invoices");
  const params = useSearchParams();
  const filters = parseInvoiceFilters(new URLSearchParams(params.toString()));
  const router = useRouter();
  const pathname = usePathname();
  const go = (next: InvoiceFilters) => {
    const q = filtersToSearch(next);
    router.push(q ? `${pathname}?${q}` : pathname);
  };
  const { state } = useSession();
  const me = state.phase === "ready" ? state.me : null;
  const role = me && isBackofficeRole(me.role) ? me.role : null;
  // Bumped when an issue run ends: the list on screen is read again.
  const [round, setRound] = useState(0);
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          role && canIssueDrafts(role) ? <IssueMonth onDone={() => setRound((n) => n + 1)} /> : null
        }
      />
      <FilterBar filters={filters} onChange={go} />
      {filters.view === "credit" ? (
        <CreditList key={`credit-${round}`} filters={filters} />
      ) : filters.view === "draft" ? (
        <DraftList key={`draft-${round}`} />
      ) : (
        <InvoiceList key={`invoices-${round}`} filters={filters} />
      )}
    </>
  );
}

function FilterBar({
  filters,
  onChange,
}: {
  filters: InvoiceFilters;
  onChange: (next: InvoiceFilters) => void;
}) {
  const t = useTranslations("backoffice.invoices");
  const [text, setText] = useState(filters.number);
  // The field follows the address (a chip or a reset changes it); what is typed is only sent on Search.
  const [seen, setSeen] = useState(filters.number);
  if (seen !== filters.number) {
    setSeen(filters.number);
    setText(filters.number);
  }
  const invalid = text.trim() !== "" && !isInvoiceNumber(text.trim().toUpperCase());
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!invalid) onChange(withNumber(filters, text));
  };
  return (
    <Card as="section" aria-label={t("filtersLabel")} className="flex flex-col gap-3">
      <div role="group" aria-label={t("viewsLabel")} className="flex flex-wrap gap-2">
        {INVOICE_VIEWS.map((view) => (
          <Chip
            key={view}
            aria-pressed={filters.view === view}
            onClick={() => onChange(withView(filters, view))}
          >
            {t(`views.${view}`)}
          </Chip>
        ))}
      </div>
      {filters.view === "credit" ? (
        <Field label={t("credit.statusLabel")} className="max-w-xs">
          <Select
            value={filters.credit ?? ""}
            onChange={(e) =>
              onChange(withCredit(filters, (e.target.value || null) as CreditNoteStatus | null))
            }
          >
            <option value="">{t("credit.all")}</option>
            {CREDIT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`credit.status.${s}`)}
              </option>
            ))}
          </Select>
        </Field>
      ) : filters.view === "draft" ? null : (
        <form onSubmit={submit} noValidate className="flex flex-wrap items-end gap-2">
          <Field
            label={t("numberLabel")}
            hint={t("numberHint")}
            error={invalid ? t("numberInvalid") : undefined}
            className="w-full max-w-xs"
          >
            <Input
              dir="ltr"
              autoComplete="off"
              spellCheck={false}
              placeholder="FAC-2026-0000001"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
          <Button type="submit" variant="secondary" disabled={invalid}>
            {t("search")}
          </Button>
          {filters.number ? (
            <Button type="button" variant="ghost" onClick={() => onChange(withNumber(filters, ""))}>
              {t("reset")}
            </Button>
          ) : null}
        </form>
      )}
    </Card>
  );
}

function InvoiceList({ filters }: { filters: InvoiceFilters }) {
  const t = useTranslations("backoffice.invoices");
  const query = invoiceQuery(filters);
  const { answer, reload } = useRead((client) => fetchInvoices(client, query), readKey(filters));
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />;
  return <InvoiceTable answer={answer} query={query} />;
}

function InvoiceTable({
  answer,
  query,
}: {
  answer: { status: "ok"; items: InvoiceSummary[]; nextCursor: string | null };
  query: ReturnType<typeof invoiceQuery>;
}) {
  const t = useTranslations("backoffice.invoices");
  const paged = usePagedList(answer, (client, cursor) => fetchInvoices(client, query, cursor));
  return (
    <Card flush className="flex min-w-0 flex-col">
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.number")}</Th>
              <Th>{t("columns.date")}</Th>
              <Th alignEnd>{t("columns.total")}</Th>
              <Th alignEnd>{t("columns.due")}</Th>
              <Th>{t("columns.payment")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((invoice) => (
              <Tr key={invoice.id}>
                <Td label={t("columns.number")}>
                  <Ltr mono>{invoice.number}</Ltr>
                </Td>
                <Td label={t("columns.date")}>
                  <DateTime value={invoice.issued_at} style="date" />
                </Td>
                <Td alignEnd label={t("columns.total")}>
                  <Money millimes={invoice.total_millimes} />
                </Td>
                <Td alignEnd label={t("columns.due")}>
                  <Money millimes={invoice.due_millimes} />
                </Td>
                <Td label={t("columns.payment")}>
                  <InvoiceStatusBadge status={invoice.status} />
                </Td>
                <Td label={t("columns.action")}>
                  <div className="flex flex-wrap gap-3">
                    <Link
                      href={`/factures/${invoice.id}`}
                      aria-label={t("openOf", { number: invoice.number })}
                      className="font-semibold text-orange-dark underline"
                    >
                      {t("open")}
                    </Link>
                    <InvoicePdfLink id={invoice.id} number={invoice.number} />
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
    </Card>
  );
}

function CreditList({ filters }: { filters: InvoiceFilters }) {
  const t = useTranslations("backoffice.invoices");
  const query = creditNoteQuery(filters);
  const { answer, reload } = useRead((client) => fetchCreditNotes(client, query), readKey(filters));
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />;
  return <CreditTable answer={answer} query={query} />;
}

function CreditTable({
  answer,
  query,
}: {
  answer: { status: "ok"; items: CreditNote[]; nextCursor: string | null };
  query: ReturnType<typeof creditNoteQuery>;
}) {
  const t = useTranslations("backoffice.invoices");
  const paged = usePagedList(answer, (client, cursor) => fetchCreditNotes(client, query, cursor));
  return (
    <Card flush className="flex min-w-0 flex-col">
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("emptyCredit")}</p>
      ) : (
        <Table label={t("credit.caption")} caption={t("credit.caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("credit.columns.number")}</Th>
              <Th>{t("credit.columns.invoice")}</Th>
              <Th alignEnd>{t("credit.columns.amount")}</Th>
              <Th>{t("credit.columns.reason")}</Th>
              <Th>{t("credit.columns.status")}</Th>
              <Th>{t("credit.columns.date")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((note) => (
              <Tr key={note.id}>
                <Td label={t("credit.columns.number")}>
                  {note.number ? (
                    <Ltr mono>{note.number}</Ltr>
                  ) : (
                    <span className="text-muted">–</span>
                  )}
                </Td>
                <Td label={t("credit.columns.invoice")}>
                  <Link
                    href={`/factures/${note.invoice_id}`}
                    aria-label={t("openOf", { number: note.invoice_number })}
                    className="font-semibold text-orange-dark underline"
                  >
                    <Ltr mono>{note.invoice_number}</Ltr>
                  </Link>
                </Td>
                <Td alignEnd label={t("credit.columns.amount")}>
                  <Money millimes={note.total_millimes} />
                </Td>
                <Td label={t("credit.columns.reason")}>{note.reason}</Td>
                <Td label={t("credit.columns.status")}>
                  <CreditStatusBadge status={note.status} />
                </Td>
                <Td label={t("credit.columns.date")}>
                  <DateTime value={creditNoteDate(note)} style="date" />
                </Td>
                <Td label={t("columns.action")}>
                  <CreditNotePdfLink note={note} />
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
    </Card>
  );
}
