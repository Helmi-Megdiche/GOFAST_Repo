import type { components } from "@fastgo/contract";
import { formatDate, type Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import { dateOnlyToInstant } from "./dates";
import { floorPercent, formatPercent, formatStarsAverage } from "./drivers";
import { readReport } from "./report";
import { csvFileName, plainRate, tidyCsv } from "./report-csv";
import {
  averageCell,
  countCell,
  dateCell,
  rateCell,
  textCell,
  type ColumnKind,
  type ReportTables,
} from "./report-tables";

// BO-17 (A29, T31): the satisfaction report. The API sends counts and sums of stars; the lines, their averages and shares are worked out
// here, once, for the screen and the files.

export type SatisfactionReport = components["schemas"]["SatisfactionReport"];
export type RatingTag = SatisfactionReport["by_tag"][number]["tag"];
export type ClaimSubject = SatisfactionReport["by_category"][number]["category"];

/** GET /v1/reports/satisfaction. */
export const fetchSatisfactionReport = (client: ApiClient, from: string, to: string) =>
  readReport<SatisfactionReport>(() =>
    client.GET("/v1/reports/satisfaction", { params: { query: { from, to } } }),
  );

export type SatisfactionLabels = {
  total: string;
  noName: string;
  stars: (stars: number) => string;
  tag: (tag: RatingTag) => string;
  category: (category: ClaimSubject) => string;
};

export type PeriodRow = {
  key: string;
  label: string;
  from: string;
  to: string;
  ratings: number;
  average: string | null;
  claims: number;
};
export type CountRow = { key: string; label: string; count: number; share: string | null };
export type RatedRow = {
  key: string;
  label: string;
  hasPage: boolean;
  ratings: number;
  average: string | null;
};

export function satisfactionRows(
  report: SatisfactionReport,
  locale: Locale,
  labels: SatisfactionLabels,
) {
  const { total } = report;
  const share = (part: number, whole: number) => {
    const percent = floorPercent(part, whole);
    return percent === null ? null : formatPercent(percent, locale);
  };
  const day = (date: string) => formatDate(dateOnlyToInstant(date), locale);
  const periodLabel = (from: string, to: string) =>
    report.period_unit === "month"
      ? formatDate(dateOnlyToInstant(from), locale, "month")
      : `${day(from)} – ${day(to)}`;
  // A period with nothing has no table, on screen or in the files.
  const nothing = total.ratings === 0 && total.claims === 0;
  const period: PeriodRow[] = nothing
    ? []
    : report.by_period.map((p) => ({
        key: p.from,
        label: periodLabel(p.from, p.to),
        from: p.from,
        to: p.to,
        ratings: p.ratings,
        average: formatStarsAverage(p.stars_total, p.ratings, locale),
        claims: p.claims,
      }));
  const stars: CountRow[] =
    total.ratings === 0
      ? []
      : report.by_stars.map((s) => ({
          key: String(s.stars),
          label: labels.stars(s.stars),
          count: s.ratings,
          share: share(s.ratings, total.ratings),
        }));
  // A rating has none, one or several words: a share of them would not add up.
  const tag: CountRow[] =
    total.ratings === 0
      ? []
      : report.by_tag.map((t) => ({
          key: t.tag,
          label: labels.tag(t.tag),
          count: t.ratings,
          share: null,
        }));
  const category: CountRow[] =
    total.claims === 0
      ? []
      : report.by_category.map((c) => ({
          key: c.category,
          label: labels.category(c.category),
          count: c.claims,
          share: share(c.claims, total.claims),
        }));
  return {
    total: {
      label: labels.total,
      ratings: total.ratings,
      byCustomers: total.by_customers,
      byRecipients: total.by_recipients,
      average: formatStarsAverage(total.stars_total, total.ratings, locale),
      claims: total.claims,
    },
    period,
    stars,
    tag,
    category,
    driver: report.by_driver.map((d): RatedRow => ({
      key: d.driver_id,
      label: d.name ?? labels.noName,
      hasPage: d.has_page,
      ratings: d.ratings,
      average: formatStarsAverage(d.stars_total, d.ratings, locale),
    })),
  };
}

export type SatisfactionCsvLabels = {
  headers: Record<
    | "from"
    | "to"
    | "group"
    | "line"
    | "ratings"
    | "byCustomers"
    | "byRecipients"
    | "average"
    | "claims"
    | "share",
    string
  >;
  groups: Record<"total" | "week" | "month" | "stars" | "tag" | "category" | "driver", string>;
};

export function satisfactionReportCsv(
  report: SatisfactionReport,
  locale: Locale,
  rowLabels: SatisfactionLabels,
  { headers: h, groups }: SatisfactionCsvLabels,
): string {
  const rows = satisfactionRows(report, locale, rowLabels);
  // ratings, by customers, by recipients, average, claims, share
  const line = (group: string, label: string, ...cells: (string | number | null)[]) => [
    group,
    label,
    ...Array.from({ length: 6 }, (_, i) => String(cells[i] ?? "")),
  ];
  const { total } = rows;
  return tidyCsv(
    report,
    [
      h.from,
      h.to,
      h.group,
      h.line,
      h.ratings,
      h.byCustomers,
      h.byRecipients,
      h.average,
      h.claims,
      h.share,
    ],
    [
      line(
        groups.total,
        total.label,
        total.ratings,
        total.byCustomers,
        total.byRecipients,
        total.average,
        total.claims,
      ),
      ...rows.period.map((r) =>
        line(groups[report.period_unit], r.label, r.ratings, "", "", r.average, r.claims),
      ),
      ...rows.stars.map((r) =>
        line(groups.stars, r.label, r.count, "", "", "", "", plainRate(r.share)),
      ),
      ...rows.tag.map((r) => line(groups.tag, r.label, r.count)),
      ...rows.category.map((r) =>
        line(groups.category, r.label, "", "", "", "", r.count, plainRate(r.share)),
      ),
      ...rows.driver.map((r) => line(groups.driver, r.label, r.ratings, "", "", r.average)),
    ],
  );
}

export type SatisfactionTableLabels = {
  total: string;
  cards: Record<"period" | "stars" | "tag" | "category" | "driver", string>;
  columns: Record<
    | "line"
    | "from"
    | "to"
    | "stars"
    | "tag"
    | "category"
    | "driver"
    | "ratings"
    | "byCustomers"
    | "byRecipients"
    | "average"
    | "claims"
    | "share",
    string
  >;
};

export function satisfactionTables(
  report: SatisfactionReport,
  locale: Locale,
  rowLabels: SatisfactionLabels,
  { total: totalTitle, cards, columns: c }: SatisfactionTableLabels,
): ReportTables {
  const rows = satisfactionRows(report, locale, rowLabels);
  const column = (label: string, kind: ColumnKind) => ({ label, kind });
  const count = (value: number) => countCell(value, locale);
  const { total } = rows;
  const tables: ReportTables = [
    {
      title: totalTitle,
      columns: [
        column(c.line, "text"),
        column(c.ratings, "count"),
        column(c.byCustomers, "count"),
        column(c.byRecipients, "count"),
        column(c.average, "average"),
        column(c.claims, "count"),
      ],
      rows: [
        [
          textCell(total.label),
          count(total.ratings),
          count(total.byCustomers),
          count(total.byRecipients),
          averageCell(total.average),
          count(total.claims),
        ],
      ],
    },
    {
      title: cards.period,
      columns: [
        column(c.from, "date"),
        column(c.to, "date"),
        column(c.ratings, "count"),
        column(c.average, "average"),
        column(c.claims, "count"),
      ],
      rows: rows.period.map((r) => [
        dateCell(r.from, locale),
        dateCell(r.to, locale),
        count(r.ratings),
        averageCell(r.average),
        count(r.claims),
      ]),
    },
    {
      title: cards.stars,
      columns: [column(c.stars, "text"), column(c.ratings, "count"), column(c.share, "rate")],
      rows: rows.stars.map((r) => [textCell(r.label), count(r.count), rateCell(r.share)]),
    },
    {
      title: cards.tag,
      columns: [column(c.tag, "text"), column(c.ratings, "count")],
      rows: rows.tag.map((r) => [textCell(r.label), count(r.count)]),
    },
    {
      title: cards.category,
      columns: [column(c.category, "text"), column(c.claims, "count"), column(c.share, "rate")],
      rows: rows.category.map((r) => [textCell(r.label), count(r.count), rateCell(r.share)]),
    },
    {
      title: cards.driver,
      columns: [column(c.driver, "text"), column(c.ratings, "count"), column(c.average, "average")],
      rows: rows.driver.map((r) => [textCell(r.label), count(r.ratings), averageCell(r.average)]),
    },
  ];
  return tables.filter((t) => t.rows.length > 0);
}

export const satisfactionReportFileName = (
  report: Pick<SatisfactionReport, "from" | "to">,
): string => csvFileName("satisfaction", report);
