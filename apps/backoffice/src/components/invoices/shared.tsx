"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Badge, type BadgeTone } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";
import { isMonthOver, type InvoiceDraft } from "@/lib/invoice-drafts";
import type { CreditNoteStatus, InvoiceStatus } from "@/lib/invoices-filters";
import type { PaymentStatus } from "@/lib/payments-filters";
import {
  creditNotePdfHref,
  invoicePdfHref,
  receiptHref,
  type CreditNote,
  type Refusal,
} from "@/lib/invoices";
import { useStepWith } from "../use-step";

const INVOICE_TONE: Record<InvoiceStatus, BadgeTone> = {
  unpaid: "warning",
  partial: "orange",
  paid: "success",
};
/** The payment state of an invoice (ESP-05). */
export function InvoiceStatusBadge({ status }: { status: InvoiceStatus }) {
  const t = useTranslations("backoffice.invoices.status");
  return (
    <Badge tone={INVOICE_TONE[status]} icon={status === "paid" ? "check" : undefined}>
      {t(status)}
    </Badge>
  );
}

const DOCUMENT_LINK = "font-semibold text-orange-dark underline";

/** ESP-05: a PDF of the API as a plain download link. The accessible name carries the number, so several on one page are distinct. */
export function InvoicePdfLink({ id, number }: { id: string; number: string }) {
  const t = useTranslations("backoffice.invoices.pdf");
  const locale = useLocale() as Locale;
  return (
    <a
      href={invoicePdfHref(id, locale)}
      download
      aria-label={t("of", { number })}
      className={DOCUMENT_LINK}
    >
      {t("label")}
    </a>
  );
}

/** An issued credit note only (the API refuses the others); nothing otherwise. */
export function CreditNotePdfLink({
  note,
}: {
  note: Pick<CreditNote, "id" | "status" | "number">;
}) {
  const t = useTranslations("backoffice.invoices.pdf");
  const locale = useLocale() as Locale;
  if (note.status !== "issued" || !note.number) return null;
  return (
    <a
      href={creditNotePdfHref(note.id, locale)}
      download
      aria-label={t("of", { number: note.number })}
      className={`self-start ${DOCUMENT_LINK}`}
    >
      {t("label")}
    </a>
  );
}

/** The receipt of an invoice's valid payments (DR26: render it for the accountant only, and only when there is one). */
export function ReceiptLink({
  invoiceId,
  number,
  className = "",
}: {
  invoiceId: string;
  number: string;
  className?: string;
}) {
  const t = useTranslations("backoffice.payments.receipt");
  const locale = useLocale() as Locale;
  return (
    <a
      href={receiptHref(invoiceId, locale)}
      download
      aria-label={t("of", { number })}
      className={`${DOCUMENT_LINK} ${className}`}
    >
      {t("label")}
    </a>
  );
}

const CREDIT_TONE: Record<CreditNoteStatus, BadgeTone> = {
  proposed: "warning",
  approved: "info",
  issued: "success",
};
/** The step a credit note is at (R803). */
export function CreditStatusBadge({ status }: { status: CreditNoteStatus }) {
  const t = useTranslations("backoffice.invoices.credit.status");
  return (
    <Badge tone={CREDIT_TONE[status]} icon={status === "issued" ? "check" : undefined}>
      {t(status)}
    </Badge>
  );
}

/** A payment is valid, or canceled and kept with its trace (R608). */
export function PaymentStatusBadge({ status }: { status: PaymentStatus }) {
  const t = useTranslations("backoffice.payments.status");
  return status === "valid" ? (
    <Badge tone="success" icon="check">
      {t("valid")}
    </Badge>
  ) : (
    <Badge tone="danger" icon="warn">
      {t("canceled")}
    </Badge>
  );
}

/** FIN-02: an open draft waits for the end of its month, then for the accountant. */
export function DraftStatusBadge({ draft }: { draft: Pick<InvoiceDraft, "status" | "period"> }) {
  const t = useTranslations("backoffice.invoices.drafts.status");
  if (draft.status === "issued")
    return (
      <Badge tone="success" icon="check">
        {t("issued")}
      </Badge>
    );
  return isMonthOver(draft.period, todayTunis()) ? (
    <Badge tone="warning">{t("toIssue")}</Badge>
  ) : (
    <Badge tone="neutral">{t("running")}</Badge>
  );
}

/** `useStep` with the refusals of the invoice screens. */
export function useStep<T>() {
  const t = useTranslations("backoffice.invoices.errors");
  return useStepWith<T, Refusal>((refusal) => t(refusal));
}

/** The message of a refusal, for a screen that runs its own request. */
export function useRefusalText() {
  return useTranslations("backoffice.invoices.errors");
}
