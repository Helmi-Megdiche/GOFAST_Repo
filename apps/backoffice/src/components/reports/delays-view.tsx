"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import {
  delaysReportCsv,
  delaysReportFileName,
  delaysRows,
  delaysTables,
  type DelaysTableLabels,
  type DelaysCsvLabels,
  type DelaysLabels,
  type DelaysReport,
  type DelaysRow,
} from "@/lib/delays-report";
import { formatCount } from "@/lib/orders-report";
import { Name } from "../format";
import { ReportCard, ReportHeader, Tile } from "./shared";

function useLabels(): { rows: DelaysLabels; csv: DelaysCsvLabels; tables: DelaysTableLabels } {
  const t = useTranslations("backoffice.reports");
  const offers = useTranslations("offers");
  return {
    tables: {
      cards: { service: t("delays.cards.service"), zone: t("delays.cards.zone") },
      columns: {
        service: t("delays.columns.service"),
        zone: t("delays.columns.zone"),
        orders: t("delays.columns.orders"),
        onTime: t("delays.columns.onTime"),
        onTimeRate: t("delays.csv.onTimeRate"),
        late: t("delays.columns.late"),
        awaited: t("delays.columns.awaited"),
      },
    },
    rows: {
      total: t("csv.groups.total"),
      noZone: t("noZone"),
      service: (s) => offers(`${s}.name`),
    },
    csv: {
      headers: {
        from: t("csv.headers.from"),
        to: t("csv.headers.to"),
        group: t("csv.headers.group"),
        line: t("csv.headers.line"),
        orders: t("delays.columns.orders"),
        onTime: t("delays.columns.onTime"),
        onTimeRate: t("delays.csv.onTimeRate"),
        late: t("delays.columns.late"),
        awaited: t("delays.columns.awaited"),
      },
      groups: {
        total: t("csv.groups.total"),
        service: t("csv.groups.service"),
        delivery: t("csv.groups.delivery"),
      },
    },
  };
}

/** The figures of one answer of the delays report. */
export function DelaysView({ report }: { report: DelaysReport }) {
  const t = useTranslations("backoffice.reports.delays");
  const locale = useLocale() as Locale;
  const labels = useLabels();
  const rows = delaysRows(report, locale, labels.rows);
  const total = rows.total;
  const count = (value: number) => <Ltr>{formatCount(value, locale)}</Ltr>;
  return (
    <>
      <ReportHeader
        report={report}
        name="delays"
        tables={() => delaysTables(report, locale, labels.rows, labels.tables)}
        note={t("note")}
        csv={() => delaysReportCsv(report, locale, labels.rows, labels.csv)}
        fileName={delaysReportFileName(report)}
      />
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Tile id="orders" label={t("tiles.orders")} value={count(total.orders)} />
        <Tile
          id="onTime"
          label={t("tiles.onTime")}
          value={total.onTimeRate === null ? "–" : <Ltr>{total.onTimeRate}</Ltr>}
          detail={
            total.orders > 0
              ? t.rich("tiles.onTimeDetail", {
                  onTime: () => count(total.onTime),
                  total: () => count(total.orders),
                })
              : null
          }
        />
        <Tile id="late" label={t("tiles.late")} value={count(total.late)} />
        <Tile id="awaited" label={t("tiles.awaited")} value={count(total.awaited)} />
      </div>
      <p className="text-sm text-muted">{t("note")}</p>
      {total.orders === 0 ? (
        <Card>
          <p className="text-muted">{t("empty")}</p>
        </Card>
      ) : (
        <>
          <DelaysCard kind="service" rows={rows.service} />
          <DelaysCard kind="zone" rows={rows.zone} />
        </>
      )}
    </>
  );
}

// The parts of a line's split bar, in the order of the columns.
const PARTS = [
  { key: "onTime", tone: "bg-success" },
  { key: "late", tone: "bg-danger" },
  { key: "awaited", tone: "bg-warning" },
] as const;

/** A thin split bar, decoration only: the figures are in the columns. It starts at the start side, so it mirrors in Arabic. */
function SplitBar({ row }: { row: DelaysRow }) {
  return (
    <span
      aria-hidden="true"
      className="mt-1.5 flex h-1.5 w-full gap-px overflow-hidden rounded-full"
    >
      {PARTS.map((part) =>
        row[part.key] > 0 ? (
          <span
            key={part.key}
            className={`block h-full min-w-1 ${part.tone}`}
            style={{ flexGrow: row[part.key], flexBasis: 0 }}
          />
        ) : null,
      )}
    </span>
  );
}

function DelaysCard({ kind, rows }: { kind: "service" | "zone"; rows: DelaysRow[] }) {
  const t = useTranslations("backoffice.reports");
  const locale = useLocale() as Locale;
  const title = t(`delays.cards.${kind}`);
  const column = {
    orders: t("delays.columns.orders"),
    onTime: t("delays.columns.onTime"),
    late: t("delays.columns.late"),
    awaited: t("delays.columns.awaited"),
  };
  const count = (value: number) => (
    <span data-count>
      <Ltr>{formatCount(value, locale)}</Ltr>
    </span>
  );
  return (
    <ReportCard id={`report-delays-${kind}`} title={title}>
      <ul
        aria-label={t("legend")}
        className="flex flex-wrap gap-4 px-5 py-2.5 text-2xs max-sm:px-3"
      >
        {PARTS.map((part) => (
          <li key={part.key} className="flex items-center gap-1.5">
            <span aria-hidden="true" className={`size-2.5 rounded-sm ${part.tone}`} />
            {column[part.key]}
          </li>
        ))}
      </ul>
      <Table label={title} caption={title} stacked>
        <THead>
          <Tr>
            <Th className="w-2/5">{t(`delays.columns.${kind}`)}</Th>
            {Object.values(column).map((label) => (
              <Th key={label} alignEnd>
                {label}
              </Th>
            ))}
          </Tr>
        </THead>
        <TBody>
          {rows.map((r) => (
            <Tr key={r.key}>
              <Td className="wrap-anywhere group-data-stacked/table:@max-[600px]:flex-col group-data-stacked/table:@max-[600px]:items-stretch group-data-stacked/table:@max-[600px]:gap-0 group-data-stacked/table:@max-[600px]:bg-fill-subtle group-data-stacked/table:@max-[600px]:text-start">
                <span data-line className="font-semibold">
                  <Name>{r.label}</Name>
                </span>
                <SplitBar row={r} />
              </Td>
              <Td alignEnd label={column.orders} className="tabular-nums">
                {count(r.orders)}
              </Td>
              <Td alignEnd label={column.onTime} className="tabular-nums">
                <span className="whitespace-nowrap">
                  {count(r.onTime)}
                  <span data-rate className="ms-2 text-2xs text-muted">
                    {r.onTimeRate === null ? "–" : <Ltr>{r.onTimeRate}</Ltr>}
                  </span>
                </span>
              </Td>
              <Td alignEnd label={column.late} className="tabular-nums">
                {count(r.late)}
              </Td>
              <Td alignEnd label={column.awaited} className="tabular-nums">
                {count(r.awaited)}
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </ReportCard>
  );
}
