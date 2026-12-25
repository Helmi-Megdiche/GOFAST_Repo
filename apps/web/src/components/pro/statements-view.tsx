"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import {
  Alert,
  Button,
  Card,
  Icon,
  KeyValue,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { InvoiceStatusBadge } from "@/components/account/invoices-list";
import { useLoader } from "@/components/account/use-loader";
import { Money } from "@/components/money";
import { merchantMoneyPort } from "@/lib/data";
import { usedPercent } from "@/lib/data/merchant-math";
import type { CreditBalance, Statement } from "@/lib/data/merchant-money";
import { AdminOnly } from "./admin-only";
import { LoadError, Loading } from "./load-state";
import { Day } from "./parts";

/** PRO-05 (MER7, R211): the outstanding balance and the monthly statements. Two independent reads. */
export function StatementsView() {
  const t = useTranslations("merchantStatements");
  return <AdminOnly message={t("adminOnly")}>{() => <StatementsBody />}</AdminOnly>;
}

function StatementsBody() {
  const t = useTranslations("merchantStatements");
  const balance = useLoader(
    (session) => merchantMoneyPort().creditBalance(session),
    "merchant-statement-balance",
  );
  const list = useLoader(
    (session) => merchantMoneyPort().statements(session),
    "merchant-statements",
  );
  return (
    <div className="flex flex-col gap-4">
      {balance.state.status === "loading" ? <Loading>{t("loading")}</Loading> : null}
      {balance.state.status === "error" ? (
        <LoadError title={t("errorBalance")} retry={t("retry")} onRetry={balance.reload} />
      ) : null}
      {balance.state.status === "ready" ? <Balance balance={balance.state.data} /> : null}
      {list.state.status === "loading" ? <Loading>{t("loading")}</Loading> : null}
      {list.state.status === "error" ? (
        <LoadError title={t("errorList")} retry={t("retry")} onRetry={list.reload} />
      ) : null}
      {list.state.status === "ready" ? <Statements statements={list.state.data} /> : null}
    </div>
  );
}

function Balance({ balance }: { balance: CreditBalance }) {
  const t = useTranslations("merchantStatements");
  const percent = usedPercent(balance.outstanding_millimes, balance.credit_limit_millimes);
  const amount = (millimes: number | null) =>
    millimes === null ? <span>–</span> : <Money millimes={millimes} />;
  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-h4">{t("balanceTitle")}</h2>
      {balance.account_payment !== "allowed" ? (
        <Alert tone="warning">{t(`blocked.${balance.account_payment}`)}</Alert>
      ) : null}
      <dl className="grid gap-4 sm:grid-cols-3">
        {(
          [
            ["used", balance.outstanding_millimes],
            ["limit", balance.credit_limit_millimes],
            ["available", balance.available_millimes],
          ] as const
        ).map(([key, value]) => (
          <div key={key} className="flex min-w-0 flex-col" data-balance={key}>
            <dt className="text-xs text-muted">{t(key)}</dt>
            <dd className="font-display text-xl font-bold">{amount(value)}</dd>
          </div>
        ))}
      </dl>
      {percent !== null ? (
        <div className="flex flex-col gap-1.5">
          <div
            role="progressbar"
            aria-label={t("progress")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="h-2 overflow-hidden rounded-full bg-fill"
          >
            <div
              className={
                balance.account_payment === "allowed" ? "h-full bg-bar" : "h-full bg-danger"
              }
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className="text-xs text-muted">{t("percent", { percent })}</p>
        </div>
      ) : null}
      <KeyValue
        className="max-w-md"
        items={[
          { term: t("openOrders"), value: <Money millimes={balance.open_orders_millimes} /> },
          { term: t("unbilled"), value: <Money millimes={balance.unbilled_millimes} /> },
          { term: t("invoicedDue"), value: <Money millimes={balance.invoiced_due_millimes} /> },
        ]}
      />
    </Card>
  );
}

function Statements({ statements }: { statements: Statement[] }) {
  const t = useTranslations("merchantStatements");
  const locale = useLocale() as Locale;
  // The mock has no file: no empty column or card row for it.
  const hasPdf = merchantMoneyPort().kind === "api";
  return (
    <Card flush>
      <h2 className="px-5 py-3.5 text-h4">{t("listTitle")}</h2>
      {statements.length === 0 ? (
        <p className="px-5 pb-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("listTitle")} caption={t("listTitle")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.month")}</Th>
              <Th>{t("columns.number")}</Th>
              <Th alignEnd>{t("columns.total")}</Th>
              <Th alignEnd>{t("columns.due")}</Th>
              <Th>{t("columns.dueOn")}</Th>
              <Th>{t("columns.status")}</Th>
              {hasPdf ? (
                <Th>
                  <span className="sr-only">{t("columns.pdf")}</span>
                </Th>
              ) : null}
            </Tr>
          </THead>
          <TBody>
            {statements.map((statement) => {
              const pdf = merchantMoneyPort().invoicePdfHref(statement.id, locale);
              return (
                <Tr key={statement.id}>
                  <Td label={t("columns.month")}>
                    <Day value={statement.period} month />
                  </Td>
                  <Td label={t("columns.number")}>
                    <Ltr mono className="whitespace-nowrap">
                      {statement.number}
                    </Ltr>
                  </Td>
                  <Td alignEnd label={t("columns.total")}>
                    <Money millimes={statement.total_millimes} />
                  </Td>
                  <Td alignEnd label={t("columns.due")}>
                    <Money millimes={statement.due_millimes} />
                  </Td>
                  <Td label={t("columns.dueOn")}>
                    {statement.due_on ? <Day value={statement.due_on} /> : <span>–</span>}
                  </Td>
                  <Td label={t("columns.status")}>
                    <InvoiceStatusBadge status={statement.status} />
                  </Td>
                  {pdf ? (
                    <Td>
                      <Button
                        as="a"
                        href={pdf}
                        download
                        size="sm"
                        variant="secondary"
                        aria-label={t("downloadOf", { number: statement.number })}
                      >
                        <Icon name="dl" size="sm" />
                        {t("download")}
                      </Button>
                    </Td>
                  ) : null}
                </Tr>
              );
            })}
          </TBody>
        </Table>
      )}
    </Card>
  );
}
