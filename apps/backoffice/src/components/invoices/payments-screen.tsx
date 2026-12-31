"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { millimesInputText } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import {
  Alert,
  Button,
  Card,
  Dialog,
  Field,
  FileAttach,
  Input,
  Ltr,
  PageHeader,
  Select,
  Table,
  TBody,
  Td,
  Textarea,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { DateOnly, Money, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import { todayTunis } from "@/lib/dates";
import {
  cancelPayment,
  createPayment,
  fetchInvoice,
  fetchPayments,
  isPayableDate,
  lookupInvoice,
  needsProof,
  parseAmount,
  PROOF_ACCEPT,
  proofHref,
  proofProblem,
  uploadPaymentProof,
  type InvoiceSummary,
  type Payment,
} from "@/lib/invoices";
import { isInvoiceNumber } from "@/lib/invoices-filters";
import {
  PAYMENT_METHODS,
  PAYMENT_METHODS_READ,
  parsePaymentFilters,
  paymentFiltersToSearch,
  paymentQuery,
  type PaymentMethod,
  type PaymentMethodRead,
} from "@/lib/payments-filters";
import { unsureAfter } from "@/lib/unavailable";
import { useSession } from "../session";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { MoreFooter, usePagedList } from "../list";
import { PaymentStatusBadge, ReceiptLink, useEntryStep, useRefusalText, useStep } from "./shared";
import { useAddressFilters } from "../use-address-filters";
import { useSendAgainFocus } from "../use-step";

type Notice = "saved" | "savedNoProof" | "proofAdded" | "canceled";

const bold = (chunks: ReactNode) => <b>{chunks}</b>;

/**
 * A21 (FIN-05, R608, DR26, accountant only): the payments, valid and canceled, newest first, with the Mode filter in the address, and the side
 * form to record a payment received against one invoice (`?facture=` prefills it). A payment is never deleted: a cancel asks a reason and the
 * row stays, with it. A proof is one file per payment: if its upload fails after the payment was saved, the row offers the upload again.
 */
export function PaymentsScreen() {
  const t = useTranslations("backoffice.payments");
  const statements = useTranslations("backoffice.bankStatements");
  const params = useSearchParams();
  const [asked, go, current] = useAddressFilters(
    parsePaymentFilters(new URLSearchParams(params.toString())),
    paymentFiltersToSearch,
  );
  // Starting over after a lost answer: the list is read whole, whatever the address says, until the person picks a Mode again.
  const [whole, setWhole] = useState(false);
  const filters = whole ? { ...asked, method: null } : asked;
  const [notice, setNotice] = useState<Notice | null>(null);
  // A saved payment starts a clean form.
  const [round, setRound] = useState(0);
  const query = paymentQuery(filters);
  const { answer, reload } = useRead(
    (client) => fetchPayments(client, query),
    paymentFiltersToSearch({ ...filters, invoice: "" }),
  );
  // The steps live here, not in the form: until the answer has come and the proof is sent, a new address must not bring a fresh form, which
  // would enter a second payment beside one that may be saved (R202).
  const create = useEntryStep<Payment>();
  const proof = useStep<Payment>();
  const [prefill, setPrefill] = useState(filters.invoice);
  const [address, setAddress] = useState(filters.invoice);
  if (address !== filters.invoice) {
    setAddress(filters.invoice);
    if (!create.busy && !create.unsure && !proof.busy) {
      setPrefill(filters.invoice);
      create.setError(null);
    }
  }
  // The new form waits until that list has been read.
  const [checking, setChecking] = useState(false);
  if (checking && answer?.status === "ok") setChecking(false);
  const listTitle = useRef<HTMLHeadingElement>(null);
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const startOver = () => {
    create.setUnsure(false);
    create.setError(null);
    setNotice(null);
    setWhole(true);
    setChecking(true);
    setPrefill(current().invoice);
    setRound((n) => n + 1);
    go({ ...current(), method: null });
    reload();
    listTitle.current?.focus();
  };
  const changed = (next: Notice) => {
    setNotice(next);
    reload();
  };
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          <Button as={Link} href="/reglements/releves" variant="secondary">
            {statements("open")}
          </Button>
        }
      />
      {notice ? (
        <Alert tone={notice === "savedNoProof" ? "warning" : "success"}>
          {notice === "saved"
            ? t("form.done")
            : notice === "savedNoProof"
              ? t("proof.missing")
              : notice === "proofAdded"
                ? t("proof.done")
                : t("cancel.done")}
        </Alert>
      ) : null}
      {/* The form stands beside the table only where the table keeps its nine columns: under it below that. */}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 min-[1600px]:grid-cols-[minmax(0,1fr)_320px]">
        <Card flush className="flex min-w-0 flex-col">
          <div className="flex flex-wrap items-end justify-between gap-3 px-5 pt-5 pb-3">
            <h2 ref={listTitle} tabIndex={-1} className="text-h4">
              {t("listTitle")}
            </h2>
            <Field label={t("modeLabel")} className="w-72 max-w-full">
              <Select
                value={filters.method ?? ""}
                disabled={checking}
                onChange={(e) => {
                  setWhole(false);
                  go({ ...asked, method: (e.target.value || null) as PaymentMethodRead | null });
                }}
              >
                <option value="">{t("modeAll")}</option>
                {PAYMENT_METHODS_READ.map((m) => (
                  <option key={m} value={m}>
                    {t(`methods.${m}`)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {answer === null ? (
            <div className="p-5">
              <Loading>{t("loading")}</Loading>
            </div>
          ) : answer.status !== "ok" ? (
            <div className="p-5">
              <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
            </div>
          ) : (
            <PaymentTable answer={answer} query={query} onChanged={changed} />
          )}
        </Card>
        <PaymentForm
          // A saved payment starts a new form; so does another invoice number in the address.
          key={`${prefill}#${round}`}
          prefill={prefill}
          create={create}
          proof={proof}
          waiting={checking}
          onSend={() => setNotice(null)}
          onLost={reload}
          onStartOver={startOver}
          onSaved={(proofFailed) => {
            setNotice(proofFailed ? "savedNoProof" : "saved");
            setPrefill("");
            setRound((n) => n + 1);
            reload();
            if (current().invoice) go({ ...current(), invoice: "" });
          }}
        />
      </div>
    </>
  );
}

function PaymentTable({
  answer,
  query,
  onChanged,
}: {
  answer: { status: "ok"; items: Payment[]; nextCursor: string | null };
  query: ReturnType<typeof paymentQuery>;
  onChanged: (notice: Notice) => void;
}) {
  const t = useTranslations("backoffice.payments");
  const paged = usePagedList(answer, (client, cursor) => fetchPayments(client, query, cursor));
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="px-5 pb-5 text-muted">{query.method ? t("empty") : t("emptyNone")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.date")}</Th>
              <Th>{t("columns.client")}</Th>
              <Th>{t("columns.mode")}</Th>
              <Th>{t("columns.reference")}</Th>
              <Th alignEnd>{t("columns.amount")}</Th>
              <Th>{t("columns.by")}</Th>
              <Th>{t("columns.status")}</Th>
              <Th>{t("columns.proof")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((payment) => (
              <PaymentRow key={payment.id} payment={payment} onChanged={onChanged} />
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

function PaymentRow({
  payment,
  onChanged,
}: {
  payment: Payment;
  onChanged: (notice: Notice) => void;
}) {
  const t = useTranslations("backoffice.payments");
  const [canceling, setCanceling] = useState(false);
  const label = payment.reference ?? t("noReference");
  return (
    <Tr tone={payment.status === "canceled" ? "error" : "default"} data-payment={payment.id}>
      <Td label={t("columns.date")}>
        <DateOnly value={payment.paid_on} />
      </Td>
      <Td label={t("columns.client")}>
        <Name>{payment.buyer_name}</Name>
      </Td>
      <Td label={t("columns.mode")}>{t(`methods.${payment.method}`)}</Td>
      <Td label={t("columns.reference")}>
        {payment.reference ? (
          <Ltr mono>{payment.reference}</Ltr>
        ) : (
          <span className="text-muted">{t("noReference")}</span>
        )}
      </Td>
      <Td alignEnd label={t("columns.amount")}>
        <Money millimes={payment.amount_millimes} />
      </Td>
      <Td label={t("columns.by")}>
        {payment.entered_by?.name ? <Name>{payment.entered_by.name}</Name> : t("system")}
      </Td>
      <Td label={t("columns.status")}>
        <div className="flex flex-col items-start gap-1">
          <PaymentStatusBadge status={payment.status} />
          {payment.status === "canceled" && payment.cancel_reason ? (
            <span className="text-2xs text-muted">
              {t.rich("canceledReason", { reason: payment.cancel_reason, b: bold })}
            </span>
          ) : null}
        </div>
      </Td>
      <Td label={t("columns.proof")}>
        <ProofCell payment={payment} label={label} onAdded={() => onChanged("proofAdded")} />
      </Td>
      <Td label={t("columns.action")}>
        {payment.status === "valid" ? (
          <div className="flex flex-wrap items-center gap-3">
            <ReceiptLink invoiceId={payment.invoice_id} number={payment.invoice_number} />
            {/* A payment taken from a COD payout is never canceled (409 codPayout). */}
            {payment.source !== "codPayout" ? (
              <>
                <Button
                  size="sm"
                  variant="danger"
                  aria-label={t("cancel.actionOf", { reference: label })}
                  onClick={() => setCanceling(true)}
                >
                  {t("cancel.action")}
                </Button>
                <CancelDialog
                  payment={payment}
                  label={label}
                  open={canceling}
                  onClose={() => setCanceling(false)}
                  onDone={() => {
                    setCanceling(false);
                    onChanged("canceled");
                  }}
                />
              </>
            ) : null}
          </div>
        ) : null}
      </Td>
    </Tr>
  );
}

/** The proof of a payment: a link to download it, an upload for a manual payment without one, or nothing (the cash a driver collected has no paper). */
function ProofCell({
  payment,
  label,
  onAdded,
}: {
  payment: Payment;
  label: string;
  onAdded: () => void;
}) {
  const t = useTranslations("backoffice.payments.proof");
  const { busy, error, run } = useStep<Payment>();
  const [problem, setProblem] = useState<string | null>(null);
  const refusal = useRefusalText();
  const input = useRef<HTMLInputElement>(null);
  if (payment.proof)
    return (
      <a
        href={proofHref(payment.id)}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={t("downloadOf", { reference: label })}
        className="font-semibold text-orange-dark underline"
      >
        {t("download")}
      </a>
    );
  if (!needsProof(payment)) return <span className="text-muted">–</span>;
  async function pick(file: File | undefined) {
    if (!file) return;
    const bad = proofProblem(file);
    if (bad) return setProblem(refusal(bad));
    setProblem(null);
    const done = await run(`${file.name}\n${file.size}`, (client, key) =>
      uploadPaymentProof(client, payment.id, file, key),
    );
    if (done) onAdded();
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <input
        ref={input}
        type="file"
        accept={PROOF_ACCEPT}
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <Button
        size="sm"
        variant="secondary"
        disabled={busy}
        aria-busy={busy}
        aria-label={t("addOf", { reference: label })}
        onClick={() => input.current?.click()}
      >
        {busy ? t("sending") : t("add")}
      </Button>
      {(problem ?? error) ? (
        <span role="alert" className="text-2xs font-medium text-danger">
          {problem ?? error}
        </span>
      ) : null}
    </div>
  );
}

function CancelDialog({
  payment,
  label,
  open,
  onClose,
  onDone,
}: {
  payment: Payment;
  label: string;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations("backoffice.payments.cancel");
  const { busy, error, setError, run } = useStep<Payment>();
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  const close = () => {
    setReason("");
    setMissing(false);
    setError(null);
    onClose();
  };
  async function confirm() {
    const text = reason.trim();
    if (text === "") return setMissing(true);
    setMissing(false);
    const done = await run(text, (client, key) => cancelPayment(client, payment.id, text, key));
    if (done) {
      setReason("");
      onDone();
    }
  }
  return (
    <Dialog
      open={open}
      onClose={close}
      locked={busy}
      title={t("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={busy}>
            {t("keep")}
          </Button>
          <Button variant="danger" onClick={() => void confirm()} disabled={busy} aria-busy={busy}>
            {busy ? t("sending") : t("confirm")}
          </Button>
        </>
      }
    >
      <p className="mb-3">{t.rich("text", { ref: () => <Ltr mono>{label}</Ltr> })}</p>
      <Field label={t("reason")} required error={missing ? t("reasonMissing") : undefined}>
        <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      {error ? (
        <div className="mt-3">
          <Alert tone="error">{error}</Alert>
        </div>
      ) : null}
    </Dialog>
  );
}

// ---- The side form -----------------------------------------------------------------------------------------------------------------

type Found =
  | { state: "idle" }
  | { state: "looking" }
  | { state: "none" }
  | { state: "error" }
  | { state: "ok"; summary: InvoiceSummary; buyer: string };

function PaymentForm({
  prefill,
  create,
  proof,
  waiting,
  onSend,
  onLost,
  onStartOver,
  onSaved,
}: {
  prefill: string;
  create: ReturnType<typeof useEntryStep<Payment>>;
  proof: ReturnType<typeof useStep<Payment>>;
  /** Nothing can be entered yet: the list is being read after a lost answer. */
  waiting: boolean;
  /** A payment is being sent: what the page said of the one before no longer applies. */
  onSend: () => void;
  /** The answer is lost: the list says if the payment is there. */
  onLost: () => void;
  onStartOver: () => void;
  onSaved: (proofFailed: boolean) => void;
}) {
  const t = useTranslations("backoffice.payments.form");
  const errors = useRefusalText();
  const methods = useTranslations("backoffice.payments.methods");
  const locale = useLocale() as Locale;
  const { client } = useSession();
  const today = todayTunis();
  const [number, setNumber] = useState(prefill);
  const [lookup, setLookup] = useState<{ for: string; found: Found } | null>(null);
  const [amount, setAmount] = useState("");
  const [amountTouched, setAmountTouched] = useState(false);
  const [method, setMethod] = useState<PaymentMethod>("transfer");
  const [date, setDate] = useState(today);
  const [reference, setReference] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [problem, setProblem] = useState<"invoice" | "amount" | "date" | "reference" | null>(null);
  const typed = number.trim().toUpperCase();

  // The invoice a whole number names: its due amount from the list, its buyer from the detail (the list carries no name).
  useEffect(() => {
    if (!isInvoiceNumber(typed)) return;
    let live = true;
    void (async () => {
      const summary = await lookupInvoice(client, typed);
      if (!live) return;
      if (summary.status === "notFound") return setLookup({ for: typed, found: { state: "none" } });
      if (summary.status !== "ok") return setLookup({ for: typed, found: { state: "error" } });
      const detail = await fetchInvoice(client, summary.item.id);
      if (!live) return;
      setLookup({
        for: typed,
        found:
          detail.status === "ok"
            ? { state: "ok", summary: summary.item, buyer: detail.item.buyer.name }
            : { state: "error" },
      });
    })();
    return () => {
      live = false;
    };
  }, [client, typed]);
  const found: Found = !isInvoiceNumber(typed)
    ? { state: "idle" }
    : lookup?.for === typed
      ? lookup.found
      : { state: "looking" };

  // The due amount is the API's: it is offered as the amount until the person types one.
  const dueText =
    found.state === "ok" && found.summary.due_millimes > 0
      ? millimesInputText(found.summary.due_millimes, locale)
      : "";
  const shownAmount = amountTouched ? amount : dueText;

  const busy = create.busy || proof.busy;
  // Changed values would enter a second payment while the first may be saved (R202): they wait for the API's answer.
  const fixed = create.unsure || waiting;
  const formRef = useSendAgainFocus(create);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (found.state !== "ok") return setProblem("invoice");
    const parsed = parseAmount(shownAmount, locale);
    if (!parsed.ok) return setProblem("amount");
    if (!isPayableDate(date, todayTunis())) return setProblem("date");
    const ref = reference.trim();
    if (ref === "") return setProblem("reference");
    if (file) {
      const bad = proofProblem(file);
      if (bad) return setFileError(errors(bad));
    }
    setProblem(null);
    setFileError(null);
    onSend();
    let refusal = "unavailable";
    const payment = await create.run(
      `${found.summary.id}\n${parsed.millimes}\n${method}\n${ref}\n${date}`,
      (c, key) =>
        createPayment(
          c,
          {
            invoice_id: found.summary.id,
            amount_millimes: parsed.millimes,
            method,
            reference: ref,
            paid_on: date,
          },
          key,
        ),
      (why) => {
        refusal = why;
      },
    );
    if (!payment) {
      if (unsureAfter(create.unsure, refusal)) onLost();
      return;
    }
    // The payment is saved. A proof that fails now does not undo it: the row offers the upload again.
    const proofDone = file
      ? await proof.run(`${payment.id}\n${file.name}\n${file.size}`, (c, key) =>
          uploadPaymentProof(c, payment.id, file, key),
        )
      : payment;
    onSaved(proofDone === null);
  }
  return (
    <Card as="aside" aria-labelledby="payment-form-title" className="flex min-w-0 flex-col gap-4">
      <h2 id="payment-form-title" className="text-h4">
        {t("title")}
      </h2>
      <form
        ref={formRef}
        onSubmit={(e) => void submit(e)}
        noValidate
        className="flex flex-col gap-4"
      >
        <Field
          label={t("invoice")}
          hint={t("invoiceHint")}
          required
          error={
            problem === "invoice" || (typed !== "" && !isInvoiceNumber(typed))
              ? t("invoiceInvalid")
              : found.state === "none"
                ? errors("invoiceNotFound")
                : undefined
          }
        >
          <Input
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            placeholder="FAC-2026-0000001"
            value={number}
            readOnly={busy}
            disabled={fixed}
            onChange={(e) => setNumber(e.target.value)}
          />
        </Field>
        <div aria-live="polite" className="text-sm">
          {found.state === "looking" ? <span className="text-muted">{t("looking")}</span> : null}
          {found.state === "error" ? <span className="text-danger">{t("lookupError")}</span> : null}
          {found.state === "ok" ? (
            found.summary.due_millimes === 0 ? (
              <span>{t("settled")}</span>
            ) : (
              <span>
                {t.rich("found", {
                  name: found.buyer,
                  b: (chunks) => <Name>{chunks}</Name>,
                  amount: () => <Money millimes={found.summary.due_millimes} />,
                })}
              </span>
            )
          ) : null}
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field
            label={t("amount")}
            required
            error={problem === "amount" ? t("amountInvalid") : undefined}
          >
            <Input
              dir="ltr"
              inputMode="decimal"
              autoComplete="off"
              value={shownAmount}
              readOnly={busy}
              disabled={fixed}
              onChange={(e) => {
                setAmountTouched(true);
                setAmount(e.target.value);
              }}
            />
          </Field>
          <Field label={t("mode")} required>
            <Select
              value={method}
              disabled={busy || fixed}
              onChange={(e) => setMethod(e.target.value as PaymentMethod)}
            >
              {PAYMENT_METHODS.map((m) => (
                <option key={m} value={m}>
                  {methods(m)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field
            label={t("date")}
            required
            error={problem === "date" ? t("dateInvalid") : undefined}
          >
            <Input
              type="date"
              dir="ltr"
              max={today}
              value={date}
              readOnly={busy}
              disabled={fixed}
              onChange={(e) => setDate(e.target.value)}
            />
          </Field>
          <Field
            label={t("reference")}
            hint={t("referenceHint")}
            required
            error={problem === "reference" ? t("referenceMissing") : undefined}
          >
            <Input
              dir="ltr"
              autoComplete="off"
              value={reference}
              readOnly={busy}
              disabled={fixed}
              onChange={(e) => setReference(e.target.value)}
            />
          </Field>
        </div>
        <div className="flex flex-col gap-1.5">
          <FileAttach
            label={t("file")}
            removeLabel={t("fileRemove")}
            accept={PROOF_ACCEPT}
            value={file}
            error={fileError}
            onChange={(next) => {
              setFile(next);
              const bad = next ? proofProblem(next) : null;
              setFileError(bad ? errors(bad) : null);
            }}
          />
          <p className="text-2xs text-muted">{t("fileHint")}</p>
        </div>
        {create.error ? <Alert tone="error">{create.error}</Alert> : null}
        <Button type="submit" disabled={busy || waiting} aria-busy={busy}>
          {busy ? t("sending") : t("submit")}
        </Button>
        {create.unsure ? (
          <Button type="button" variant="secondary" disabled={busy} onClick={onStartOver}>
            {t("startOver")}
          </Button>
        ) : null}
      </form>
    </Card>
  );
}
