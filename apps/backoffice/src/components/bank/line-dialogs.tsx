"use client";

import { useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Field, Input, Ltr, Textarea } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  fetchCandidates,
  sumMillimes,
  type BankLine,
  type BankPayment,
} from "@/lib/bank-statements";
import { DateOnly, Money, Name } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";

const MOST = 50;

/** One payment on two short lines: invoice and customer, then how much, how and when. */
export function PaymentFacts({ payment, link = false }: { payment: BankPayment; link?: boolean }) {
  const t = useTranslations("backoffice.payments.methods");
  const number = <Ltr mono>{payment.invoice_number}</Ltr>;
  return (
    <span className="flex min-w-0 flex-col gap-0.5 text-start">
      <span className="flex flex-wrap items-baseline gap-x-2">
        {link ? (
          <Link
            href={`/factures/${payment.invoice_id}`}
            className="font-semibold text-orange-dark underline"
          >
            {number}
          </Link>
        ) : (
          <span className="font-semibold">{number}</span>
        )}
        <Name>{payment.customer_name}</Name>
      </span>
      <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted">
        <span className="font-semibold text-ink">
          <Money millimes={payment.amount_millimes} />
        </span>
        <span>{t(payment.method)}</span>
        <DateOnly value={payment.paid_on} />
        <Ltr mono>{payment.reference}</Ltr>
      </span>
    </span>
  );
}

/** Tick payments until their total is the line's amount, to the millime. */
export function MatchDialog({
  line,
  busy,
  error,
  onMatch,
  onClose,
}: {
  line: BankLine;
  busy: boolean;
  error: string | null;
  onMatch: (ids: string[]) => void;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.bankStatements.match");
  // The searched text is a customer or a reference: it stays here, never in the address.
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<readonly BankPayment[]>([]);
  const { answer, reload } = useRead(
    (client) => fetchCandidates(client, line.id, q),
    `bank-candidates:${line.id}:${q}`,
  );
  const found = answer?.status === "ok" ? answer.item.items : [];
  // What is ticked stays on screen when another search does not find it.
  const rows = [...picked.filter((p) => !found.some((f) => f.id === p.id)), ...found];
  const sum = sumMillimes(picked);
  const gap = line.amount_millimes - sum;
  const ready = gap === 0 && picked.length > 0 && picked.length <= MOST;

  const search = (event: FormEvent) => {
    event.preventDefault();
    const next = text.trim();
    if (next.length !== 1) setQ(next);
  };
  const toggle = (payment: BankPayment) =>
    setPicked((now) =>
      now.some((p) => p.id === payment.id)
        ? now.filter((p) => p.id !== payment.id)
        : [...now, payment],
    );
  const money = (millimes: number) => {
    const Amount = () => <Money millimes={millimes} />;
    return Amount;
  };

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      locked={busy}
      title={t("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={busy}>
            {t("cancel")}
          </Button>
          <Button
            onClick={() => onMatch(picked.map((p) => p.id))}
            disabled={busy || !ready}
            aria-busy={busy}
          >
            {t("submit")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-start text-ink">
        <p>
          {t.rich("line", {
            date: () => <DateOnly value={line.day} />,
            amount: money(line.amount_millimes),
          })}
          <span className="block text-muted [overflow-wrap:anywhere]">
            <bdi>{line.label}</bdi>
          </span>
        </p>
        <form onSubmit={search} className="flex flex-col gap-2 sm:flex-row sm:items-start">
          <Field label={t("search")} hint={t("searchHint")} className="flex-1">
            <Input
              type="search"
              autoComplete="off"
              maxLength={80}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (e.target.value === "") setQ("");
              }}
            />
          </Field>
          <Button type="submit" variant="secondary" className="self-start sm:mt-[22px]">
            {t("searchRun")}
          </Button>
        </form>
        <p className="text-xs text-muted">{q ? t("results") : t("window")}</p>
        {answer === null ? (
          <Loading>{t("loading")}</Loading>
        ) : answer.status !== "ok" ? (
          <ReadError message={t("error")} retry={t("searchRun")} onRetry={reload} />
        ) : null}
        {answer?.status === "ok" && rows.length === 0 ? (
          <p>
            {t.rich("none", {
              link: (chunks) => (
                <Link href="/factures" className="font-semibold text-orange-dark underline">
                  {chunks}
                </Link>
              ),
            })}
          </p>
        ) : null}
        {rows.length > 0 ? (
          <ul
            aria-label={t("list")}
            className="flex max-h-[30vh] sm:max-h-[38vh] flex-col overflow-y-auto rounded-lg border border-line"
          >
            {rows.map((payment) => (
              <li key={payment.id} className="border-b border-row-line last:border-b-0">
                <label className="flex cursor-pointer items-start gap-3 px-3 py-2.5 has-checked:bg-orange-light">
                  <input
                    type="checkbox"
                    checked={picked.some((p) => p.id === payment.id)}
                    onChange={() => toggle(payment)}
                    className="mt-1 size-[18px] shrink-0 accent-orange"
                  />
                  <PaymentFacts payment={payment} />
                </label>
              </li>
            ))}
          </ul>
        ) : null}
        {answer?.status === "ok" && answer.item.truncated ? (
          <p className="text-xs text-muted">{t("truncated")}</p>
        ) : null}
        <div aria-live="polite" data-total className="rounded-lg bg-fill-subtle px-3 py-2">
          <p className="font-semibold">
            {t.rich("total", { sum: money(sum), target: money(line.amount_millimes) })}
          </p>
          <p className="text-xs text-muted">
            {picked.length > MOST
              ? t("tooMany")
              : gap === 0
                ? t("equal")
                : gap > 0
                  ? t.rich("missing", { amount: money(gap) })
                  : t.rich("over", { amount: money(-gap) })}
          </p>
        </div>
        {error ? <Alert tone="error">{error}</Alert> : null}
      </div>
    </Dialog>
  );
}

export function AsideDialog({
  busy,
  error,
  onSubmit,
  onClose,
}: {
  busy: boolean;
  error: string | null;
  onSubmit: (reason: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.bankStatements.aside");
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  return (
    <Dialog
      open
      onClose={onClose}
      locked={busy}
      title={t("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={busy}>
            {t("cancel")}
          </Button>
          <Button
            disabled={busy}
            aria-busy={busy}
            onClick={() => {
              const text = reason.trim();
              setMissing(text === "");
              if (text !== "") onSubmit(text);
            }}
          >
            {t("submit")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-start text-ink">
        <Field
          label={t("reason")}
          hint={t("hint")}
          required
          error={missing ? t("missing") : undefined}
        >
          <Textarea
            rows={3}
            maxLength={200}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
        {error ? <Alert tone="error">{error}</Alert> : null}
      </div>
    </Dialog>
  );
}
