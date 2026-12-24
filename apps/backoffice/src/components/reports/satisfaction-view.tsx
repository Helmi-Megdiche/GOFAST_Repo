"use client";

import { useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Button, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canOpen } from "@/lib/nav";
import { formatCount } from "@/lib/orders-report";
import {
  satisfactionReportCsv,
  satisfactionReportFileName,
  satisfactionRows,
  satisfactionTables,
  type CountRow,
  type PeriodRow,
  type RatedRow,
  type SatisfactionCsvLabels,
  type SatisfactionLabels,
  type SatisfactionReport,
  type SatisfactionTableLabels,
} from "@/lib/satisfaction-report";
import { useCategoryLabel } from "../claims/shared";
import { Name } from "../format";
import { useRole } from "../merchants/shared";
import { ReportCard, ReportHeader, Tile } from "./shared";

/** Drivers shown before "show all". */
const DRIVERS_SHOWN = 10;

function useLabels(unit: "week" | "month"): {
  rows: SatisfactionLabels;
  csv: SatisfactionCsvLabels;
  tables: SatisfactionTableLabels;
} {
  const t = useTranslations("backoffice.reports");
  // The words of the driver page and the subjects of the claims screens.
  const tag = useTranslations("backoffice.drivers.detail.ratings.tags");
  const category = useCategoryLabel();
  const columns: SatisfactionTableLabels["columns"] = {
    line: t("csv.headers.line"),
    from: t("csv.headers.from"),
    to: t("csv.headers.to"),
    stars: t("satisfaction.columns.stars"),
    tag: t("satisfaction.columns.tag"),
    category: t("satisfaction.columns.category"),
    driver: t("satisfaction.columns.driver"),
    ratings: t("satisfaction.columns.ratings"),
    byCustomers: t("satisfaction.columns.byCustomers"),
    byRecipients: t("satisfaction.columns.byRecipients"),
    average: t("satisfaction.columns.average"),
    claims: t("satisfaction.columns.claims"),
    share: t("satisfaction.columns.share"),
  };
  return {
    rows: {
      total: t("csv.groups.total"),
      noName: t("noName"),
      stars: (count) => t("satisfaction.stars", { count }),
      tag: (key) => tag(key),
      category,
    },
    csv: {
      headers: { ...columns, group: t("csv.headers.group") },
      groups: {
        total: t("csv.groups.total"),
        week: t("satisfaction.csv.week"),
        month: t("satisfaction.csv.month"),
        stars: t("satisfaction.csv.stars"),
        tag: t("satisfaction.csv.tag"),
        category: t("satisfaction.csv.category"),
        driver: t("satisfaction.csv.driver"),
      },
    },
    tables: {
      total: t("csv.groups.total"),
      cards: {
        period: t(`satisfaction.cards.${unit}`),
        stars: t("satisfaction.cards.stars"),
        tag: t("satisfaction.cards.tag"),
        category: t("satisfaction.cards.category"),
        driver: t("satisfaction.cards.driver"),
      },
      columns,
    },
  };
}

/** The figures of one answer of the satisfaction report. */
export function SatisfactionView({ report }: { report: SatisfactionReport }) {
  const t = useTranslations("backoffice.reports.satisfaction");
  const locale = useLocale() as Locale;
  const labels = useLabels(report.period_unit);
  const rows = satisfactionRows(report, locale, labels.rows);
  const total = rows.total;
  const count = (value: number) => <Ltr>{formatCount(value, locale)}</Ltr>;
  return (
    <>
      <ReportHeader
        report={report}
        name="satisfaction"
        csv={() => satisfactionReportCsv(report, locale, labels.rows, labels.csv)}
        fileName={satisfactionReportFileName(report)}
        tables={() => satisfactionTables(report, locale, labels.rows, labels.tables)}
        note={t("note")}
      />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Tile
          id="average"
          label={t("tiles.average")}
          value={total.average === null ? "–" : <Ltr>{total.average} / 5</Ltr>}
        />
        <Tile
          id="ratings"
          label={t("tiles.ratings")}
          value={count(total.ratings)}
          detail={
            total.ratings > 0
              ? t.rich("tiles.ratingsDetail", {
                  customers: () => count(total.byCustomers),
                  recipients: () => count(total.byRecipients),
                })
              : null
          }
        />
        <Tile id="claims" label={t("tiles.claims")} value={count(total.claims)} />
      </div>
      <p className="text-sm text-muted">{t("note")}</p>
      {total.ratings === 0 && total.claims === 0 ? (
        <Card>
          <p className="text-muted">{t("empty")}</p>
        </Card>
      ) : null}
      {rows.period.length > 0 ? <PeriodCard rows={rows.period} unit={report.period_unit} /> : null}
      {total.ratings > 0 || total.claims > 0 ? (
        // Two independent columns, so a short card is never stretched to the height of a long one.
        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-4">
            {rows.stars.length > 0 ? <CountCard kind="stars" rows={rows.stars} /> : null}
            {rows.tag.length > 0 ? <CountCard kind="tag" rows={rows.tag} /> : null}
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            {rows.category.length > 0 ? <CountCard kind="category" rows={rows.category} /> : null}
            {rows.driver.length > 0 ? <DriversCard rows={rows.driver} /> : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

function useCount() {
  const locale = useLocale() as Locale;
  return function Count(value: number) {
    return (
      <span data-count>
        <Ltr>{formatCount(value, locale)}</Ltr>
      </span>
    );
  };
}

const Shown = ({ value }: { value: string | null }): ReactNode => (
  <span data-rate>{value === null ? "–" : <Ltr>{value}</Ltr>}</span>
);

// The first cell of a line: the heading of its block once the rows stack.
const LINE_CELL =
  "font-semibold wrap-anywhere group-data-stacked/table:@max-[600px]:justify-start group-data-stacked/table:@max-[600px]:bg-fill-subtle group-data-stacked/table:@max-[600px]:text-start";

function PeriodCard({ rows, unit }: { rows: PeriodRow[]; unit: "week" | "month" }) {
  const t = useTranslations("backoffice.reports.satisfaction");
  const count = useCount();
  const title = t(`cards.${unit}`);
  const column = {
    ratings: t("columns.ratings"),
    average: t("columns.average"),
    claims: t("columns.claims"),
  };
  return (
    <ReportCard id="report-satisfaction-period" title={title}>
      <Table label={title} caption={title} stacked>
        <THead>
          <Tr>
            <Th className="w-2/5">{t(`columns.${unit}`)}</Th>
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
              <Td className={LINE_CELL}>
                <span data-line>{r.label}</span>
              </Td>
              <Td alignEnd label={column.ratings} className="tabular-nums">
                {count(r.ratings)}
              </Td>
              <Td alignEnd label={column.average} className="tabular-nums">
                <Shown value={r.average} />
              </Td>
              <Td alignEnd label={column.claims} className="tabular-nums">
                {count(r.claims)}
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </ReportCard>
  );
}

function CountCard({ kind, rows }: { kind: "stars" | "tag" | "category"; rows: CountRow[] }) {
  const t = useTranslations("backoffice.reports.satisfaction");
  const count = useCount();
  const title = t(`cards.${kind}`);
  const shared = kind !== "tag";
  return (
    <ReportCard id={`report-satisfaction-${kind}`} title={title}>
      <Table label={title} caption={title}>
        <THead>
          <Tr>
            <Th className="w-1/2">{t(`columns.${kind}`)}</Th>
            <Th alignEnd>{t(kind === "category" ? "columns.claims" : "columns.ratings")}</Th>
            {shared ? <Th alignEnd>{t("columns.share")}</Th> : null}
          </Tr>
        </THead>
        <TBody>
          {rows.map((r) => (
            <Tr key={r.key}>
              <Td className="font-semibold wrap-anywhere">
                <span data-line>{r.label}</span>
              </Td>
              <Td alignEnd className="tabular-nums">
                {count(r.count)}
              </Td>
              {shared ? (
                <Td alignEnd className="tabular-nums">
                  <Shown value={r.share} />
                </Td>
              ) : null}
            </Tr>
          ))}
        </TBody>
      </Table>
    </ReportCard>
  );
}

function DriversCard({ rows }: { rows: RatedRow[] }) {
  const t = useTranslations("backoffice.reports");
  const count = useCount();
  const role = useRole();
  const [all, setAll] = useState(false);
  // DR19: only the roles that can open a driver's page get the link.
  const linked = role !== null && canOpen(role, "livreurs");
  const title = t("satisfaction.cards.driver");
  return (
    <ReportCard id="report-satisfaction-driver" title={title}>
      <Table label={title} caption={title}>
        <THead>
          <Tr>
            <Th className="w-1/2">{t("satisfaction.columns.driver")}</Th>
            <Th alignEnd>{t("satisfaction.columns.ratings")}</Th>
            <Th alignEnd>{t("satisfaction.columns.average")}</Th>
          </Tr>
        </THead>
        <TBody>
          {(all ? rows : rows.slice(0, DRIVERS_SHOWN)).map((r) => (
            <Tr key={r.key}>
              <Td className="font-semibold wrap-anywhere">
                <span data-line>
                  {linked && r.hasPage ? (
                    <Link href={`/livreurs/${r.key}`} className="text-orange-dark underline">
                      <Name>{r.label}</Name>
                    </Link>
                  ) : (
                    <Name>{r.label}</Name>
                  )}
                </span>
              </Td>
              <Td alignEnd className="tabular-nums">
                {count(r.ratings)}
              </Td>
              <Td alignEnd className="tabular-nums">
                <Shown value={r.average} />
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
      {!all && rows.length > DRIVERS_SHOWN ? (
        <div className="border-t border-line p-3">
          <Button size="sm" variant="secondary" onClick={() => setAll(true)}>
            {t("showAll")}
          </Button>
        </div>
      ) : null}
    </ReportCard>
  );
}
