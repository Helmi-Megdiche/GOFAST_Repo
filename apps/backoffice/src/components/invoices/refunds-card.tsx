"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { millimesInputText } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Card, Dialog, Field, Input, Ltr, Select } from "@fastgo/ui";
import { DateOnly, Money, Name } from "@/components/format";
import { todayTunis } from "@/lib/dates";
import {
  createRefund,
  fetchInvoiceRefunds,
  isPayableDate,
  parseAmount,
  type InvoiceDetail,
  type InvoiceRefunds,
  type Refund,
  type Refusal,
} from "@/lib/invoices";
import { PAYMENT_METHODS, type PaymentMethod } from "@/lib/payments-filters";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useStepWith } from "../use-step";

type Refundable = InvoiceRefunds["refundable"][number];
type Problem = "amount" | "date" | "reference";

/**
 * A20 (R606, R608, DR26: render it for the accountant only): what each issued credit note can still pay back, the refunds already made, and the
 * dialog that records one. A refund is never changed nor canceled. Nothing is drawn while there is no issued credit note and no refund. `round`
 * changes when a credit note is issued, to read again.
 */
export function RefundsCard({
  invoice,
  round,
  onRefunded,
}: {
  invoice: InvoiceDetail;
  round: number;
  onRefunded: () => void;
}) {
  const t = useTranslations("backoffice.invoices.refunds");
  const form = useTranslations("backoffice.payments.form");
  const methods = useTranslations("backoffice.payments.methods");
  const errors = useTranslations("backoffice.invoices.errors");
  const retry = useTranslations("backoffice.invoices")("retry");
  const locale = useLocale() as Locale;
  const { answer, reload, refresh } = useRead(
    (client) => fetchInvoiceRefunds(client, invoice.id),
    `refunds-${invoice.id}-${round}`,
  );
  // The dialog and its step live here, not in the row: after a cut answer the refund may be saved and the row gone, while the dialog stays
  // open and its retry has to send the same key (R202).
  const step = useStepWith<Refund, Refusal>((refusal) =>
    refusal === "futureDate"
      ? t("futureDate")
      : refusal === "unavailable"
        ? t("unsure")
        : errors(refusal),
  );
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<Refundable | null>(null);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<PaymentMethod>("transfer");
  const [date, setDate] = useState("");
  const [reference, setReference] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [saved, setSaved] = useState(false);
  // The answer never came: the refund may be saved, and it cannot be canceled. The values are locked, so a retry replays the same refund and a
  // changed one can only start from the list read again.
  const [unsure, setUnsure] = useState(false);
  const notice = useRef<HTMLDivElement>(null);
  // The button that opened the dialog may be gone with its row: the focus goes to the notice.
  useEffect(() => {
    if (saved) notice.current?.focus();
  }, [saved]);
  // Closed while unsure: the card stays while it reads again, and its title takes the focus.
  const [checking, setChecking] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (checking) title.current?.focus();
  }, [checking]);

  const data = answer?.status === "ok" ? answer.item : null;
  const available = data?.refundable.filter((n) => n.refundable_millimes > 0) ?? [];
  // The hint follows the latest read. While unsure, that read may already count this refund: the figure the dialog was opened with stays.
  const latest = data?.refundable.find((n) => n.credit_note_id === target?.credit_note_id);
  const most = ((unsure ? null : latest) ?? target)?.refundable_millimes ?? 0;

  function start(note: Refundable) {
    setTarget(note);
    setAmount(millimesInputText(note.refundable_millimes, locale));
    setMethod("transfer");
    setDate(todayTunis());
    setReference("");
    setProblem(null);
    setSaved(false);
    setUnsure(false);
    setChecking(false);
    step.setError(null);
    setOpen(true);
  }

  function close() {
    setOpen(false);
    // Not the quiet read: if it fails too, the card says so instead of offering the same refund again.
    if (!unsure) return;
    setChecking(true);
    reload();
  }

  async function confirm() {
    if (!target) return;
    const parsed = parseAmount(amount, locale);
    if (!parsed.ok) return setProblem("amount");
    if (!isPayableDate(date, todayTunis())) return setProblem("date");
    const ref = reference.trim();
    if (ref === "") return setProblem("reference");
    setProblem(null);
    // No check against what is refundable here: after a cut answer that figure may already count the saved refund, and a refusal on this side
    // would block the retry that replays it (R202). The API decides (`exceedsRefundable`).
    const end: { refusal: Refusal | null } = { refusal: null };
    const done = await step.run(
      `${target.credit_note_id}\n${parsed.millimes}\n${method}\n${ref}\n${date}`,
      (client, key) =>
        createRefund(
          client,
          {
            credit_note_id: target.credit_note_id,
            amount_millimes: parsed.millimes,
            method,
            reference: ref,
            refunded_on: date,
          },
          key,
        ),
      (why) => {
        end.refusal = why;
      },
    );
    if (!done) {
      // `busy` says nothing about an earlier try with this key.
      if (end.refusal !== "busy") setUnsure(end.refusal === null);
      return refresh();
    }
    setUnsure(false);
    setOpen(false);
    setSaved(true);
    reload();
    onRefunded();
  }

  const failed = answer !== null && answer.status !== "ok" && answer.status !== "forbidden";
  const shown =
    saved ||
    checking ||
    failed ||
    (data !== null && data.refundable.length + data.items.length > 0);

  return (
    <>
      {shown ? (
        <Card className="flex flex-col gap-3" data-refunds>
          <h2 ref={title} tabIndex={-1} className="text-h4">
            {t("title")}
          </h2>
          {saved ? (
            <div ref={notice} tabIndex={-1}>
              <Alert tone="success">{t("done")}</Alert>
            </div>
          ) : null}
          {answer === null ? (
            <Loading>{t("loading")}</Loading>
          ) : failed ? (
            <ReadError message={t("error")} retry={retry} onRetry={reload} />
          ) : data ? (
            <>
              {available.length > 0 ? (
                <ul className="flex flex-col gap-3">
                  {available.map((note) => (
                    <li
                      key={note.credit_note_id}
                      data-refundable={note.credit_note_id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line p-3 text-sm"
                    >
                      <span className="flex flex-col gap-0.5">
                        <span className="font-medium">
                          <Ltr mono>{note.credit_note_number}</Ltr>
                        </span>
                        <span>
                          {t.rich("available", {
                            amount: () => <Money millimes={note.refundable_millimes} />,
                          })}
                        </span>
                      </span>
                      <Button
                        size="sm"
                        aria-label={t("actionOf", { number: note.credit_note_number })}
                        onClick={() => start(note)}
                      >
                        {t("action")}
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : data.refundable.length > 0 ? (
                <p className="text-sm text-muted">{t("nothingLeft")}</p>
              ) : null}
              {data.items.length > 0 ? (
                <RefundList items={data.items} />
              ) : available.length > 0 ? (
                <p className="text-sm text-muted">{t("empty")}</p>
              ) : null}
            </>
          ) : null}
        </Card>
      ) : null}
      <Dialog
        open={open}
        onClose={close}
        locked={step.busy}
        title={t("dialogTitle")}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus disabled={step.busy}>
              {t("cancel")}
            </Button>
            <Button onClick={() => void confirm()} disabled={step.busy} aria-busy={step.busy}>
              {step.busy ? form("sending") : t("confirm")}
            </Button>
          </>
        }
      >
        {target ? (
          <div className="flex flex-col gap-3 text-start text-ink">
            <p>
              {t.rich("creditNote", {
                number: () => <Ltr mono>{target.credit_note_number}</Ltr>,
              })}
            </p>
            <Field
              label={form("amount")}
              hint={t.rich("most", { amount: () => <Money millimes={most} /> })}
              required
              error={problem === "amount" ? form("amountInvalid") : undefined}
            >
              <Input
                dir="ltr"
                inputMode="decimal"
                autoComplete="off"
                value={amount}
                disabled={unsure}
                onChange={(e) => setAmount(e.target.value)}
              />
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={form("mode")} required>
                <Select
                  disabled={unsure}
                  value={method}
                  onChange={(e) => setMethod(e.target.value as PaymentMethod)}
                >
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {methods(m)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field
                label={t("date")}
                required
                error={problem === "date" ? form("dateInvalid") : undefined}
              >
                <Input
                  type="date"
                  dir="ltr"
                  max={todayTunis()}
                  value={date}
                  disabled={unsure}
                  onChange={(e) => setDate(e.target.value)}
                />
              </Field>
            </div>
            <Field
              label={form("reference")}
              hint={form("referenceHint")}
              required
              error={problem === "reference" ? form("referenceMissing") : undefined}
            >
              <Input
                dir="ltr"
                autoComplete="off"
                maxLength={64}
                value={reference}
                disabled={unsure}
                onChange={(e) => setReference(e.target.value)}
              />
            </Field>
            <p className="text-muted">{t("final")}</p>
            {step.error ? <Alert tone="error">{step.error}</Alert> : null}
          </div>
        ) : null}
      </Dialog>
    </>
  );
}

function RefundList({ items }: { items: Refund[] }) {
  const t = useTranslations("backoffice.invoices.refunds");
  const payments = useTranslations("backoffice.payments");
  const methods = useTranslations("backoffice.payments.methods");
  return (
    <ul className="flex flex-col gap-3">
      {items.map((refund) => (
        <li
          key={refund.id}
          data-refund={refund.id}
          className="flex min-w-0 flex-col gap-1 border-t border-line pt-3 text-sm [overflow-wrap:anywhere] first:border-t-0 first:pt-0"
        >
          <span className="font-medium">
            {payments.rich("dateMethod", {
              method: methods(refund.method),
              date: () => <DateOnly value={refund.refunded_on} />,
            })}
          </span>
          <span>
            {payments.rich("amountReference", {
              hasReference: "yes",
              amount: () => <Money millimes={refund.amount_millimes} />,
              ref: () => <Ltr mono>{refund.reference}</Ltr>,
            })}
          </span>
          <span className="text-muted">
            {t.rich("creditNote", { number: () => <Ltr mono>{refund.credit_note_number}</Ltr> })}
          </span>
          <span className="text-muted">
            {refund.entered_by?.name ? <Name>{refund.entered_by.name}</Name> : payments("system")}
          </span>
        </li>
      ))}
    </ul>
  );
}
