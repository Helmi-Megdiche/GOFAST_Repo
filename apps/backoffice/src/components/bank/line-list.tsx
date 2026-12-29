"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Icon, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import {
  fetchBankLines,
  matchLine,
  reopenLine,
  setAsideLine,
  type BankLine,
  type BankLinesAnswer,
  type BankLineQuery,
  type BankPayment,
} from "@/lib/bank-statements";
import { ConfirmDialog } from "../confirm-dialog";
import { DateOnly, Name, SignedMoney } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { AsideDialog, MatchDialog, PaymentFacts } from "./line-dialogs";
import { useBankStep } from "./shared";

export type LineNotice = "matched" | "setAside" | "reopened";

/** A cell whose content is long: in a card (below 480 px) it goes under its column name, not beside it. */
const BLOCK =
  "group-data-stacked/table:@max-cards:flex-col! group-data-stacked/table:@max-cards:items-start! group-data-stacked/table:@max-cards:text-start!";

export function LineList({
  answer,
  query,
  empty,
  heading,
  hidden,
  onHide,
  onDone,
  onStale,
}: {
  /** `askedAt`: when this read was asked (`performance.now()`). */
  answer: Extract<BankLinesAnswer, { status: "ok" }> & { askedAt: number };
  query: BankLineQuery;
  empty: string;
  heading: RefObject<HTMLHeadingElement | null>;
  /** The lines acted on, with the time of the action (`performance.now()`): kept by the page, which outlives this list. */
  hidden: ReadonlyMap<string, number>;
  onHide: (id: string, at: number) => void;
  onDone: (notice: LineNotice) => void;
  /** The server says the screen is out of date: read again. */
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.bankStatements.lines");
  const paged = usePagedList(answer, (client, cursor) => fetchBankLines(client, query, cursor));
  // A line acted on leaves its state: it goes at once, the lines and the counts are read again behind it. A read asked after the action
  // decides again, since a line can come back (its payment canceled, its match undone elsewhere); one asked before knows nothing of it.
  const items = paged.items.filter((line) => !(answer.askedAt < (hidden.get(line.id) ?? 0)));
  const body = useRef<HTMLDivElement>(null);
  const focusAt = useRef<number | null>(null);
  useEffect(() => {
    const at = focusAt.current;
    if (at === null) return;
    focusAt.current = null;
    const rows = body.current?.querySelectorAll("tr[data-line]") ?? [];
    const next = rows[Math.min(at, rows.length - 1)]?.querySelector<HTMLElement>("button");
    (next ?? heading.current)?.focus();
  }, [hidden, heading]);
  const state = query.state ?? "toMatch";

  return (
    <div ref={body} className="border-t border-line">
      {items.length === 0 ? (
        <p className="px-5 py-8 text-center text-muted">{empty}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("day")}</Th>
              <Th>{t("label")}</Th>
              <Th alignEnd>{t("amount")}</Th>
              {state === "toMatch" || state === "matched" ? <Th>{t("payment")}</Th> : null}
              {state === "setAside" ? <Th>{t("reason")}</Th> : null}
              {state !== "outgoing" ? <Th>{t("actions")}</Th> : null}
            </Tr>
          </THead>
          <TBody className="group-data-stacked/table:@max-cards:p-3">
            {items.map((line, index) => (
              <Row
                key={line.id}
                line={line}
                onStale={onStale}
                onDone={(notice) => {
                  focusAt.current = index;
                  onHide(line.id, performance.now());
                  onDone(notice);
                }}
              />
            ))}
          </TBody>
        </Table>
      )}
      <MoreFooter
        count={items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
    </div>
  );
}

function Row({
  line,
  onDone,
  onStale,
}: {
  line: BankLine;
  onDone: (notice: LineNotice) => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.bankStatements");
  // One key per action of this line, kept while the answer is lost (R202).
  const match = useBankStep<BankLine>();
  const aside = useBankStep<BankLine>();
  const reopen = useBankStep<BankLine>();
  const [open, setOpen] = useState<"choose" | "aside" | "unmatch" | null>(null);
  const staleRef = useRef(false);
  const noteStale = () => {
    staleRef.current = true;
  };
  const close = () => {
    setOpen(null);
    match.setError(null);
    aside.setError(null);
    reopen.setError(null);
    if (staleRef.current) onStale();
    staleRef.current = false;
  };
  const refresh = () => {
    staleRef.current = false;
    onStale();
  };
  const busy = match.busy || aside.busy || reopen.busy;
  const name = `${line.day} ${line.label}`;

  async function send(ids: string[]) {
    const done = await match.run(
      `${line.id}:${[...ids].sort().join()}`,
      (client, key) => matchLine(client, line.id, ids, key),
      noteStale,
    );
    if (done) onDone("matched");
  }
  async function setAside(reason: string) {
    const done = await aside.run(
      `${line.id}:${reason}`,
      (client, key) => setAsideLine(client, line.id, reason, key),
      noteStale,
    );
    if (done) onDone("setAside");
  }
  async function putBack() {
    const done = await reopen.run(
      line.id,
      (client, key) => reopenLine(client, line.id, key),
      noteStale,
    );
    if (done) onDone("reopened");
  }

  const out = line.amount_millimes < 0;
  // An error of a button of the row itself; a dialog shows its own.
  const rowError = open === null ? (match.error ?? reopen.error) : null;
  return (
    <Tr data-line={line.id}>
      <Td label={t("lines.day")} className="whitespace-nowrap">
        <DateOnly value={line.day} />
      </Td>
      <Td label={t("lines.label")} className={BLOCK}>
        <div className="flex min-w-0 flex-col items-start gap-0.5">
          <span className="font-semibold [overflow-wrap:anywhere]">
            <bdi>{line.label}</bdi>
          </span>
          {line.reference ? (
            <Ltr mono className="text-xs [overflow-wrap:anywhere] text-muted">
              {line.reference}
            </Ltr>
          ) : null}
          <span className="text-2xs text-muted">
            <Name>{line.account}</Name>
          </span>
        </div>
      </Td>
      <Td alignEnd label={t("lines.amount")}>
        <div className="flex flex-col items-end gap-1 whitespace-nowrap">
          <span className="text-base font-semibold tabular-nums">
            <SignedMoney millimes={line.amount_millimes} />
          </span>
          <Badge tone={out ? "neutral" : "success"}>{t(out ? "lines.out" : "lines.in")}</Badge>
        </div>
      </Td>
      {line.state === "toMatch" ? (
        <Td label={t("lines.payment")} className={BLOCK}>
          {line.suggested_payment ? (
            <div className="flex flex-col items-start gap-2">
              <Badge tone="info">{t("lines.suggested")}</Badge>
              <PaymentFacts payment={line.suggested_payment} />
              <Button
                size="sm"
                disabled={busy}
                aria-busy={match.busy}
                aria-label={t("lines.confirmOf", { line: name })}
                onClick={() => void send([(line.suggested_payment as BankPayment).id])}
              >
                <Icon name="check" size="sm" />
                {match.busy ? t("lines.sending") : t("lines.confirm")}
              </Button>
            </div>
          ) : (
            <span className="text-muted">{t("lines.noSuggestion")}</span>
          )}
          {rowError ? <RowError error={rowError} onRefresh={refresh} /> : null}
        </Td>
      ) : null}
      {line.state === "matched" ? (
        <Td label={t("lines.payment")} className={BLOCK}>
          <div className="flex flex-col items-start gap-2">
            {line.automatic ? <Badge tone="info">{t("lines.automatic")}</Badge> : null}
            {line.payments.map((payment) => (
              <PaymentFacts key={payment.id} payment={payment} link />
            ))}
          </div>
          {rowError ? <RowError error={rowError} onRefresh={refresh} /> : null}
        </Td>
      ) : null}
      {line.state === "setAside" ? (
        <Td label={t("lines.reason")} className={BLOCK}>
          <span className="[overflow-wrap:anywhere]">
            <bdi>{line.set_aside_reason}</bdi>
          </span>
          {rowError ? <RowError error={rowError} onRefresh={refresh} /> : null}
        </Td>
      ) : null}
      {line.state !== "outgoing" ? (
        <Td label={t("lines.actions")} className={BLOCK}>
          <div className="flex w-max max-w-full flex-col items-stretch gap-2">
            {line.state === "toMatch" ? (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  aria-label={t("lines.chooseOf", { line: name })}
                  onClick={() => setOpen("choose")}
                >
                  {t("lines.choose")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={t("lines.setAsideOf", { line: name })}
                  onClick={() => setOpen("aside")}
                >
                  {t("lines.setAside")}
                </Button>
              </>
            ) : line.state === "matched" ? (
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                aria-label={t("lines.unmatchOf", { line: name })}
                onClick={() => setOpen("unmatch")}
              >
                {t("lines.unmatch")}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                aria-busy={reopen.busy}
                aria-label={t("lines.reopenOf", { line: name })}
                onClick={() => void putBack()}
              >
                {reopen.busy ? t("lines.sending") : t("lines.reopen")}
              </Button>
            )}
          </div>
          {open === "choose" ? (
            <MatchDialog
              line={line}
              busy={match.busy}
              error={match.error}
              onMatch={(ids) => void send(ids)}
              onClose={close}
            />
          ) : null}
          {open === "aside" ? (
            <AsideDialog
              busy={aside.busy}
              error={aside.error}
              onSubmit={(reason) => void setAside(reason)}
              onClose={close}
            />
          ) : null}
          <ConfirmDialog
            destructive
            open={open === "unmatch"}
            title={t("unmatch.title")}
            confirm={t("unmatch.submit")}
            cancel={t("unmatch.keep")}
            sending={t("lines.sending")}
            busy={reopen.busy}
            error={reopen.error}
            onConfirm={() => void putBack()}
            onClose={close}
          >
            <p>{t("unmatch.text")}</p>
          </ConfirmDialog>
        </Td>
      ) : null}
    </Tr>
  );
}

function RowError({ error, onRefresh }: { error: string; onRefresh: () => void }) {
  const t = useTranslations("backoffice.bankStatements.lines");
  return (
    <Alert tone="error" className="mt-2">
      <span className="flex flex-col items-start gap-2">
        {error}
        <Button size="sm" variant="secondary" onClick={onRefresh}>
          {t("refresh")}
        </Button>
      </span>
    </Alert>
  );
}
