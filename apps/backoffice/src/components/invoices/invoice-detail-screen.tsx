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
  Icon,
  KeyValue,
  Ltr,
  PageHeader,
  Textarea,
} from "@fastgo/ui";
import { DateOnly, DateTime, ltrNumber, Money, Month, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import {
  canPropose,
  canResend,
  canSeePayments,
  creditStep,
  elFatooraSending,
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
  type NoteStep,
  type InvoiceDetail,
} from "@/lib/invoices";
import { useSession } from "../session";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { MoreFooter, usePagedList } from "../list";
import {
  CreditNotePdfLink,
  CreditStatusBadge,
  ElFatooraBadge,
  FATOORA_TONE,
  InvoiceStatusBadge,
  PaymentStatusBadge,
  ReceiptLink,
  useEntryStep,
  useStep,
} from "./shared";
import { LINK } from "../merchants/shared";
import { useSendAgainFocus } from "../use-step";
import { LinesCard } from "./lines-card";
import { RefundsCard } from "./refunds-card";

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
  // `refresh` after a credit note is issued (it moves the due amount and the status) or a refund: the cards keep their notices.
  const { answer, reload, refresh } = useRead((client) => fetchInvoice(client, id), id);
  // A credit note issued makes money refundable: the refunds are read again.
  const [issued, setIssued] = useState(0);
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
        <InvoiceStatusBadge status={invoice.status} overdue={invoice.overdue} />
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
          <LinesCard
            lines={invoice.lines}
            net={invoice.net_millimes}
            vat={invoice.vat_millimes}
            stamp={invoice.stamp_millimes}
            total={invoice.total_millimes}
            due={invoice.due_millimes}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <ElFatooraCard invoice={invoice} />
          <RemindersCard invoice={invoice} />
          {role ? (
            <CreditNotesCard
              invoice={invoice}
              role={role}
              personId={me?.user_id ?? ""}
              onIssued={() => {
                setIssued((n) => n + 1);
                refresh();
              }}
            />
          ) : null}
          {role && canSeePayments(role) ? (
            <>
              <PaymentsCard invoice={invoice} />
              <RefundsCard invoice={invoice} round={issued} onRefunded={refresh} />
            </>
          ) : null}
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
          // FIN-02: only a merchant's monthly invoice has a month, and a due date.
          ...(invoice.period
            ? [{ term: t("period"), value: <Month value={invoice.period} /> }]
            : []),
          ...(invoice.due_on
            ? [{ term: t("dueOn"), value: <DateOnly value={invoice.due_on} /> }]
            : []),
        ]}
      />
    </Card>
  );
}

function ElFatooraCard({ invoice }: { invoice: InvoiceDetail }) {
  const t = useTranslations("backoffice.invoices.detail.elFatoora");
  const fatoora = invoice.el_fatoora;
  if (!fatoora) return null;
  const sending = elFatooraSending(fatoora.status, invoice.el_fatoora_sending);
  const rows = [
    ...(fatoora.status === "accepted" && fatoora.ttn_reference
      ? [
          { term: t("reference"), value: <Ltr mono>{fatoora.ttn_reference}</Ltr> },
          ...(fatoora.accepted_at
            ? [{ term: t("acceptedOn"), value: <DateTime value={fatoora.accepted_at} /> }]
            : []),
        ]
      : []),
    ...(sending.rejectCode
      ? [{ term: t("rejectCode"), value: <Ltr mono>{sending.rejectCode}</Ltr> }]
      : []),
    ...(sending.attempts !== null
      ? [{ term: t("attempts"), value: <Ltr>{sending.attempts}</Ltr> }]
      : []),
    ...(sending.nextAttemptAt
      ? [
          {
            term: t("nextAttempt"),
            // The long term would otherwise squeeze the date to one word a line.
            value: (
              <span className="inline-block whitespace-nowrap">
                <DateTime value={sending.nextAttemptAt} />
              </span>
            ),
          },
        ]
      : []),
  ];
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-h4">{t("title")}</h2>
        <ElFatooraBadge status={fatoora.status} />
      </div>
      {sending.none ? <p className="text-sm text-muted">{t("noAttempt")}</p> : null}
      {rows.length > 0 ? <KeyValue items={rows} /> : null}
    </Card>
  );
}

/** FIN-07: the automatic reminders, one row per step. `reminders` is absent for an API (or a reader) that does not give it. */
function RemindersCard({ invoice }: { invoice: InvoiceDetail }) {
  const t = useTranslations("backoffice.invoices.detail.reminders");
  const reminders = invoice.reminders;
  if (!reminders) return null;
  if (reminders.length === 0 && (!invoice.due_on || invoice.status === "paid")) return null;
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="text-h4">{t("title")}</h2>
      {reminders.length === 0 ? (
        <p className="text-sm text-muted">{t("empty")}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {reminders.map((reminder) => (
            <li
              key={reminder.step}
              data-reminder={reminder.step}
              className="flex flex-col gap-1 border-t border-line pt-3 text-sm first:border-t-0 first:pt-0"
            >
              <span className="font-medium">{t(`steps.d${reminder.step}`)}</span>
              {reminder.sent_at ? (
                <>
                  <DateTime value={reminder.sent_at} />
                  {reminder.emails + reminder.sms > 0 ? (
                    <span className="text-muted">
                      {t.rich("sent", {
                        emails: reminder.emails,
                        sms: reminder.sms,
                        both: reminder.emails > 0 && reminder.sms > 0 ? "yes" : "no",
                        n: ltrNumber,
                      })}
                    </span>
                  ) : null}
                </>
              ) : null}
              {reminder.failed > 0 ? (
                <p className="flex items-start gap-2 font-medium">
                  <Icon name="warn" size="sm" className="mt-px shrink-0" />
                  <span>{t.rich("failed", { count: reminder.failed, n: ltrNumber })}</span>
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** FIN-04: where an issued credit note is with TTN. It is sent after its invoice. A refused one shows TTN's code (R604). */
function NoteElFatoora({
  fatoora,
  sending: given,
}: {
  fatoora: NonNullable<CreditNote["el_fatoora"]>;
  sending: CreditNote["el_fatoora_sending"];
}) {
  const t = useTranslations("backoffice.invoices.detail.elFatoora");
  const status = useTranslations("backoffice.invoices.creditNotes.elFatoora.status");
  const sending = elFatooraSending(fatoora.status, given);
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="flex flex-wrap items-center gap-2">
        <span>{t("title")}</span>
        <Badge tone={FATOORA_TONE[fatoora.status]}>{status(fatoora.status)}</Badge>
      </p>
      {fatoora.status === "accepted" && fatoora.ttn_reference ? (
        <p className="break-all text-muted">
          {t("reference")} <Ltr mono>{fatoora.ttn_reference}</Ltr>
        </p>
      ) : null}
      {sending.rejectCode ? (
        <p className="break-all text-muted">
          {t("rejectCode")} <Ltr mono>{sending.rejectCode}</Ltr>
        </p>
      ) : null}
      {sending.none ? <p className="text-muted">{t("noAttempt")}</p> : null}
      {sending.attempts !== null ? (
        <p className="text-muted">
          {t("attempts")} <Ltr>{sending.attempts}</Ltr>
        </p>
      ) : null}
      {sending.nextAttemptAt ? (
        <p className="text-muted">
          {t("nextAttempt")} <DateTime value={sending.nextAttemptAt} />
        </p>
      ) : null}
    </div>
  );
}

// ---- Credit notes (R803, CC1) ------------------------------------------------------------------------------------------------------

function CreditNotesCard({
  invoice,
  role,
  personId,
  onIssued,
}: {
  invoice: InvoiceDetail;
  role: BackofficeRole;
  personId: string;
  onIssued: () => void;
}) {
  const t = useTranslations("backoffice.invoices.creditNotes");
  const retry = useTranslations("backoffice.invoices")("retry");
  const [notice, setNotice] = useState<"propose" | NoteStep | null>(null);
  const [creating, setCreating] = useState(false);
  // The answer of a proposal was lost: another one is offered only beside a list that has been read since.
  const [checking, setChecking] = useState(false);
  const { answer, reload } = useRead(
    (client) => fetchCreditNotes(client, { invoice_id: invoice.id }),
    `credit-${invoice.id}`,
  );
  const done = (kind: "propose" | NoteStep) => {
    setNotice(kind);
    setCreating(false);
    reload();
    if (kind === "issue") onIssued();
  };
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-h4">{t("title")}</h2>
        {canPropose(role) && !creating && !(checking && answer?.status !== "ok") ? (
          <Button size="sm" variant="secondary" onClick={() => setCreating(true)}>
            {t("create")}
          </Button>
        ) : null}
      </div>
      {notice ? <Alert tone="success">{t(`done.${notice}`)}</Alert> : null}
      {creating ? (
        <ProposeForm
          invoice={invoice}
          onCancel={(unsure) => {
            setCreating(false);
            setChecking(unsure);
            if (unsure) reload();
          }}
          onDone={() => done("propose")}
        />
      ) : null}
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status === "forbidden" ? null : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={retry} onRetry={reload} />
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
  onDone: (kind: NoteStep) => void;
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
            resend={canResend(role, note)}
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
  resend,
  onDone,
}: {
  note: CreditNote;
  step: CreditStep | null;
  resend: boolean;
  onDone: (kind: NoteStep) => void;
}) {
  const t = useTranslations("backoffice.invoices.creditNotes");
  const locale = useLocale() as Locale;
  const { busy, error, run } = useStep<CreditNote>();
  async function go(kind: NoteStep) {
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
      {note.el_fatoora ? (
        <NoteElFatoora fatoora={note.el_fatoora} sending={note.el_fatoora_sending} />
      ) : null}
      {note.ticket_ref ? (
        <Link href={`/reclamations/${note.ticket_ref}`} className={LINK}>
          {t.rich("claim", { ref: () => <Ltr mono>{note.ticket_ref}</Ltr> })}
        </Link>
      ) : null}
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
      {resend ? (
        <>
          <p className="text-sm text-muted">{t("resendHint")}</p>
          <Button
            size="sm"
            variant="secondary"
            className="self-start"
            disabled={busy}
            aria-busy={busy}
            aria-label={t("resendOf", { number: note.number ?? "" })}
            onClick={() => void go("resend")}
          >
            {busy ? t("sending") : t("resend")}
          </Button>
        </>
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
  onCancel: (unsure: boolean) => void;
  onDone: () => void;
}) {
  const t = useTranslations("backoffice.invoices.creditNotes");
  const locale = useLocale() as Locale;
  const { busy, error, unsure, run } = useEntryStep<CreditNote>();
  // Changed values would make a second proposal while the first may be saved (R202).
  const formRef = useSendAgainFocus({ busy, unsure });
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
      ref={formRef}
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
          readOnly={busy}
          disabled={unsure}
          onChange={(e) => setAmount(e.target.value)}
        />
      </Field>
      <Field
        label={t("reasonLabel")}
        required
        error={problem === "reason" ? t("reasonMissing") : undefined}
      >
        <Textarea
          rows={3}
          value={reason}
          readOnly={busy}
          disabled={unsure}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy} aria-busy={busy}>
          {busy ? t("sending") : t("submit")}
        </Button>
        <Button type="button" variant="ghost" onClick={() => onCancel(unsure)} disabled={busy}>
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

/** The loaded payments hold no valid one but more follow: the API is asked for one. No link while that is unknown or failed. */
function OlderReceiptLink({ invoiceId, number }: { invoiceId: string; number: string }) {
  const { answer } = useRead(
    (client) => fetchPayments(client, { invoice_id: invoiceId, status: "valid", limit: 1 }),
    `receipt-${invoiceId}`,
  );
  return answer?.status === "ok" && answer.items.length > 0 ? (
    <ReceiptLink invoiceId={invoiceId} number={number} className="self-start text-sm" />
  ) : null;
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
      ) : answer.nextCursor !== null ? (
        <OlderReceiptLink invoiceId={invoiceId} number={invoiceNumber} />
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
