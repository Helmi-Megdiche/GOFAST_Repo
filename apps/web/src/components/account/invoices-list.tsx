"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import {
  Alert,
  Badge,
  Button,
  Card,
  cn,
  KpiTile,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { DateTime, Money } from "@/components/money";
import { Day } from "@/components/pro/parts";
import { Link } from "@/i18n/navigation";
import { invoicesPort } from "@/lib/data";
import type { InvoiceRow } from "@/lib/data/invoices";
import type { InvoiceStatus } from "@/lib/data/invoice-model";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { monthLabel } from "./orders-list";
import { useLoader } from "./use-loader";

const STATUS_LOOK: Record<InvoiceStatus, { tone: "success" | "warning"; icon: "check" | "clock" }> =
  {
    paid: { tone: "success", icon: "check" },
    partial: { tone: "warning", icon: "clock" },
    unpaid: { tone: "warning", icon: "clock" },
  };

/** The settlement status of an invoice as a badge (`invoices.status.*`). */
export function InvoiceStatusBadge({ status }: { status: InvoiceStatus }) {
  const t = useTranslations("invoices.status");
  return (
    <Badge tone={STATUS_LOOK[status].tone} icon={STATUS_LOOK[status].icon}>
      {t(status)}
    </Badge>
  );
}

/**
 * The company's table has one more column (due date) beside the space nav. As on the merchant's
 * orders: tighter cells, and the issue date goes under the number until there is room (860 px of
 * table width). Written out in full for Tailwind.
 */
const TIGHT = "@[600px]:px-2 @[860px]:px-3";
const DATE_FOLDED = "@[600px]:@max-[860px]:hidden";
const DATE_UNDER = "hidden text-xs whitespace-nowrap text-muted @[600px]:@max-[860px]:block";

/** C04 (ESP-05): the account's invoices and issued credit notes. */
export function InvoicesList() {
  const t = useTranslations("invoices.list");
  const locale = useLocale();
  const port = invoicesPort(undefined, locale);
  const { state, reload } = useLoader((session) => port.list(session), `invoices|${locale}`);

  if (state.status === "loading") {
    return (
      <p aria-busy="true" className="text-muted">
        {t("loading")}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <Alert tone="error">
        <span className="flex flex-col items-start gap-2">
          {t("error.title")}
          <Button size="sm" variant="secondary" onClick={reload}>
            {t("error.retry")}
          </Button>
        </span>
      </Alert>
    );
  }
  const { rows, dueMillimes } = state.data;
  if (rows.length === 0) {
    return (
      <Card className="flex flex-col items-start gap-2">
        <h2 className="text-h4">{t("emptyTitle")}</h2>
        <p className="text-muted">{t("emptyText")}</p>
      </Card>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      <KpiTile
        className="max-w-sm"
        label={t("dueLabel")}
        value={<Money millimes={dueMillimes} />}
        detail={dueMillimes > 0 ? t("dueSome") : t("dueNone")}
      />
      <InvoicesTable rows={rows} example={port.kind === "mock"} />
    </div>
  );
}

/** The rows of C04 and of /pro/factures (`space="merchant"`: due date, monthly invoices). */
export function InvoicesTable({
  rows,
  example,
  space = "customer",
}: {
  rows: InvoiceRow[];
  example: boolean;
  space?: OrderSpace;
}) {
  const t = useTranslations("invoices.list");
  const e = useTranslations("invoices");
  const locale = useLocale() as Locale;
  const { invoices, merchant } = ORDER_SPACES[space];
  // The API's list row names no order.
  const withOrders = !merchant && rows.some((row) => row.orderCodes.length > 0);
  const tight = merchant ? TIGHT : undefined;
  const dateFolded = cn(tight, merchant && `whitespace-nowrap ${DATE_FOLDED}`);
  return (
    <>
      <Table label={t("title")} caption={t(merchant ? "captionCompany" : "caption")} stacked>
        <THead>
          <Tr>
            <Th className={tight}>{t("columns.number")}</Th>
            <Th className={dateFolded}>{t("columns.date")}</Th>
            {merchant ? <Th className={tight}>{t("columns.dueOn")}</Th> : null}
            {withOrders ? <Th>{t("columns.orders")}</Th> : null}
            <Th className={tight}>{t("columns.status")}</Th>
            <Th alignEnd className={tight}>
              {t("columns.amount")}
            </Th>
            <Th className={tight}>
              <span className="sr-only">{t("columns.action")}</span>
            </Th>
          </Tr>
        </THead>
        <TBody>
          {rows.map((row) => (
            <Tr key={row.number} className={merchant ? "bg-surface" : undefined}>
              <Td label={t("columns.number")} className={tight}>
                <span>
                  <Ltr mono className={merchant ? "whitespace-nowrap" : undefined}>
                    {row.number}
                  </Ltr>
                  {row.period ? (
                    <span className="block text-xs text-muted">
                      {t("monthly", { month: monthLabel(row.period, locale) })}
                    </span>
                  ) : null}
                  {merchant ? (
                    <span className={DATE_UNDER}>
                      <DateTime value={row.issuedAt} style="date" />
                    </span>
                  ) : null}
                </span>
              </Td>
              <Td label={t("columns.date")} className={dateFolded}>
                <DateTime value={row.issuedAt} style="date" />
              </Td>
              {merchant ? (
                <Td label={t("columns.dueOn")} className={tight}>
                  {row.dueOn ? (
                    <span className="flex flex-col items-start gap-1 @max-[600px]:items-end">
                      <span className="whitespace-nowrap">
                        <Day value={row.dueOn} />
                      </span>
                      {row.overdue ? (
                        <Badge tone="danger" icon="warn">
                          {t("overdue")}
                        </Badge>
                      ) : null}
                    </span>
                  ) : (
                    <span className="text-muted">–</span>
                  )}
                </Td>
              ) : null}
              {withOrders ? (
                <Td label={t("columns.orders")}>
                  <span className="flex flex-col gap-0.5">
                    {row.orderCodes.map((code) => (
                      <Ltr key={code} mono>
                        {code}
                      </Ltr>
                    ))}
                  </span>
                </Td>
              ) : null}
              <Td label={t("columns.status")} className={tight}>
                {row.status ? (
                  <InvoiceStatusBadge status={row.status} />
                ) : (
                  <span className="flex flex-col items-start gap-1 @max-[600px]:items-end">
                    <Badge tone="neutral">{t("creditNote")}</Badge>
                    <span className="text-xs text-muted">
                      {t.rich("creditNoteOf", {
                        num: () => (
                          <Ltr mono className="whitespace-nowrap">
                            {row.invoiceNumber}
                          </Ltr>
                        ),
                      })}
                    </span>
                  </span>
                )}
              </Td>
              <Td alignEnd label={t("columns.amount")} className={tight}>
                <Money
                  millimes={row.kind === "creditNote" ? -row.totalMillimes : row.totalMillimes}
                />
              </Td>
              <Td className={tight}>
                <Button
                  as={Link}
                  href={`${invoices}/${row.number}`}
                  size="sm"
                  variant="secondary"
                  data-view={row.number}
                  aria-label={t("viewOf", { number: row.number })}
                >
                  {t("view")}
                </Button>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
      {example ? <p className="text-sm text-muted">{e("example")}</p> : null}
    </>
  );
}
