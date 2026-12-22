"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { isBackofficeRole, type BackofficeRole } from "@fastgo/domain";
import { formatMillimes, type Locale } from "@fastgo/i18n";
import {
  Alert,
  Badge,
  Button,
  Card,
  Field,
  Input,
  KeyValue,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Textarea,
  Th,
  THead,
  Tr,
  type BadgeTone,
} from "@fastgo/ui";
import { DateOnly, DateTime, Money, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import {
  canPropose,
  canSeePayments,
  creditStep,
  fetchCreditNotes,
  fetchInvoice,
  fetchPayments,
  invoicePdfHref,
  parseAmount,
  proofHref,
  proposeCreditNote,
  stepCreditNote,
  type CreditNote,
  type Payment,
  type CreditStep,
  type InvoiceDetail,
  type InvoiceLine,
} from "@/lib/invoices";
import { useSession } from "../session";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { MoreFooter, usePagedList } from "../list";
import {
  CreditNotePdfLink,
  CreditStatusBadge,
  InvoiceStatusBadge,
  PaymentStatusBadge,
  ReceiptLink,
  useStep,
} from "./shared";

const bold = (chunks: ReactNode) => <b>{chunks}</b>;

/**
 * A20 (FIN-01, FIN-04, FIN-05, DR25): one invoice. The buyer as written when it was issued (R602), the lines, the totals the API gives (VAT and
 * stamp are `[TVA]` and `[TIMBRE]` while the API has none: nothing is computed here), El Fatoora when the invoice has it, its credit notes
 * with the step the role takes (R803, CC1) and, for the accountant only, its payments. The invoice itself never changes.
 */
export function InvoiceDetailScreen({ id }: { id: string }) {
  const t = useTranslations("backoffice.invoices.detail");
  const retry = useTranslations("backoffice.invoices")("retry");
  const pdf = useTranslations("backoffice.invoices.pdf");
  const locale = useLocale() as Locale;
  const { state } = useSession();
  const me = state.phase === "ready" ? state.me : null;
  const role = me && isBackofficeRole(me.role) ? me.role : null;
  const { answer, reload } = useRead((client) => fetchInvoice(client, id), id);
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const back = (
    <Link href="/factures" className="text-sm font-semibold text-orange-dark">
      {t("back")}
    </Link>
  );
  if (answer === null)
    return (
      <>
        {back}
        <Loading>{t("loading")}</Loading>
      </>
    );
  if (answer.status === "notFound")
    return (
      <>
        {back}
        <PageHeader title={t("notFoundTitle")} />
        <Card>
          <p>{t("notFoundText")}</p>
        </Card>
      </>
    );
  if (answer.status !== "ok")
    return (
      <>
        {back}
        <ReadError message={t("error")} retry={retry} onRetry={reload} />
      </>
    );
  const invoice = answer.item;
  return (
    <>
      {back}
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-d3">
          <Ltr mono>{invoice.number}</Ltr>
        </h1>
        <InvoiceStatusBadge status={invoice.status} />
        <Button
          as="a"
          variant="secondary"
          size="sm"
          className="ms-auto"
          href={invoicePdfHref(invoice.id, locale)}
          download
          aria-label={pdf("of", { number: invoice.number })}
        >
          {pdf("label")}
        </Button>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex min-w-0 flex-col gap-5">
          <BuyerCard invoice={invoice} />
          <LinesCard invoice={invoice} />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <ElFatooraCard invoice={invoice} />
          {role ? (
            <CreditNotesCard invoice={invoice} role={role} personId={me?.user_id ?? ""} />
          ) : null}
          {role && canSeePayments(role) ? <PaymentsCard invoice={invoice} /> : null}
        </div>
      </div>
    </>
  );
}

function BuyerCard({ invoice }: { invoice: InvoiceDetail }) {
  const t = useTranslations("backoffice.invoices.detail");
  const none = <span className="text-muted">{t("none")}</span>;
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="text-h4">{t("buyer")}</h2>
      <KeyValue
        items={[
          { term: t("buyerName"), value: <Name>{invoice.buyer.name}</Name> },
          {
            term: t("address"),
            value: invoice.buyer.address ? <Name>{invoice.buyer.address}</Name> : none,
          },
          {
            term: t("taxNumber"),
            value: invoice.buyer.tax_number ? <Ltr>{invoice.buyer.tax_number}</Ltr> : none,
          },
          { term: t("issuedOn"), value: <DateTime value={invoice.issued_at} style="date" /> },
        ]}
      />
    </Card>
  );
}

function LineLabel({ line }: { line: InvoiceLine }) {
  const t = useTranslations("backoffice.invoices.detail");
  if (line.kind === "freight")
    return <>{t("lines.freight", { service: t(`services.${line.service}`) })}</>;
  if (line.kind === "returnFee")
    return line.parcel_index === null ? (
      <>{t("lines.returnFeeNoIndex")}</>
    ) : (
      <>{t("lines.returnFee", { index: line.parcel_index })}</>
    );
  return <>{t("lines.cancelFee")}</>;
}

function LinesCard({ invoice }: { invoice: InvoiceDetail }) {
  const t = useTranslations("backoffice.invoices.detail");
  const totals = [
    { term: t("totals.net"), value: <Money millimes={invoice.net_millimes} /> },
    {
      term: t("totals.vat"),
      value:
        invoice.vat_millimes === null ? (
          <span>{t("placeholders.vat")}</span>
        ) : (
          <Money millimes={invoice.vat_millimes} />
        ),
    },
    {
      term: t("totals.stamp"),
      value:
        invoice.stamp_millimes === null ? (
          <span>{t("placeholders.stamp")}</span>
        ) : (
          <Money millimes={invoice.stamp_millimes} />
        ),
    },
    {
      term: <b className="text-ink">{t("totals.total")}</b>,
      value: <Money millimes={invoice.total_millimes} />,
    },
    {
      term: <b className="text-ink">{t("totals.due")}</b>,
      value: <Money millimes={invoice.due_millimes} />,
    },
  ];
  return (
    <Card flush className="flex min-w-0 flex-col">
      <h2 className="px-5 pt-5 pb-3 text-h4">{t("linesTitle")}</h2>
      <Table label={t("linesCaption")} caption={t("linesCaption")} stacked>
        <THead>
          <Tr>
            <Th>{t("columns.label")}</Th>
            <Th>{t("columns.tracking")}</Th>
            <Th alignEnd>{t("columns.net")}</Th>
          </Tr>
        </THead>
        <TBody>
          {invoice.lines.map((line, index) => (
            <Tr key={index}>
              <Td label={t("columns.label")}>
                <LineLabel line={line} />
              </Td>
              <Td label={t("columns.tracking")}>
                <Ltr mono>{line.tracking_number}</Ltr>
              </Td>
              <Td alignEnd label={t("columns.net")}>
                <Money millimes={line.net_millimes} />
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
      <div className="border-t border-line p-5">
        <KeyValue items={totals} className="ms-auto max-w-sm" />
      </div>
    </Card>
  );
}

const FATOORA_TONE: Record<NonNullable<InvoiceDetail["el_fatoora"]>["status"], BadgeTone> = {
  notSent: "neutral",
  queued: "warning",
  accepted: "success",
  rejected: "danger",
};

function ElFatooraCard({ invoice }: { invoice: InvoiceDetail }) {
  const t = useTranslations("backoffice.invoices.detail.elFatoora");
  const fatoora = invoice.el_fatoora;
  if (!fatoora) return null;
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-h4">{t("title")}</h2>
        <Badge tone={FATOORA_TONE[fatoora.status]}>{t(`status.${fatoora.status}`)}</Badge>
      </div>
      {fatoora.status === "accepted" && fatoora.ttn_reference ? (
        <KeyValue
          items={[
            { term: t("reference"), value: <Ltr mono>{fatoora.ttn_reference}</Ltr> },
            ...(fatoora.accepted_at
              ? [{ term: t("acceptedOn"), value: <DateTime value={fatoora.accepted_at} /> }]
              : []),
          ]}
        />
      ) : null}
    </Card>
  );
}

// ---- Credit notes (R803, CC1) ------------------------------------------------------------------------------------------------------

function CreditNotesCard({
  invoice,
  role,
  personId,
}: {
  invoice: InvoiceDetail;
  role: BackofficeRole;
  personId: string;
}) {
  const t = useTranslations("backoffice.invoices.creditNotes");
  const [notice, setNotice] = useState<"propose" | "approve" | "issue" | null>(null);
  const [creating, setCreating] = useState(false);
  const { answer, reload } = useRead(
    (client) => fetchCreditNotes(client, { invoice_id: invoice.id }),
    `credit-${invoice.id}`,
  );
  const done = (kind: "propose" | "approve" | "issue") => {
    setNotice(kind);
    setCreating(false);
    reload();
  };
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-h4">{t("title")}</h2>
        {canPropose(role) && !creating ? (
          <Button size="sm" variant="secondary" onClick={() => setCreating(true)}>
            {t("create")}
          </Button>
        ) : null}
      </div>
      {notice ? <Alert tone="success">{t(`done.${notice}`)}</Alert> : null}
      {creating ? (
        <ProposeForm
          invoice={invoice}
          onCancel={() => setCreating(false)}
          onDone={() => done("propose")}
        />
      ) : null}
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status === "forbidden" ? null : answer.status !== "ok" ? (
        <Alert tone="error">{t("error")}</Alert>
      ) : answer.items.length === 0 ? (
        <p className="text-sm text-muted">{t("empty")}</p>
      ) : (
        <CreditNoteList
          answer={answer}
          invoiceId={invoice.id}
          role={role}
          personId={personId}
          onDone={done}
        />
      )}
    </Card>
  );
}

function CreditNoteList({
  answer,
  invoiceId,
  role,
  personId,
  onDone,
}: {
  answer: { status: "ok"; items: CreditNote[]; nextCursor: string | null };
  invoiceId: string;
  role: BackofficeRole;
  personId: string;
  onDone: (kind: "approve" | "issue") => void;
}) {
  const paged = usePagedList(answer, (client, cursor) =>
    fetchCreditNotes(client, { invoice_id: invoiceId }, cursor),
  );
  return (
    <>
      <ul className="flex flex-col gap-3">
        {paged.items.map((note) => (
          <NoteRow
            key={note.id}
            note={note}
            step={creditStep(role, note, personId)}
            onDone={onDone}
          />
        ))}
      </ul>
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

function NoteRow({
  note,
  step,
  onDone,
}: {
  note: CreditNote;
  step: CreditStep | null;
  onDone: (kind: "approve" | "issue") => void;
}) {
  const t = useTranslations("backoffice.invoices.creditNotes");
  const locale = useLocale() as Locale;
  const { busy, error, run } = useStep<CreditNote>();
  async function go(kind: CreditStep) {
    const item = await run(`${kind}:${note.id}`, (client, key) =>
      stepCreditNote(client, kind, note.id, key),
    );
    if (item) onDone(kind);
  }
  return (
    <li
      data-credit-note={note.id}
      className="flex flex-col gap-2 border-t border-line pt-3 first:border-t-0 first:pt-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          {note.number ? (
            <Ltr mono>{note.number}</Ltr>
          ) : (
            <span className="text-muted">{t("noNumber")}</span>
          )}
        </span>
        <CreditStatusBadge status={note.status} />
      </div>
      <p className="text-sm">
        <Money millimes={note.total_millimes} />
      </p>
      <p className="text-sm text-muted">{t.rich("reason", { reason: note.reason, b: bold })}</p>
      <CreditNotePdfLink note={note} />
      {step ? (
        <Button
          size="sm"
          className="self-start"
          disabled={busy}
          aria-busy={busy}
          aria-label={t(step === "approve" ? "approveOf" : "issueOf", {
            amount: formatMillimes(note.total_millimes, locale),
          })}
          onClick={() => void go(step)}
        >
          {busy ? t("sending") : t(step)}
        </Button>
      ) : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
    </li>
  );
}

function ProposeForm({
  invoice,
  onCancel,
  onDone,
}: {
  invoice: InvoiceDetail;
  onCancel: () => void;
  onDone: () => void;
}) {
  const t = useTranslations("backoffice.invoices.creditNotes");
  const locale = useLocale() as Locale;
  const { busy, error, run } = useStep<CreditNote>();
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<"amount" | "reason" | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = parseAmount(amount, locale);
    if (!parsed.ok) return setProblem("amount");
    const text = reason.trim();
    if (text === "") return setProblem("reason");
    setProblem(null);
    const item = await run(`${parsed.millimes}\n${text}`, (client, key) =>
      proposeCreditNote(
        client,
        { invoice_id: invoice.id, total_millimes: parsed.millimes, reason: text },
        key,
      ),
    );
    if (item) onDone();
  }
  return (
    <form
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t("formTitle")}
      className="flex flex-col gap-3 rounded-lg border border-line p-3"
    >
      <h3 className="text-h4">{t("formTitle")}</h3>
      <Field
        label={t("amount")}
        hint={t("amountHint")}
        required
        error={problem === "amount" ? t("amountInvalid") : undefined}
      >
        <Input
          dir="ltr"
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </Field>
      <Field
        label={t("reasonLabel")}
        required
        error={problem === "reason" ? t("reasonMissing") : undefined}
      >
        <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy} aria-busy={busy}>
          {busy ? t("sending") : t("submit")}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
          {t("cancel")}
        </Button>
      </div>
    </form>
  );
}

// ---- Payments (accountant only, DR26) ---------------------------------------------------------------------------------------------------

function PaymentsCard({ invoice }: { invoice: InvoiceDetail }) {
  const t = useTranslations("backoffice.payments");
  const { answer } = useRead(
    (client) => fetchPayments(client, { invoice_id: invoice.id }),
    `payments-${invoice.id}`,
  );
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-h4">{t("title")}</h2>
        <Link
          href={{ pathname: "/reglements", query: { facture: invoice.number } }}
          className="text-sm font-semibold text-orange-dark underline"
        >
          {t("form.title")}
        </Link>
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <Alert tone="error">{t("error")}</Alert>
      ) : answer.items.length === 0 ? (
        <p className="text-sm text-muted">{t("emptyInvoice")}</p>
      ) : (
        <PaymentList answer={answer} invoiceId={invoice.id} invoiceNumber={invoice.number} />
      )}
    </Card>
  );
}

function PaymentList({
  answer,
  invoiceId,
  invoiceNumber,
}: {
  invoiceNumber: string;
  answer: { status: "ok"; items: Payment[]; nextCursor: string | null };
  invoiceId: string;
}) {
  const t = useTranslations("backoffice.payments");
  const methods = useTranslations("backoffice.payments.methods");
  const paged = usePagedList(answer, (client, cursor) =>
    fetchPayments(client, { invoice_id: invoiceId }, cursor),
  );
  return (
    <>
      {paged.items.some((p) => p.status === "valid") ? (
        <ReceiptLink invoiceId={invoiceId} number={invoiceNumber} className="self-start text-sm" />
      ) : null}
      <ul className="flex flex-col gap-3">
        {paged.items.map((p) => (
          <li
            key={p.id}
            className="flex flex-col gap-1 border-t border-line pt-3 text-sm first:border-t-0 first:pt-0"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">
                {t.rich("dateMethod", {
                  method: methods(p.method),
                  date: () => <DateOnly value={p.paid_on} />,
                })}
              </span>
              <PaymentStatusBadge status={p.status} />
            </div>
            <span>
              {t.rich("amountReference", {
                hasReference: p.reference ? "yes" : "no",
                amount: () => <Money millimes={p.amount_millimes} />,
                ref: () => <Ltr mono>{p.reference}</Ltr>,
              })}
            </span>
            <span className="text-muted">
              {p.entered_by?.name ? <Name>{p.entered_by.name}</Name> : t("system")}
            </span>
            {p.proof ? (
              <a
                href={proofHref(p.id)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={t("proof.downloadOf", { reference: p.reference ?? t("noReference") })}
                className="font-semibold text-orange-dark underline"
              >
                {t("proof.download")}
              </a>
            ) : null}
          </li>
        ))}
      </ul>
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
