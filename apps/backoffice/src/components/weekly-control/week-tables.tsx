"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatMillimes, type Locale } from "@fastgo/i18n";
import { Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { WeeklyControl } from "@/lib/weekly-control";
import { CashStatusBadge, WithoutDriverMark } from "../cash/cash-status";
import { DateOnly, DateTime, Money, Name } from "../format";
import { LINK } from "../merchants/shared";

type Gap = WeeklyControl["cash_gaps"][number];

/** An amount with its sign, "+2,000 TND" or "-5,000 TND". */
export function SignedMoney({ millimes }: { millimes: number }) {
  const locale = useLocale() as Locale;
  return (
    <Ltr>
      {millimes > 0 ? "+" : ""}
      {formatMillimes(millimes, locale)}
    </Ltr>
  );
}

const bdi = (chunks: ReactNode) => <Name>{chunks}</Name>;
/** Amounts and numbers never break over two lines. */
const ONE_LINE = "whitespace-nowrap";

/** A cell of several lines: one block, so that on a phone the lines stay together beside the column name. */
function Lines({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-0.5">{children}</div>;
}
const Small = ({ children }: { children: ReactNode }) => (
  <span className="text-2xs text-muted">{children}</span>
);
/** A column name stays whole beside a long text on a phone. */
const LONG_TEXT = "[&>span[aria-hidden]]:shrink-0";

/** An instant in a narrow column: the day, then the time under it, neither broken. */
function Stamp({ value }: { value: string }) {
  return (
    <>
      <span className={ONE_LINE}>
        <DateTime value={value} style="date" />
      </span>
      <Small>
        <DateTime value={value} style="time" />
      </Small>
    </>
  );
}

export function CashGaps({ gaps }: { gaps: Gap[] }) {
  const t = useTranslations("backoffice.weeklyControl.gaps");
  const panel = useTranslations("backoffice.cash.panel");
  // Who says why, in the words of the cash desk's panel.
  const reason = (label: "countReason" | "driverReason", text: string | null) =>
    text ? (
      <span>{panel.rich("labelled", { label: panel(label), value: () => <bdi>{text}</bdi> })}</span>
    ) : null;
  return (
    <Table label={t("title")} caption={t("title")} stacked>
      <THead>
        <Tr>
          <Th>{t("driver")}</Th>
          <Th>{t("counted")}</Th>
          <Th alignEnd>{t("expected")}</Th>
          <Th alignEnd>{t("countedAmount")}</Th>
          <Th alignEnd>{t("gap")}</Th>
          <Th>{t("reason")}</Th>
          <Th>{t("status")}</Th>
        </Tr>
      </THead>
      <TBody>
        {gaps.map((gap) => (
          <Tr key={gap.session_id} data-session={gap.session_id}>
            <Td label={t("driver")} className={`${ONE_LINE} font-semibold`}>
              <Name>{gap.driver.name}</Name>
            </Td>
            <Td label={t("counted")}>
              <Lines>
                <Stamp value={gap.counted_at} />
                <Small>{t.rich("by", { name: gap.counted_by.name, bdi })}</Small>
              </Lines>
            </Td>
            <Td alignEnd label={t("expected")} className={ONE_LINE}>
              <Money millimes={gap.expected_millimes} />
            </Td>
            <Td alignEnd label={t("countedAmount")} className={ONE_LINE}>
              <Money millimes={gap.counted_millimes} />
            </Td>
            <Td
              alignEnd
              label={t("gap")}
              className={`${ONE_LINE} font-semibold ${gap.gap_millimes < 0 ? "text-danger" : ""}`}
            >
              <SignedMoney millimes={gap.gap_millimes} />
            </Td>
            <Td label={t("reason")} className={LONG_TEXT}>
              <Lines>
                {reason("countReason", gap.count_reason)}
                {reason("driverReason", gap.driver_reason)}
              </Lines>
            </Td>
            <Td label={t("status")}>
              <GapState gap={gap} />
            </Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

/** The status of the session, then what was decided on the gap: the accountant's escalation and the final decision. */
function GapState({ gap }: { gap: Gap }) {
  const t = useTranslations("backoffice.cash.panel");
  const { escalation, resolution } = gap;
  const decision = (
    key: "escalatedBy" | "resolvedJustified" | "resolvedUnjustified",
    of: {
      by: { name: string };
      reason: string;
    },
  ) => (
    <Small>
      <span className="font-medium text-ink">{t.rich(key, { name: of.by.name, bdi })}</span>
      <br />
      {t.rich("reason", { reason: of.reason, bdi })}
    </Small>
  );
  return (
    <div className="flex min-w-0 flex-col items-start gap-1 group-data-stacked/table:@max-[600px]:items-end">
      <CashStatusBadge session={{ status: gap.status, late: false }} />
      {gap.settled_without_driver ? <WithoutDriverMark /> : null}
      {escalation ? decision("escalatedBy", escalation) : null}
      {resolution
        ? decision(
            resolution.decision === "justified" ? "resolvedJustified" : "resolvedUnjustified",
            resolution,
          )
        : null}
    </div>
  );
}

function InvoiceLink({ id, number }: { id: string; number: string }) {
  return (
    <Link href={`/factures/${id}`} className={`${LINK} ${ONE_LINE}`}>
      <Ltr mono>{number}</Ltr>
    </Link>
  );
}

export function CanceledPayments({ payments }: { payments: WeeklyControl["canceled_payments"] }) {
  const t = useTranslations("backoffice.weeklyControl");
  const payment = useTranslations("backoffice.payments");
  const who = (party: { name: string } | null) =>
    party ? <Name>{party.name}</Name> : t("platform");
  return (
    <Table label={t("canceled.title")} caption={t("canceled.title")} stacked>
      <THead>
        <Tr>
          <Th>{t("canceled.invoice")}</Th>
          <Th alignEnd>{t("canceled.amount")}</Th>
          <Th>{t("canceled.method")}</Th>
          <Th>{t("canceled.paid")}</Th>
          <Th>{t("canceled.canceledAt")}</Th>
          <Th>{t("canceled.reason")}</Th>
        </Tr>
      </THead>
      <TBody>
        {payments.map((p) => (
          <Tr key={p.payment_id} data-payment={p.payment_id}>
            <Td label={t("canceled.invoice")}>
              <InvoiceLink id={p.invoice_id} number={p.invoice_number} />
            </Td>
            <Td alignEnd label={t("canceled.amount")} className={ONE_LINE}>
              <Money millimes={p.amount_millimes} />
            </Td>
            <Td label={t("canceled.method")}>
              <Lines>
                <span>{payment(`methods.${p.method}`)}</span>
                <Small>
                  {p.reference ? <Ltr mono>{p.reference}</Ltr> : payment("noReference")}
                </Small>
              </Lines>
            </Td>
            <Td label={t("canceled.paid")}>
              <Lines>
                <span className={ONE_LINE}>
                  <DateOnly value={p.paid_on} />
                </span>
                <Small>{who(p.entered_by)}</Small>
              </Lines>
            </Td>
            <Td label={t("canceled.canceledAt")}>
              <Lines>
                <Stamp value={p.canceled_at} />
                <Small>{who(p.canceled_by)}</Small>
              </Lines>
            </Td>
            <Td label={t("canceled.reason")} className={LONG_TEXT}>
              {p.cancel_reason === "cashCorrected" ? (
                t("canceled.cashCorrected")
              ) : (
                <bdi>{p.cancel_reason}</bdi>
              )}
            </Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

export function CreditNotes({ notes }: { notes: WeeklyControl["credit_notes"] }) {
  const t = useTranslations("backoffice.weeklyControl.creditNotes");
  return (
    <Table label={t("title")} caption={t("title")} stacked>
      <THead>
        <Tr>
          <Th>{t("number")}</Th>
          <Th>{t("invoice")}</Th>
          <Th alignEnd>{t("total")}</Th>
          <Th>{t("reason")}</Th>
          <Th>{t("proposedBy")}</Th>
          <Th>{t("approvedBy")}</Th>
          <Th>{t("issued")}</Th>
        </Tr>
      </THead>
      <TBody>
        {notes.map((note) => (
          <Tr key={note.credit_note_id} data-credit-note={note.credit_note_id}>
            <Td label={t("number")}>
              <Ltr mono className={ONE_LINE}>
                {note.number}
              </Ltr>
            </Td>
            <Td label={t("invoice")}>
              <InvoiceLink id={note.invoice_id} number={note.invoice_number} />
            </Td>
            <Td alignEnd label={t("total")} className={ONE_LINE}>
              <Money millimes={note.total_millimes} />
            </Td>
            <Td label={t("reason")} className={LONG_TEXT}>
              <bdi>{note.reason}</bdi>
            </Td>
            <Td label={t("proposedBy")}>
              <Name>{note.proposed_by.name}</Name>
            </Td>
            <Td label={t("approvedBy")}>
              <Name>{note.approved_by.name}</Name>
            </Td>
            <Td label={t("issued")}>
              <Lines>
                <span>
                  <Name>{note.issued_by.name}</Name>
                </span>
                <Stamp value={note.issued_at} />
              </Lines>
            </Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}
