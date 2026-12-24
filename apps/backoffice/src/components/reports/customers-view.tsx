"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Button, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  customersReportCsv,
  customersReportFileName,
  customersRows,
  customersTables,
  type CustomersCsvLabels,
  type CustomersLabels,
  type CustomersReport,
  type CustomersRow,
  type CustomersTableLabels,
} from "@/lib/customers-report";
import { canOpen } from "@/lib/nav";
import { formatCount } from "@/lib/orders-report";
import { Money, Name } from "../format";
import { useRole } from "../merchants/shared";
import { ReportCard, ReportHeader, Tile } from "./shared";

/** Customers shown before "show all". */
const CUSTOMERS_SHOWN = 10;

function useLabels(): {
  rows: CustomersLabels;
  csv: CustomersCsvLabels;
  tables: CustomersTableLabels;
} {
  const t = useTranslations("backoffice.reports");
  const columns: CustomersTableLabels["columns"] = {
    line: t("csv.headers.line"),
    customer: t("customers.columns.customer"),
    kind: t("files.kind"),
    customers: t("customers.columns.customers"),
    orders: t("customers.columns.orders"),
    canceled: t("customers.columns.canceled"),
    returned: t("customers.columns.returned"),
    returnRate: t("customers.columns.returnRate"),
    revenue: t("customers.columns.revenue"),
  };
  return {
    rows: {
      total: t("csv.groups.total"),
      noName: t("noName"),
      others: (count) => t("others", { count }),
      kind: (k) => t(`kinds.${k}`),
    },
    csv: {
      headers: {
        ...columns,
        from: t("csv.headers.from"),
        to: t("csv.headers.to"),
        group: t("csv.headers.group"),
        revenueMillimes: t("customers.csv.revenueMillimes"),
      },
      groups: { total: t("csv.groups.total"), customer: t("customers.csv.group") },
    },
    tables: { total: t("csv.groups.total"), byCustomer: t("customers.cards.customer"), columns },
  };
}

/** The figures of one answer of the customers report. */
export function CustomersView({ report }: { report: CustomersReport }) {
  const t = useTranslations("backoffice.reports.customers");
  const locale = useLocale() as Locale;
  const labels = useLabels();
  const rows = customersRows(report, locale, labels.rows);
  const total = rows.total;
  const count = (value: number) => <Ltr>{formatCount(value, locale)}</Ltr>;
  // Null for the roles that do not read amounts (DR02): no tile, no column, no word about it.
  const money = total.revenue !== null;
  const note = money ? t("note") : t("noteNoRevenue");
  return (
    <>
      <ReportHeader
        report={report}
        name="customers"
        csv={() => customersReportCsv(report, locale, labels.rows, labels.csv)}
        fileName={customersReportFileName(report)}
        tables={() => customersTables(report, locale, labels.rows, labels.tables)}
        note={note}
      />
      {/* A large amount needs the whole width of a phone. */}
      <div
        className={`grid gap-3 ${money ? "grid-cols-1 sm:grid-cols-2 xl:grid-cols-4" : "grid-cols-2 md:grid-cols-3"}`}
      >
        <Tile id="customers" label={t("tiles.customers")} value={count(total.customers ?? 0)} />
        <Tile id="orders" label={t("tiles.orders")} value={count(total.orders)} />
        {total.revenue === null ? null : (
          <Tile
            id="revenue"
            label={t("tiles.revenue")}
            value={<Money millimes={total.revenue} />}
          />
        )}
        <Tile
          id="returned"
          label={t("tiles.returned")}
          value={count(total.returned)}
          detail={
            total.returnRate === null
              ? null
              : t.rich("tiles.returnedDetail", { rate: () => <Ltr>{total.returnRate}</Ltr> })
          }
        />
      </div>
      <p className="text-sm text-muted">{note}</p>
      {rows.customers.length === 0 ? (
        <Card>
          <p className="text-muted">{t("empty")}</p>
        </Card>
      ) : (
        <CustomersCard rows={rows.customers} money={money} />
      )}
    </>
  );
}

function CustomersCard({ rows, money }: { rows: CustomersRow[]; money: boolean }) {
  const t = useTranslations("backoffice.reports");
  const locale = useLocale() as Locale;
  const role = useRole();
  const [all, setAll] = useState(false);
  // Only the roles that can open a customer's page get the link.
  const linked = role !== null && canOpen(role, "clients");
  const title = t("customers.cards.customer");
  const column = {
    orders: t("customers.columns.orders"),
    canceled: t("customers.columns.canceled"),
    returned: t("customers.columns.returned"),
    revenue: t("customers.columns.revenue"),
  };
  const count = (value: number) => (
    <span data-count>
      <Ltr>{formatCount(value, locale)}</Ltr>
    </span>
  );
  return (
    <ReportCard id="report-customers" title={title}>
      <Table label={title} caption={title} stacked>
        <THead>
          <Tr>
            <Th>{t("customers.columns.customer")}</Th>
            <Th alignEnd>{column.orders}</Th>
            <Th alignEnd>{column.canceled}</Th>
            <Th alignEnd>{column.returned}</Th>
            {money ? <Th alignEnd>{column.revenue}</Th> : null}
          </Tr>
        </THead>
        <TBody>
          {(all ? rows : rows.slice(0, CUSTOMERS_SHOWN)).map((r) => (
            <Tr key={r.key}>
              <Td className="font-semibold wrap-anywhere group-data-stacked/table:@max-[600px]:justify-start group-data-stacked/table:@max-[600px]:bg-fill-subtle group-data-stacked/table:@max-[600px]:text-start">
                <span className="flex min-w-0 flex-col">
                  <span data-line>
                    {linked && r.named ? (
                      <Link href={`/clients/${r.key}`} className="text-orange-dark underline">
                        <Name>{r.label}</Name>
                      </Link>
                    ) : (
                      <Name>{r.label}</Name>
                    )}
                  </span>
                  {r.kind ? (
                    <span className="text-2xs font-normal text-muted">{t(`kinds.${r.kind}`)}</span>
                  ) : null}
                </span>
              </Td>
              <Td alignEnd label={column.orders} className="tabular-nums">
                {count(r.orders)}
              </Td>
              <Td alignEnd label={column.canceled} className="tabular-nums">
                {count(r.canceled)}
              </Td>
              <Td alignEnd label={column.returned} className="tabular-nums">
                <span className="whitespace-nowrap">
                  {count(r.returned)}
                  <span data-rate className="ms-2 text-2xs text-muted">
                    {r.returnRate === null ? "–" : <Ltr>{r.returnRate}</Ltr>}
                  </span>
                </span>
              </Td>
              {r.revenue === null ? null : (
                <Td alignEnd label={column.revenue} className="whitespace-nowrap tabular-nums">
                  <span data-money>
                    <Money millimes={r.revenue} />
                  </span>
                </Td>
              )}
            </Tr>
          ))}
        </TBody>
      </Table>
      {!all && rows.length > CUSTOMERS_SHOWN ? (
        <div className="border-t border-line p-3">
          <Button size="sm" variant="secondary" onClick={() => setAll(true)}>
            {t("showAll")}
          </Button>
        </div>
      ) : null}
    </ReportCard>
  );
}
