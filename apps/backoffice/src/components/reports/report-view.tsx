"use client";

import { useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { rightOf } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Button, Card, KpiTile, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import {
  formatCount,
  reportRows,
  type CustomerRow,
  type OrdersReport,
  type ReportLabels,
  type ReportRow,
} from "@/lib/orders-report";
import { ordersReportCsv, reportFileName, type ReportCsvLabels } from "@/lib/orders-report-csv";
import { DateOnly, DateTime, Name } from "../format";
import { useRole } from "../merchants/shared";
import { saveFile } from "../save-file";

/** Customers shown before "show all". */
const CUSTOMERS_SHOWN = 10;

function useLabels(): { rows: ReportLabels; csv: ReportCsvLabels } {
  const t = useTranslations("backoffice.reports");
  const status = useTranslations("orders.status");
  const offers = useTranslations("offers");
  const account = useTranslations("account");
  return {
    rows: {
      total: t("csv.groups.total"),
      status: (s) => status(s),
      service: (s) => offers(`${s}.name`),
      noZone: t("noZone"),
      closedName: account("closedName"),
      others: (count) => t("others", { count }),
    },
    csv: {
      headers: {
        from: t("csv.headers.from"),
        to: t("csv.headers.to"),
        group: t("csv.headers.group"),
        line: t("csv.headers.line"),
        orders: t("csv.headers.orders"),
        share: t("csv.headers.share"),
      },
      groups: {
        total: t("csv.groups.total"),
        status: t("csv.groups.status"),
        service: t("csv.groups.service"),
        pickup: t("csv.groups.pickup"),
        delivery: t("csv.groups.delivery"),
        customer: t("csv.groups.customer"),
      },
    },
  };
}

/** The figures of one answer. Its heading states the period and the time of that answer, not those of the fields. */
export function ReportView({ report }: { report: OrdersReport }) {
  const t = useTranslations("backoffice.reports");
  const locale = useLocale() as Locale;
  const labels = useLabels();
  const role = useRole();
  const rows = reportRows(report, locale, labels.rows);
  const download = () =>
    saveFile(
      new Blob([ordersReportCsv(report, locale, labels.rows, labels.csv)], {
        type: "text/csv;charset=utf-8",
      }),
      reportFileName(report),
    );
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-h4">
            {t.rich("heading", {
              start: () => <DateOnly value={report.from} />,
              end: () => <DateOnly value={report.to} />,
            })}
          </h3>
          <p className="text-sm text-muted">
            {t.rich("readAt", { time: () => <DateTime value={report.generated_at} /> })}
          </p>
        </div>
        {role && rightOf(role, "DR32") === "G" ? (
          <Button variant="secondary" onClick={download}>
            {t("export")}
          </Button>
        ) : null}
      </div>
      <KpiTile
        label={t("total")}
        value={<Ltr>{formatCount(report.total, locale)}</Ltr>}
        className="sm:w-64"
      />
      {report.total === 0 ? (
        <Card>
          <p className="text-muted">{t("empty")}</p>
        </Card>
      ) : (
        // Two independent columns, so a short card is never stretched to the height of a long one.
        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-4">
            <ListCard id="report-status" kind="status" rows={rows.status} />
            <ListCard id="report-service" kind="service" rows={rows.service} />
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            <ZoneCard pickup={rows.pickup} delivery={rows.delivery} />
            <CustomerCard rows={rows.customer} />
          </div>
        </div>
      )}
    </>
  );
}

function ReportCard({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Card as="section" flush aria-labelledby={id} className="flex min-w-0 flex-col">
      <h4 id={id} className="border-b border-line px-5 py-3.5 text-h4 max-sm:px-3">
        {title}
      </h4>
      {children}
    </Card>
  );
}

// Narrow cells on a phone, so no table scrolls at 360 px.
const CELL = "max-sm:px-2";

/** A thin bar, decoration only: the figures are in the text. It grows from the start side, so it mirrors in Arabic. */
function Bar({ value, max, tone }: { value: number; max: number; tone: "bg-info" | "bg-orange" }) {
  return (
    <span aria-hidden="true" className="mt-1.5 block h-1.5 w-full">
      {value > 0 ? (
        <span
          className={`block h-full min-w-1 rounded-e-full ${tone}`}
          style={{ width: `${(value * 100) / max}%` }}
        />
      ) : null}
    </span>
  );
}

const maxOf = (rows: ReportRow[]) => Math.max(1, ...rows.map((r) => r.orders));

function Figures({ row }: { row: ReportRow }) {
  const locale = useLocale() as Locale;
  return (
    <>
      <Td alignEnd className={`w-px whitespace-nowrap tabular-nums ${CELL}`}>
        <Ltr>{formatCount(row.orders, locale)}</Ltr>
      </Td>
      <Td alignEnd className={`w-px whitespace-nowrap text-muted tabular-nums ${CELL}`}>
        {row.share ? <Ltr>{row.share}</Ltr> : null}
      </Td>
    </>
  );
}

function ListTable<R extends ReportRow>({
  title,
  column,
  rows,
  max,
  detail,
}: {
  title: string;
  column: string;
  rows: R[];
  max: number;
  detail?: (row: R) => ReactNode;
}) {
  const t = useTranslations("backoffice.reports.columns");
  return (
    <Table label={title} caption={title}>
      <THead>
        <Tr>
          <Th className={CELL}>{column}</Th>
          <Th alignEnd className={CELL}>
            {t("orders")}
          </Th>
          <Th alignEnd className={CELL}>
            {t("share")}
          </Th>
        </Tr>
      </THead>
      <TBody>
        {rows.map((r) => (
          <Tr key={r.key}>
            <Td className={`wrap-anywhere ${CELL}`}>
              <span data-line>
                <Name>{r.label}</Name>
              </span>
              {detail?.(r)}
              <Bar value={r.orders} max={max} tone="bg-info" />
            </Td>
            <Figures row={r} />
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

function ListCard({
  id,
  kind,
  rows,
}: {
  id: string;
  kind: "status" | "service";
  rows: ReportRow[];
}) {
  const t = useTranslations("backoffice.reports");
  return (
    <ReportCard id={id} title={t(`cards.${kind}`)}>
      <ListTable
        title={t(`cards.${kind}`)}
        column={t(`columns.${kind}`)}
        rows={rows}
        max={maxOf(rows)}
      />
    </ReportCard>
  );
}

function CustomerCard({ rows }: { rows: CustomerRow[] }) {
  const t = useTranslations("backoffice.reports");
  const [all, setAll] = useState(false);
  return (
    <ReportCard id="report-customer" title={t("cards.customer")}>
      <ListTable
        title={t("cards.customer")}
        column={t("columns.customer")}
        rows={all ? rows : rows.slice(0, CUSTOMERS_SHOWN)}
        // Over all the lines, so showing the rest does not change the bars.
        max={maxOf(rows)}
        detail={(r) =>
          r.kind ? <span className="block text-2xs text-muted">{t(`kinds.${r.kind}`)}</span> : null
        }
      />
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

function ZoneCard({ pickup, delivery }: { pickup: ReportRow[]; delivery: ReportRow[] }) {
  const t = useTranslations("backoffice.reports");
  const locale = useLocale() as Locale;
  const title = t("cards.zone");
  const sides = [
    { key: "pickups", rows: pickup, tone: "bg-info" },
    { key: "deliveries", rows: delivery, tone: "bg-orange" },
  ] as const;
  return (
    <ReportCard id="report-zone" title={title}>
      <ul
        aria-label={t("legend")}
        className="flex flex-wrap gap-4 px-5 py-2.5 text-2xs max-sm:px-3"
      >
        {sides.map((side) => (
          <li key={side.key} className="flex items-center gap-1.5">
            <span aria-hidden="true" className={`size-2.5 rounded-sm ${side.tone}`} />
            {t(`columns.${side.key}`)}
          </li>
        ))}
      </ul>
      <Table label={title} caption={title} className="table-fixed">
        <THead>
          <Tr>
            <Th className={`w-[34%] ${CELL}`}>{t("columns.zone")}</Th>
            {sides.map((side) => (
              <Th key={side.key} className={CELL}>
                {t(`columns.${side.key}`)}
              </Th>
            ))}
          </Tr>
        </THead>
        <TBody>
          {pickup.map((row, index) => (
            <Tr key={row.key}>
              <Td className={`wrap-anywhere ${CELL}`}>
                <span data-line>
                  <Name>{row.label}</Name>
                </span>
              </Td>
              {sides.map((side) => {
                const figure = side.rows[index]!;
                return (
                  <Td key={side.key} className={CELL}>
                    <span className="flex flex-wrap items-baseline justify-between gap-x-2 tabular-nums">
                      <span data-count>
                        <Ltr>{formatCount(figure.orders, locale)}</Ltr>
                      </span>
                      <span data-share className="text-2xs text-muted">
                        {figure.share ? <Ltr>{figure.share}</Ltr> : null}
                      </span>
                    </span>
                    <Bar value={figure.orders} max={maxOf(side.rows)} tone={side.tone} />
                  </Td>
                );
              })}
            </Tr>
          ))}
        </TBody>
      </Table>
    </ReportCard>
  );
}
