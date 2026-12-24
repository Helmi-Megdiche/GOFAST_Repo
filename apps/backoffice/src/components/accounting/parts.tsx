"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Card, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  sourceLabel,
  type AccountingSource,
  type LedgerBalance,
  type LedgerTotals,
} from "@/lib/accounting-books";
import { canSeeInvoices } from "@/lib/invoices";
import { Money } from "../format";
import { useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";

/** What an entry is, in one sentence worked out from the record behind it. */
export function SourceLabel({ source }: { source: AccountingSource }) {
  const t = useTranslations("backoffice.accounting.source");
  const role = useRole();
  const label = sourceLabel(source);
  const links = role !== null && canSeeInvoices(role);
  const number = (part: "reference" | "document") => {
    const shown = <Ltr className="whitespace-nowrap">{label[part]}</Ltr>;
    return links && label.linked === part ? (
      <Link href={`/factures/${label.invoiceId}`} className="text-orange-dark underline">
        {shown}
      </Link>
    ) : (
      shown
    );
  };
  return (
    <span className="break-words">
      {t.rich(label.kind, {
        hasReference: label.reference ? "yes" : "no",
        hasDocument: label.document ? "yes" : "no",
        hasParty: label.party ? "yes" : "no",
        reference: () => number("reference"),
        document: () => number("document"),
        party: () => <bdi dir="auto">{label.party}</bdi>,
      })}
    </span>
  );
}

/** An amount and the side it is on. */
export function Balance({ balance }: { balance: LedgerBalance }) {
  const t = useTranslations("backoffice.accounting.balance");
  const amount = () => (
    <span className="whitespace-nowrap">
      <Money millimes={balance.amount_millimes} />
    </span>
  );
  if (balance.side === null) return amount();
  return (
    <span className="whitespace-nowrap">
      {t.rich(balance.side, {
        amount,
        side: (chunks: ReactNode) => (
          <span className="text-2xs whitespace-nowrap text-muted">{chunks}</span>
        ),
      })}
    </span>
  );
}

/** A labelled figure of the bands under and above the tables. */
export function Figure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-2xs font-semibold text-muted">{label}</dt>
      <dd className="font-semibold">{children}</dd>
    </div>
  );
}

/** Debit and credit of the whole period, not of the rows shown. */
export function TotalFigures({ totals }: { totals: LedgerTotals }) {
  const t = useTranslations("backoffice.accounting.totals");
  return (
    <>
      <Figure label={t("debit")}>
        <Money millimes={totals.debit_millimes} />
      </Figure>
      <Figure label={t("credit")}>
        <Money millimes={totals.credit_millimes} />
      </Figure>
    </>
  );
}

export const BAND = "flex flex-wrap gap-x-10 gap-y-3 bg-fill-subtle px-5 py-3";

/** The loading, refused and failed states of a list, as on the audit screen. */
export function ReadCard<A extends { status: string }>({
  answer,
  reload,
  children,
}: {
  answer: A | null;
  reload: () => void;
  children: (answer: Extract<A, { status: "ok" }>) => ReactNode;
}) {
  const t = useTranslations("backoffice.accounting");
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <Card flush className="flex min-w-0 flex-col">
      {answer === null ? (
        <div className="p-5">
          <Loading>{t("loading")}</Loading>
        </div>
      ) : answer.status === "rejected" ? (
        <div className="p-5">
          <Alert tone="error">{t("rejected")}</Alert>
        </div>
      ) : answer.status !== "ok" ? (
        <div className="p-5">
          <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
        </div>
      ) : (
        children(answer as Extract<A, { status: "ok" }>)
      )}
    </Card>
  );
}
