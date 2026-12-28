"use client";

import { useId, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Field, Input, KeyValue, Ltr, Select, Textarea } from "@fastgo/ui";
import { Money } from "@/components/format";
import { Link } from "@/i18n/navigation";
import {
  canProposeFromClaim,
  maxCredit,
  proposeFromClaim,
  type Ticket,
  type TicketCredit,
} from "@/lib/claims";
import { parseAmount } from "@/lib/invoices";
import { CreditStatusBadge } from "../invoices/shared";
import { LINK } from "../merchants/shared";
import { useHeldFocus } from "../use-step";
import { SideCard, useClaimStep } from "./shared";

/** A16 "Geste commercial" (R802, R803, DR22): what is left, the claim's credit notes, and the proposal of customer service. */
export function CreditCard({
  ticket,
  credit,
  role,
  onChanged,
}: {
  ticket: Ticket;
  credit: TicketCredit;
  role: BackofficeRole;
  onChanged: () => void;
}) {
  const t = useTranslations("backoffice.claims.credit");
  const [done, setDone] = useState(false);
  return (
    <SideCard title={t("title")}>
      <KeyValue
        items={[
          { term: t("cap"), value: <Money millimes={credit.cap_millimes} /> },
          { term: t("left"), value: <Money millimes={credit.left_millimes} /> },
        ]}
      />
      {credit.credit_notes.length ? (
        <>
          <h3 className="text-sm font-semibold">{t("notes")}</h3>
          <ul className="flex flex-col gap-2">
            {credit.credit_notes.map((note) => (
              <li key={note.id} className="flex flex-col gap-1 border-t border-line pt-2 text-sm">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  {note.number ? <Ltr mono>{note.number}</Ltr> : <span>{t("noNumber")}</span>}
                  <CreditStatusBadge status={note.status} />
                </span>
                <Money millimes={note.total_millimes} />
                <Link href={`/factures/${note.invoice_id}`} className={LINK}>
                  {t.rich("invoiceLink", { number: () => <Ltr>{note.invoice_number}</Ltr> })}
                </Link>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {credit.invoices.length === 0 ? (
        <p className="text-sm text-muted">{t("notInvoiced")}</p>
      ) : canProposeFromClaim(role) && ticket.state !== "archived" ? (
        <>
          {done ? <Alert tone="success">{t("done")}</Alert> : null}
          <ProposeForm
            ticketRef={ticket.ref}
            credit={credit}
            onSend={() => setDone(false)}
            onDone={() => {
              setDone(true);
              onChanged();
            }}
            onRefused={onChanged}
          />
        </>
      ) : null}
    </SideCard>
  );
}

function ProposeForm({
  ticketRef,
  credit,
  onSend,
  onDone,
  onRefused,
}: {
  ticketRef: string;
  credit: TicketCredit;
  onSend: () => void;
  onDone: () => void;
  onRefused: () => void;
}) {
  const t = useTranslations("backoffice.claims.credit");
  const locale = useLocale() as Locale;
  const [invoiceId, setInvoiceId] = useState("");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [amountError, setAmountError] = useState<"badAmount" | "overMax" | null>(null);
  const [missingReason, setMissingReason] = useState(false);
  const { busy, error, unsure, run } = useClaimStep<unknown>();
  // Changed values would make a second proposal while the first may be saved (R202).
  const locked = busy || unsure;
  const send = useId();
  useHeldFocus({ busy, locked: unsure }, send);
  // The first invoice that can still be credited, until another one is picked.
  const invoice =
    credit.invoices.find((i) => i.id === invoiceId) ??
    credit.invoices.find((i) => i.creditable_millimes > 0) ??
    credit.invoices[0]!;
  const max = maxCredit(credit, invoice);
  // What is typed is for the invoice on screen: a live read that changes the amounts never moves it to another one.
  const typed = (set: (value: string) => void, value: string) => {
    setInvoiceId(invoice.id);
    set(value);
  };

  async function propose() {
    onSend();
    // What is typed is for this invoice: a refresh after a refusal never moves it to another one.
    setInvoiceId(invoice.id);
    const parsed = parseAmount(amount, locale);
    // While unsure, the maximum may already count this proposal: the API decides.
    const over = parsed.ok && !unsure && parsed.millimes > max;
    const problem = !parsed.ok ? "badAmount" : over ? "overMax" : null;
    setAmountError(problem);
    setMissingReason(!reason.trim());
    if (!parsed.ok || problem || !reason.trim()) return;
    const body = {
      invoice_id: invoice.id,
      total_millimes: parsed.millimes,
      reason: reason.trim(),
      ticket_ref: ticketRef,
    };
    const note = await run(
      JSON.stringify(body),
      (client, key) => proposeFromClaim(client, body, key),
      onRefused,
    );
    if (!note) return;
    setAmount("");
    setReason("");
    onDone();
  }

  return (
    <div className="flex flex-col gap-3">
      {credit.invoices.length > 1 ? (
        <Field label={t("invoice")}>
          <Select
            value={invoice.id}
            disabled={locked}
            onChange={(e) => setInvoiceId(e.target.value)}
          >
            {credit.invoices.map((i) => (
              <option key={i.id} value={i.id}>
                {i.number}
              </option>
            ))}
          </Select>
        </Field>
      ) : (
        <KeyValue items={[{ term: t("invoice"), value: <Ltr>{invoice.number}</Ltr> }]} />
      )}
      {max === 0 && !locked ? (
        <p className="text-sm text-muted">{t("nothingLeft")}</p>
      ) : (
        <>
          <Field
            label={t("amount")}
            hint={unsure ? undefined : t.rich("max", { amount: () => <Money millimes={max} /> })}
            error={amountError ? t(amountError) : undefined}
          >
            <Input
              dir="ltr"
              inputMode="decimal"
              autoComplete="off"
              value={amount}
              disabled={locked}
              onChange={(e) => typed(setAmount, e.target.value)}
            />
          </Field>
          <Field label={t("reason")} error={missingReason ? t("reasonRequired") : undefined}>
            <Textarea
              dir="auto"
              maxLength={500}
              value={reason}
              disabled={locked}
              onChange={(e) => typed(setReason, e.target.value)}
            />
          </Field>
          <Button
            id={send}
            variant="secondary"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void propose()}
          >
            {t("submit")}
          </Button>
          <p className="text-xs text-muted">{t("hint")}</p>
        </>
      )}
      {error ? <Alert tone="error">{error}</Alert> : null}
    </div>
  );
}
