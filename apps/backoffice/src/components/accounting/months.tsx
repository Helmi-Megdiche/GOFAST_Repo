"use client";

import { useRef, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Badge, Button, Card, Checkbox, Field, Icon, Textarea } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  REOPEN_REASON_MAX,
  canCloseMonth,
  canReopenMonth,
  closeBlock,
  closeBody,
  closeMonth,
  dayAfterMonth,
  lastDayOfMonth,
  monthText,
  monthTitle,
  reopenMonth,
  reopenable,
  type AccountingMonths,
  type CloseRefusal,
  type Closing,
  type MonthsAnswer,
  type NextMonth,
  type ReopenRefusal,
} from "@/lib/accounting-months";
import { NO_EXPENSE_FILTERS, expenseSearch } from "@/lib/fleet-view";
import { canOpen, pathOf } from "@/lib/nav";
import { ConfirmDialog } from "../confirm-dialog";
import { DateOnly, DateTime, Name, ltrNumber } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useStepWith } from "../use-step";

type Done = (message: string) => void;

/** "Avant la clôture": the oldest open month, what is still open in it and, for the accountant, its closing. */
export function MonthCard({
  answer,
  role,
  reload,
  onDone,
  onStale,
}: {
  answer: MonthsAnswer | null;
  role: BackofficeRole;
  reload: () => void;
  onDone: Done;
  /** A refusal showed that the page is out of date. */
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.accounting.months");
  const locale = useLocale() as Locale;
  const next = answer?.status === "ok" ? answer.months.next : null;
  return (
    <Card
      as="section"
      aria-labelledby="closing-title"
      className="flex max-w-2xl min-w-0 flex-col gap-3"
    >
      <div>
        <h2 id="closing-title" className="text-h4">
          {t("title")}
        </h2>
        {next ? <p className="text-sm text-muted">{monthTitle(next.month, locale)}</p> : null}
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : next ? (
        <Checklist key={next.month} next={next} role={role} onDone={onDone} onStale={onStale} />
      ) : (
        <p className="text-sm text-muted">{t("none")}</p>
      )}
    </Card>
  );
}

function Row({ done, children }: { done: boolean; children: ReactNode }) {
  const t = useTranslations("backoffice.accounting.months");
  return (
    <li className="flex items-start gap-2.5 text-sm" data-done={done}>
      <Icon
        name={done ? "ok" : "warn"}
        className={`mt-px size-[18px] shrink-0 ${done ? "text-success" : "text-warning"}`}
      />
      <span className="min-w-0">
        <span className="sr-only">{t(done ? "done" : "todo")} </span>
        {children}
      </span>
    </li>
  );
}

function Checklist({
  next,
  role,
  onDone,
  onStale,
}: {
  next: NextMonth;
  role: BackofficeRole;
  onDone: Done;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.accounting.months");
  const closes = canCloseMonth(role);
  const [bank, setBank] = useState(false);
  const [cash, setCash] = useState(false);
  const { open_cash_sessions, undecided_counts, ttn_pending, expenses_without_receipt } =
    next.checks;
  const block = closeBlock(next, bank, cash);
  const count = (key: "openCash" | "counts" | "ttn" | "expenses", value: number) =>
    t.rich(`checks.${key}`, { count: value, n: ltrNumber });
  return (
    <>
      <ul className="flex flex-col gap-2.5">
        <Row done={open_cash_sessions === 0}>
          {open_cash_sessions === 0 ? t("checks.cashDone") : count("openCash", open_cash_sessions)}
          {open_cash_sessions > 0 && canOpen(role, "caisses") ? (
            <>
              {" "}
              <Link href={pathOf("caisses")} className="font-medium text-orange-dark underline">
                {t("checks.cashLink")}
              </Link>
            </>
          ) : null}
        </Row>
        {closes && open_cash_sessions > 0 ? (
          <li className="flex flex-col gap-1 ps-7">
            <Checkbox
              label={t("acceptCash")}
              checked={cash}
              aria-describedby="accept-cash-hint"
              onChange={(e) => setCash(e.target.checked)}
            />
            <p id="accept-cash-hint" className="ps-7 text-2xs text-muted">
              {t("acceptCashHint")}
            </p>
          </li>
        ) : null}
        {closes ? (
          <li>
            <Checkbox
              label={t("bankChecked")}
              checked={bank}
              onChange={(e) => setBank(e.target.checked)}
            />
          </li>
        ) : null}
        <Row done={undecided_counts === 0}>
          {undecided_counts === 0 ? t("checks.countsDone") : count("counts", undecided_counts)}
        </Row>
        <Row done={ttn_pending === 0}>
          {ttn_pending === 0 ? t("checks.ttnDone") : count("ttn", ttn_pending)}
        </Row>
        {/* GES-07: a warning, it never blocks the closing. The list opens with the same days as the count. */}
        <Row done={expenses_without_receipt === 0}>
          {expenses_without_receipt === 0
            ? t("checks.expensesDone")
            : count("expenses", expenses_without_receipt)}
          {expenses_without_receipt > 0 && canOpen(role, "flotte") ? (
            <>
              {" "}
              <Link
                href={`${pathOf("flotte")}?${expenseSearch({
                  ...NO_EXPENSE_FILTERS,
                  to: lastDayOfMonth(next.month),
                  missing: true,
                })}`}
                className="font-medium text-orange-dark underline"
              >
                {t("checks.expensesLink")}
              </Link>
            </>
          ) : null}
        </Row>
      </ul>
      {closes ? (
        <div className="flex flex-col gap-2 border-t border-line pt-3">
          <CloseButton next={next} disabled={block !== null} onDone={onDone} onStale={onStale} />
          {block ? (
            <p id="close-block" className="text-sm text-muted">
              {block === "running"
                ? t.rich("block.running", {
                    date: () => <DateOnly value={dayAfterMonth(next.month)} />,
                  })
                : t(`block.${block}`)}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function CloseButton({
  next,
  disabled,
  onDone,
  onStale,
}: {
  next: NextMonth;
  disabled: boolean;
  onDone: Done;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.accounting.months");
  const locale = useLocale() as Locale;
  const [open, setOpen] = useState(false);
  const { busy, error, setError, run } = useStepWith<Closing, CloseRefusal>((refusal) =>
    t(`refusals.${refusal}`),
  );
  const outOfDate = useRef(false);
  const close = () => {
    setOpen(false);
    setError(null);
    if (outOfDate.current) onStale();
    outOfDate.current = false;
  };
  async function confirm() {
    // No Idempotency-Key: the route replays by state.
    const done = await run(
      next.month,
      (client) => closeMonth(client, next.month, closeBody(next)),
      (refusal) => {
        outOfDate.current = refusal !== "busy" && refusal !== "forbidden";
      },
    );
    if (!done) return;
    setOpen(false);
    onDone(t("closedDone", { month: monthTitle(done.month, locale) }));
  }
  return (
    <>
      <Button
        fullWidth
        disabled={disabled}
        aria-describedby={disabled ? "close-block" : undefined}
        onClick={() => setOpen(true)}
      >
        {t("close")}
      </Button>
      <ConfirmDialog
        open={open}
        title={t("closeDialog.title", { month: monthText(next.month, locale) })}
        confirm={t("close")}
        cancel={t("cancel")}
        sending={t("closeDialog.sending")}
        busy={busy}
        error={error}
        onConfirm={() => void confirm()}
        onClose={close}
      >
        <p>{t("closeDialog.text")}</p>
      </ConfirmDialog>
    </>
  );
}

const SHOWN = 6;

/** The last closings, newest first, with who reopened one, when and why. */
export function ClosedMonths({
  months,
  role,
  onDone,
  onStale,
}: {
  months: AccountingMonths;
  role: BackofficeRole;
  onDone: Done;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.accounting.months");
  const locale = useLocale() as Locale;
  const [all, setAll] = useState(false);
  const last = canReopenMonth(role) ? reopenable(months) : null;
  if (months.closings.length === 0) return null;
  const shown = all ? months.closings : months.closings.slice(0, SHOWN);
  const who = (key: "closedBy" | "reopenedBy", name: string, at: string) =>
    t.rich(key, {
      name,
      bdi: (chunks) => <Name>{chunks}</Name>,
      time: () => <DateTime value={at} />,
    });
  return (
    <Card as="section" flush aria-labelledby="closed-months-title" className="min-w-0">
      <h2 id="closed-months-title" className="border-b border-line px-5 py-3.5 text-h4">
        {t("lastClosed")}
      </h2>
      <ul>
        {shown.map((closing) => (
          <li
            key={`${closing.month}-${closing.closed_at}`}
            className="flex flex-wrap items-start justify-between gap-3 border-b border-row-line px-5 py-3 text-sm last:border-b-0"
          >
            <div className="flex min-w-0 flex-1 basis-64 flex-col items-start gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-semibold">{monthTitle(closing.month, locale)}</h3>
                <Badge tone={closing.reopened ? "warning" : "success"}>
                  {t(closing.reopened ? "reopened" : "closed")}
                </Badge>
              </div>
              <p className="text-muted">
                {who("closedBy", closing.closed_by.name, closing.closed_at)}
              </p>
              {closing.reopened ? (
                <>
                  <p className="text-muted">
                    {who("reopenedBy", closing.reopened.by.name, closing.reopened.at)}
                  </p>
                  <p className="break-words">
                    {t.rich("reason", {
                      reason: closing.reopened.reason,
                      bdi: (chunks) => <bdi dir="auto">{chunks}</bdi>,
                    })}
                  </p>
                </>
              ) : null}
            </div>
            {closing === last ? (
              <ReopenButton month={closing.month} onDone={onDone} onStale={onStale} />
            ) : null}
          </li>
        ))}
      </ul>
      {months.closings.length > SHOWN ? (
        <div className="border-t border-line px-5 py-3">
          <Button size="sm" variant="secondary" aria-expanded={all} onClick={() => setAll(!all)}>
            {all
              ? t("showLess")
              : t.rich("showAll", { count: months.closings.length, n: ltrNumber })}
          </Button>
        </div>
      ) : null}
    </Card>
  );
}

function ReopenButton({
  month,
  onDone,
  onStale,
}: {
  month: string;
  onDone: Done;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.accounting.months");
  const locale = useLocale() as Locale;
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const { busy, error, setError, run } = useStepWith<Closing, ReopenRefusal>((refusal) =>
    t(`refusals.${refusal}`),
  );
  const outOfDate = useRef(false);
  const close = () => {
    setOpen(false);
    setError(null);
    setReason("");
    setMissing(false);
    if (outOfDate.current) onStale();
    outOfDate.current = false;
  };
  async function confirm() {
    const text = reason.trim();
    if (text === "") {
      setMissing(true);
      field.current?.focus();
      return;
    }
    const done = await run(
      `${month}\n${text}`,
      (client) => reopenMonth(client, month, text),
      (refusal) => {
        outOfDate.current = refusal === "notClosed" || refusal === "notLast";
      },
    );
    if (!done) return;
    setOpen(false);
    onDone(t("reopenedDone", { month: monthTitle(done.month, locale) }));
  }
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
        {t("reopen")}
      </Button>
      <ConfirmDialog
        open={open}
        title={t("reopenDialog.title", { month: monthText(month, locale) })}
        confirm={t("reopen")}
        cancel={t("cancel")}
        sending={t("reopenDialog.sending")}
        busy={busy}
        error={error}
        onConfirm={() => void confirm()}
        onClose={close}
      >
        <p>{t("reopenDialog.text")}</p>
        <Field
          label={t("reopenDialog.reason")}
          required
          error={missing ? t("reopenDialog.reasonRequired") : undefined}
        >
          <Textarea
            ref={field}
            rows={3}
            dir="auto"
            maxLength={REOPEN_REASON_MAX}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setMissing(false);
            }}
          />
        </Field>
      </ConfirmDialog>
    </>
  );
}
