"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { isBackofficeRole } from "@fastgo/domain";
import {
  Button,
  Card,
  Chip,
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
import { DateOnly, DateTime, Money, ltrNumber } from "@/components/format";
import { Link } from "@/i18n/navigation";
import { todayTunis } from "@/lib/dates";
import { formatNumber } from "@/lib/indicators";
import { invoiceRow, type InvoiceRow } from "@/lib/invoice-rows";
import {
  canExportInvoices,
  creditNoteDate,
  fetchCreditNotes,
  canSeeInvoiceTotals,
  fetchInvoiceTotals,
  fetchInvoices,
  type CreditNote,
  type InvoiceSummary,
  type InvoiceTotals,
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
  type InvoiceView,
} from "@/lib/invoices-filters";
import { canIssueDrafts } from "@/lib/invoice-drafts";
import { FilterError, FilterLine, FilterReset } from "../filter-line";
import { useSession } from "../session";
import { DraftList } from "./draft-list";
import { IssueMonth } from "./issue-month";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { MoreFooter, usePagedList } from "../list";
import { InvoiceExportButton } from "./export-button";
import {
  CreditNotePdfLink,
  CreditStatusBadge,
  ElFatooraBadge,
  InvoicePdfLink,
  SettlementBadges,
} from "./shared";
import { TotalTiles, TotalsError } from "./totals";
import { useAddressFilters } from "../use-address-filters";

/**
 * A19 (FIN-02, FIN-03, FIN-04, FIN-07, DR25): the invoices, newest first, under four totals over all of them (RA17). The address is the
 * source of truth: the chip (`vue`), the exact invoice number (`numero`) and, on the credit-note chip, the step (`avoir`). "En attente TTN"
 * and "Refusées TTN" filter on El Fatoora, "Non réglées" is the FIN-07 list, "En retard" the overdue one, all lists only: no reminder.
 * The "Brouillons" chip lists the monthly drafts of merchants; the accountant issues the months that are over and exports the invoice views
 * as CSV. A field the API does not send shows "–". Not built: "Relancer", Excel and PDF exports.
 */
export function InvoicesScreen() {
  const t = useTranslations("backoffice.invoices");
  const params = useSearchParams();
  const [filters, go] = useAddressFilters(
    parseInvoiceFilters(new URLSearchParams(params.toString())),
    filtersToSearch,
  );
  const { state } = useSession();
  const me = state.phase === "ready" ? state.me : null;
  const role = me && isBackofficeRole(me.role) ? me.role : null;
  // Bumped when an issue run ends: the list on screen is read again.
  const [round, setRound] = useState(0);
  // DR02: customer service reads the invoices but not the company's figures, so the route is not called for it.
  const seesFigures = role !== null && canSeeInvoiceTotals(role);
  const totals = useRead(
    seesFigures ? fetchInvoiceTotals : async () => ({ status: "forbidden" as const }),
    `invoice-totals-${seesFigures}-${round}`,
  );
  const figures = totals.answer?.status === "ok" ? totals.answer.item : null;
  // The filter whose list has rows on screen: the export has nothing to write otherwise.
  const [listed, setListed] = useState<string | null>(null);
  const isInvoiceView = filters.view !== "credit" && filters.view !== "draft";
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          <>
            {role && canExportInvoices(role) ? (
              <InvoiceExportButton
                key={readKey(filters)}
                query={invoiceQuery(filters)}
                disabled={!isInvoiceView || listed !== readKey(filters)}
              />
            ) : null}
            {role && canIssueDrafts(role) ? (
              <IssueMonth onDone={() => setRound((n) => n + 1)} />
            ) : null}
          </>
        }
      />
      {!seesFigures ? null : totals.answer === null || figures ? (
        <TotalTiles totals={figures} />
      ) : totals.answer.status === "forbidden" ? null : (
        <TotalsError onRetry={totals.reload} />
      )}
      <FilterBar filters={filters} totals={figures} onChange={go} />
      {filters.view === "credit" ? (
        <CreditList key={`credit-${round}`} filters={filters} />
      ) : filters.view === "draft" ? (
        <DraftList key={`draft-${round}`} />
      ) : (
        <InvoiceList key={`invoices-${round}`} filters={filters} onListed={setListed} />
      )}
    </>
  );
}

function FilterBar({
  filters,
  totals,
  onChange,
}: {
  filters: InvoiceFilters;
  totals: InvoiceTotals | null;
  onChange: (next: InvoiceFilters) => void;
}) {
  const t = useTranslations("backoffice.invoices");
  const hintId = useId();
  const errorId = useId();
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
  const numberForm = filters.view !== "credit" && filters.view !== "draft";
  return (
    <FilterLine label={t("filtersLabel")}>
      <div role="group" aria-label={t("viewsLabel")} className="contents">
        {INVOICE_VIEWS.filter(
          // "Refused by TTN" only when there is something in it (or it is the view on screen).
          (view) =>
            view !== "ttnRefused" ||
            filters.view === view ||
            (totals !== null && totals.el_fatoora.rejected > 0),
        ).map((view) => (
          <Chip
            key={view}
            className="px-2!"
            aria-pressed={filters.view === view}
            onClick={() => onChange(withView(filters, view))}
          >
            <ViewLabel view={view} totals={totals} />
          </Chip>
        ))}
      </div>
      {filters.view === "credit" ? (
        <div className="w-44">
          <Select
            aria-label={t("credit.statusLabel")}
            className="h-9! text-xs!"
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
        </div>
      ) : null}
      {numberForm ? (
        <form onSubmit={submit} noValidate className="contents">
          <div className="w-40">
            <Input
              dir="ltr"
              autoComplete="off"
              spellCheck={false}
              placeholder="FAC-2026-0000001"
              aria-label={t("numberLabel")}
              aria-describedby={invalid ? `${hintId} ${errorId}` : hintId}
              invalid={invalid}
              title={t("numberHint")}
              className="h-9! text-xs!"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </div>
          <span id={hintId} className="sr-only">
            {t("numberHint")}
          </span>
          <Button type="submit" size="sm" variant="secondary" disabled={invalid}>
            {t("search")}
          </Button>
          {filters.number ? (
            <FilterReset iconOnly onReset={() => onChange(withNumber(filters, ""))}>
              {t("reset")}
            </FilterReset>
          ) : null}
          {invalid ? <FilterError id={errorId}>{t("numberInvalid")}</FilterError> : null}
        </form>
      ) : null}
    </FilterLine>
  );
}

/** The text of a chip, with its count once the totals are read. */
function ViewLabel({ view, totals }: { view: InvoiceView; totals: InvoiceTotals | null }) {
  const t = useTranslations("backoffice.invoices");
  const locale = useLocale() as Locale;
  if (totals && (view === "ttn" || view === "ttnRefused" || view === "late")) {
    const count = {
      ttn: totals.el_fatoora.queued,
      ttnRefused: totals.el_fatoora.rejected,
      late: totals.overdue.invoices,
    }[view];
    return (
      <span>
        {t.rich(`viewsCounted.${view}`, { count: formatNumber(count, locale), n: ltrNumber })}
      </span>
    );
  }
  return t(`views.${view}`);
}

function InvoiceList({
  filters,
  onListed,
}: {
  filters: InvoiceFilters;
  onListed: (key: string | null) => void;
}) {
  const t = useTranslations("backoffice.invoices");
  const query = invoiceQuery(filters);
  const key = readKey(filters);
  const { answer, reload } = useRead((client) => fetchInvoices(client, query), key);
  const listed = answer?.status === "ok" && answer.items.length > 0 ? key : null;
  useEffect(() => onListed(listed), [listed, onListed]);
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />;
  return <InvoiceTable answer={answer} query={query} />;
}

export function InvoiceTable({
  answer,
  query,
  ofCustomer,
}: {
  answer: { status: "ok"; items: InvoiceSummary[]; nextCursor: string | null };
  query: ReturnType<typeof invoiceQuery>;
  /** The list of one customer (A11), inside the caller's card: no customer column, and its own empty text. */
  ofCustomer?: { empty: string };
}) {
  const t = useTranslations("backoffice.invoices");
  const paged = usePagedList(answer, (client, cursor) => fetchInvoices(client, query, cursor));
  const today = todayTunis();
  const list = (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{ofCustomer?.empty ?? t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked stickyHead>
          <THead>
            <Tr>
              <Th className={CELL}>{t("columns.number")}</Th>
              {ofCustomer ? null : <Th className={CELL}>{t("columns.customer")}</Th>}
              <Th className={CELL}>{t("columns.date")}</Th>
              <Th className={CELL}>{t("columns.dueOn")}</Th>
              <Th className={CELL} alignEnd>
                {t("columns.total")}
              </Th>
              <Th className={CELL} alignEnd>
                {t("columns.due")}
              </Th>
              <Th className={CELL}>{t("columns.payment")}</Th>
              <Th className={CELL}>{t("columns.elFatoora")}</Th>
              <Th className={CELL}>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((invoice) => (
              <InvoiceLineRow
                key={invoice.id}
                row={invoiceRow(invoice, today)}
                showCustomer={!ofCustomer}
              />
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
  return ofCustomer ? (
    list
  ) : (
    <Card flush className="flex min-w-0 flex-col">
      {list}
    </Card>
  );
}

/** Nine columns: tighter than the shared cell padding, so the table fits beside the sidebar at 1440 px. */
const CELL = "px-2.5";

const NONE = <span className="text-muted">–</span>;

function InvoiceLineRow({ row, showCustomer }: { row: InvoiceRow; showCustomer: boolean }) {
  const t = useTranslations("backoffice.invoices");
  return (
    <Tr tone={row.late ? "error" : "default"}>
      <Td className={CELL} label={t("columns.number")}>
        <Ltr mono className="whitespace-nowrap">
          {row.number}
        </Ltr>
      </Td>
      {showCustomer ? (
        <Td className={CELL} label={t("columns.customer")}>
          {row.customer === null ? (
            NONE
          ) : (
            // Each name in its own direction, so the ellipsis falls at its end; its box is only as wide as the name, so names line up with
            // their header in Arabic too, and with the other values on a phone (the stacked table, below 480 px).
            <div className="@cards:min-w-28">
              <bdi
                dir="auto"
                className="line-clamp-2 w-fit max-w-52 break-words"
                title={row.customer}
              >
                {row.customer}
              </bdi>
            </div>
          )}
        </Td>
      ) : null}
      <Td className={`${CELL} whitespace-nowrap`} label={t("columns.date")}>
        <DateTime value={row.issuedAt} style="mediumDate" />
      </Td>
      <Td className={`${CELL} whitespace-nowrap`} label={t("columns.dueOn")}>
        {row.dueOn === null ? (
          NONE
        ) : (
          <span className="flex flex-col">
            <DateOnly value={row.dueOn} style="mediumDate" />
            {row.daysLate === null ? null : (
              <span className="text-2xs font-semibold text-danger">
                {t.rich("daysLate", { count: row.daysLate, n: ltrNumber })}
              </span>
            )}
          </span>
        )}
      </Td>
      <Td className={`${CELL} whitespace-nowrap`} alignEnd label={t("columns.total")}>
        <Money millimes={row.totalMillimes} />
      </Td>
      <Td className={`${CELL} whitespace-nowrap`} alignEnd label={t("columns.due")}>
        <Money millimes={row.dueMillimes} />
      </Td>
      <Td className={CELL} label={t("columns.payment")}>
        <SettlementBadges settlement={row.settlement} />
      </Td>
      <Td className={CELL} label={t("columns.elFatoora")}>
        {row.elFatoora === null ? NONE : <ElFatooraBadge status={row.elFatoora} short />}
      </Td>
      <Td className={CELL} label={t("columns.action")}>
        <div className="flex flex-col items-start gap-1 group-data-stacked/table:@max-cards:flex-row group-data-stacked/table:@max-cards:gap-3">
          <Link
            href={`/factures/${row.id}`}
            aria-label={t("openOf", { number: row.number })}
            className="font-semibold text-orange-dark underline"
          >
            {t("open")}
          </Link>
          <InvoicePdfLink id={row.id} number={row.number} />
        </div>
      </Td>
    </Tr>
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
        <Table label={t("credit.caption")} caption={t("credit.caption")} stacked stickyHead>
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
