"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import {
  Alert,
  Button,
  Card,
  Field,
  Icon,
  Input,
  KpiTile,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { DateOnly, DateTime, Money, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import {
  canPayOut,
  canReadPayouts,
  fetchPayout,
  statementCsv,
  statementFileName,
  statementSums,
  transferPayout,
  type CodPayoutDetail,
} from "@/lib/cod";
import { todayTunis } from "@/lib/dates";
import { canSeeInvoices, isPayableDate } from "@/lib/invoices";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { saveFile } from "../save-file";
import { HIDE_EMPTY, LINK, PayoutStatusBadge, useMerchantStep, useRole } from "./shared";

/** A23 "Relevé" (PRO-04, R707, DR30): the figures, one line per parcel, the invoices deducted, and the transfer recorded by the accountant. */
export function StatementScreen({ id }: { id: string }) {
  const role = useRole();
  return role && canReadPayouts(role) ? <Statement id={id} /> : <ForbiddenPage />;
}

function BackLink() {
  const t = useTranslations("backoffice.payouts.statement");
  return (
    <Link href="/reversements" className={`flex items-center gap-1.5 self-start text-sm ${LINK}`}>
      <Icon name="al" size="sm" className="rtl:-scale-x-100" />
      {t("back")}
    </Link>
  );
}

function Statement({ id }: { id: string }) {
  const t = useTranslations("backoffice.payouts.statement");
  const { answer, reload } = useRead((client) => fetchPayout(client, id), `payout ${id}`);
  const [notice, setNotice] = useState<Notice>(null);
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status === "notFound")
    return (
      <>
        <BackLink />
        <PageHeader title={t("notFound")} />
        <Card>
          <p>{t("notFoundText")}</p>
        </Card>
      </>
    );
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />;
  return (
    <StatementView
      payout={answer.item}
      notice={notice}
      onChanged={(what) => {
        setNotice(what);
        reload();
      }}
    />
  );
}

/** What the last step left to say once the statement is read again: recorded, or already recorded by someone else. */
type Notice = "recorded" | "notPrepared" | null;

function StatementView({
  payout,
  notice,
  onChanged,
}: {
  payout: CodPayoutDetail;
  notice: Notice;
  onChanged: (notice: Notice) => void;
}) {
  const t = useTranslations("backoffice.payouts.statement");
  const locale = useLocale() as Locale;
  const role = useRole();
  const errors = useTranslations("backoffice.merchantErrors");
  const columns = useTranslations("backoffice.payouts.columns");
  const sums = statementSums(payout);
  if (!role) return null;
  const download = () => {
    const csv = statementCsv(payout, {
      locale,
      head: { company: columns("merchant"), date: t("payoutDate") },
      parcels: [
        t("columns.tracking"),
        t("columns.barcode"),
        t("columns.delivered"),
        t("columns.asked"),
        t("columns.collected"),
        t("columns.fee"),
      ],
      deductions: [t("columns.invoice"), t("columns.due"), t("columns.amount")],
      totals: {
        collected: t("collected"),
        fees: t("fees"),
        deducted: t("deducted"),
        net: t("net"),
      },
    });
    saveFile(new Blob([csv], { type: "text/csv;charset=utf-8" }), statementFileName(payout));
  };
  return (
    <>
      <BackLink />
      <PageHeader
        title={t("title")}
        subtitle={t.rich("subtitle", {
          company: () => <Name>{payout.company_name}</Name>,
          date: () => <DateOnly value={payout.payout_on} />,
        })}
        actions={
          <>
            <PayoutStatusBadge payout={payout} />
            <Button variant="secondary" size="sm" onClick={download}>
              {t("download")}
            </Button>
          </>
        }
      />
      {notice === "recorded" ? <Alert tone="success">{t("transfer.done")}</Alert> : null}
      {notice === "notPrepared" ? <Alert tone="warning">{errors("notPrepared")}</Alert> : null}
      {payout.transferred_on ? (
        <p>
          {t.rich("transferredOn", {
            date: () => <DateOnly value={payout.transferred_on!} />,
            ref: () => <Ltr mono>{payout.transfer_reference}</Ltr>,
          })}
        </p>
      ) : null}
      {sums.consistent ? null : <Alert tone="error">{t("mismatch")}</Alert>}
      <section
        aria-label={t("figures")}
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
      >
        <KpiTile label={t("collected")} value={<Money millimes={payout.collected_millimes} />} />
        <KpiTile label={t("fees")} value={<Money millimes={payout.fees_millimes} />} />
        <KpiTile label={t("deducted")} value={<Money millimes={payout.deducted_millimes} />} />
        <KpiTile label={t("net")} value={<Money millimes={payout.net_millimes} />} tone="navy" />
      </section>
      {payout.status === "prepared" && canPayOut(role) && sums.consistent ? (
        <TransferForm payout={payout} onChanged={onChanged} />
      ) : null}
      <TableCard title={t("lines")} id="lines-title">
        <Table label={t("linesCaption")} caption={t("linesCaption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.tracking")}</Th>
              <Th>{t("columns.barcode")}</Th>
              <Th>{t("columns.delivered")}</Th>
              <Th alignEnd>{t("columns.asked")}</Th>
              <Th alignEnd>{t("columns.collected")}</Th>
              <Th alignEnd>{t("columns.fee")}</Th>
            </Tr>
          </THead>
          <TBody>
            {payout.lines.map((line) => (
              <Tr key={line.parcel_id}>
                <Td label={t("columns.tracking")}>
                  <Ltr mono>{line.tracking_number}</Ltr>
                </Td>
                <Td label={t("columns.barcode")}>
                  <Ltr mono>{line.barcode}</Ltr>
                </Td>
                <Td label={t("columns.delivered")}>
                  <DateTime value={line.delivered_at} />
                </Td>
                <Td alignEnd label={t("columns.asked")}>
                  <Money millimes={line.cod_millimes} />
                </Td>
                <Td alignEnd label={t("columns.collected")}>
                  <Money millimes={line.collected_millimes} />
                </Td>
                <Td alignEnd label={t("columns.fee")}>
                  <Money millimes={line.fee_millimes} />
                </Td>
              </Tr>
            ))}
            <Tr data-total="lines" className="font-semibold">
              <Td>{t("total")}</Td>
              <Td className={HIDE_EMPTY} />
              <Td className={HIDE_EMPTY} />
              <Td alignEnd label={t("columns.asked")}>
                <Money millimes={sums.cod} />
              </Td>
              <Td alignEnd label={t("columns.collected")}>
                <Money millimes={sums.collected} />
              </Td>
              <Td alignEnd label={t("columns.fee")}>
                <Money millimes={sums.fees} />
              </Td>
            </Tr>
          </TBody>
        </Table>
      </TableCard>
      {payout.deductions.length > 0 ? (
        <TableCard title={t("deducted")} id="deductions-title">
          <Table label={t("deducted")} caption={t("deducted")} stacked>
            <THead>
              <Tr>
                <Th>{t("columns.invoice")}</Th>
                <Th>{t("columns.due")}</Th>
                <Th alignEnd>{t("columns.amount")}</Th>
              </Tr>
            </THead>
            <TBody>
              {payout.deductions.map((d) => (
                <Tr key={d.invoice_id}>
                  <Td label={t("columns.invoice")}>
                    {canSeeInvoices(role) ? (
                      <Link href={`/factures/${d.invoice_id}`} className={LINK}>
                        <Ltr mono>{d.invoice_number}</Ltr>
                      </Link>
                    ) : (
                      <Ltr mono>{d.invoice_number}</Ltr>
                    )}
                  </Td>
                  <Td label={t("columns.due")}>
                    <DateOnly value={d.due_on} />
                  </Td>
                  <Td alignEnd label={t("columns.amount")}>
                    <Money millimes={d.amount_millimes} />
                  </Td>
                </Tr>
              ))}
              <Tr data-total="deductions" className="font-semibold">
                <Td>{t("total")}</Td>
                <Td className={HIDE_EMPTY} />
                <Td alignEnd label={t("columns.amount")}>
                  <Money millimes={sums.deducted} />
                </Td>
              </Tr>
            </TBody>
          </Table>
        </TableCard>
      ) : null}
    </>
  );
}

function TableCard({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Card as="section" flush aria-labelledby={id} className="flex min-w-0 flex-col">
      <h2 id={id} className="px-5 pt-5 pb-3 text-h4">
        {title}
      </h2>
      {children}
    </Card>
  );
}

function TransferForm({
  payout,
  onChanged,
}: {
  payout: CodPayoutDetail;
  onChanged: (notice: Notice) => void;
}) {
  const t = useTranslations("backoffice.payouts.statement.transfer");
  const today = todayTunis();
  const { busy, error, run } = useMerchantStep<CodPayoutDetail>();
  const [reference, setReference] = useState("");
  const [date, setDate] = useState(today);
  const [problem, setProblem] = useState<"reference" | "date" | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const ref = reference.trim();
    if (ref === "") return setProblem("reference");
    if (!isPayableDate(date, todayTunis())) return setProblem("date");
    setProblem(null);
    const body = { reference: ref, transferred_on: date };
    const done = await run(
      `${ref}\n${date}`,
      (client, key) => transferPayout(client, payout.id, body, key),
      // Someone else recorded it: the statement is read again.
      (refusal) => {
        if (refusal === "notPrepared") onChanged("notPrepared");
      },
    );
    if (done) onChanged("recorded");
  }
  return (
    <Card as="section" aria-labelledby="transfer-title" className="flex flex-col gap-3">
      <h2 id="transfer-title" className="text-h4">
        {t("title")}
      </h2>
      <form
        noValidate
        onSubmit={(e) => void submit(e)}
        className="grid grid-cols-1 items-start gap-3 sm:grid-cols-[minmax(0,1fr)_200px_auto]"
      >
        <Field
          label={t("reference")}
          required
          error={problem === "reference" ? t("referenceMissing") : undefined}
        >
          <Input
            dir="ltr"
            autoComplete="off"
            maxLength={64}
            value={reference}
            onChange={(e) => setReference(e.target.value)}
          />
        </Field>
        <Field label={t("date")} required error={problem === "date" ? t("dateInvalid") : undefined}>
          <Input
            type="date"
            dir="ltr"
            min={payout.payout_on}
            max={today}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </Field>
        <Button type="submit" className="sm:mt-6" disabled={busy} aria-busy={busy}>
          {busy ? t("sending") : t("submit")}
        </Button>
      </form>
      {error ? <Alert tone="error">{error}</Alert> : null}
    </Card>
  );
}
