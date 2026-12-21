"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Badge, Button, type BadgeTone } from "@fastgo/ui";
import type { ApiClient } from "@/lib/api";
import { createAttemptKeys } from "@/lib/cash";
import type { CreditNoteStatus, InvoiceStatus } from "@/lib/invoices-filters";
import type { PaymentStatus } from "@/lib/payments-filters";
import {
  creditNotePdfHref,
  invoicePdfHref,
  receiptHref,
  type CreditNote,
  type ListAnswer,
  type StepAnswer,
} from "@/lib/invoices";
import { useSession } from "../session";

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

/**
 * Runs a step and shows what came of it: a refusal says why in the person's language, never with the server's text. A cut keeps the key (the
 * retry replays the first answer, R202); an answer that ends the attempt (success or a refusal other than busy) takes a new key next time.
 */
export function useStep<T>() {
  const t = useTranslations("backoffice.invoices.errors");
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keys = useRef(createAttemptKeys());
  /** Resolves with the item on success, `null` otherwise (the error is then set). */
  async function run(
    fingerprint: string,
    send: (client: ApiClient, key: string) => Promise<StepAnswer<T>>,
  ): Promise<T | null> {
    setBusy(true);
    setError(null);
    const answer = await send(client, keys.current.forAttempt(fingerprint));
    setBusy(false);
    if (answer.status === "ok") {
      keys.current.done();
      return answer.item;
    }
    if (answer.status === "unauthorized") reload();
    else if (answer.status === "refused") {
      if (answer.refusal !== "busy") keys.current.done();
      setError(t(answer.refusal));
    } else setError(t("unavailable"));
    return null;
  }
  return { busy, error, setError, run, client };
}

/** The message of a refusal, for a screen that runs its own request. */
export function useRefusalText() {
  return useTranslations("backoffice.invoices.errors");
}

type Extra<T> = { base: ListAnswer<T>; items: T[]; next: string | null };

/**
 * "Load more" on a cursor list: the first page comes from the read, the next ones are appended here. A new read (a reload, another filter)
 * is a new `answer` object, which drops what was appended, so the list never shows pages from before.
 */
export function usePagedList<T>(
  answer: Extract<ListAnswer<T>, { status: "ok" }>,
  loadPage: (client: ApiClient, cursor: string) => Promise<ListAnswer<T>>,
) {
  const { client } = useSession();
  const [extra, setExtra] = useState<Extra<T> | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const current = extra && extra.base === answer ? extra : null;
  const items = current ? [...answer.items, ...current.items] : answer.items;
  const next = current ? current.next : answer.nextCursor;
  async function more() {
    if (next === null) return;
    setBusy(true);
    setFailed(false);
    const page = await loadPage(client, next);
    setBusy(false);
    if (page.status !== "ok") return setFailed(true);
    setExtra({
      base: answer,
      items: [...(current?.items ?? []), ...page.items],
      next: page.nextCursor,
    });
  }
  return { items, hasMore: next !== null, busy, failed, more };
}

/** The footer of a list: how many rows are shown, and the button for the next page. */
export function MoreFooter({
  count,
  hasMore,
  busy,
  failed,
  onMore,
}: {
  count: number;
  hasMore: boolean;
  busy: boolean;
  failed: boolean;
  onMore: () => void;
}) {
  const t = useTranslations("backoffice.invoices");
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
      <p className="text-sm text-muted">
        {t.rich("shown", { count, n: (chunks) => <bdi dir="ltr">{chunks}</bdi> })}
      </p>
      {failed ? <Alert tone="error">{t("error")}</Alert> : null}
      {hasMore ? (
        <Button size="sm" variant="secondary" onClick={onMore} disabled={busy} aria-busy={busy}>
          {t("loadMore")}
        </Button>
      ) : null}
    </div>
  );
}
