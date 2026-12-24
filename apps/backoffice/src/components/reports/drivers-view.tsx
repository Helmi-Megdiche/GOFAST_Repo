"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Button, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  driversReportCsv,
  driversReportFileName,
  driversRows,
  driversTables,
  type DriversTableLabels,
  type DriversCsvLabels,
  type DriversLabels,
  type DriversReport,
  type DriversRow,
} from "@/lib/drivers-report";
import { canOpen } from "@/lib/nav";
import { formatCount } from "@/lib/orders-report";
import { Name } from "../format";
import { useRole } from "../merchants/shared";
import { ReportCard, ReportHeader, Tile } from "./shared";

/** Drivers shown before "show all". */
const DRIVERS_SHOWN = 10;

function useLabels(): { rows: DriversLabels; csv: DriversCsvLabels; tables: DriversTableLabels } {
  const t = useTranslations("backoffice.reports");
  const headers: DriversCsvLabels["headers"] = {
    from: t("csv.headers.from"),
    to: t("csv.headers.to"),
    group: t("csv.headers.group"),
    line: t("csv.headers.line"),
    missions: t("drivers.columns.missions"),
    succeeded: t("drivers.columns.succeeded"),
    successRate: t("drivers.csv.successRate"),
    timed: t("drivers.csv.timed"),
    onTime: t("drivers.columns.onTime"),
    onTimeRate: t("drivers.csv.onTimeRate"),
    late: t("drivers.columns.late"),
    deliveries: t("drivers.csv.deliveries"),
    claimed: t("drivers.columns.claimed"),
    ratings: t("drivers.columns.ratings"),
    average: t("drivers.csv.average"),
  };
  return {
    rows: { total: t("csv.groups.total"), noName: t("noName") },
    csv: { headers, groups: { total: t("csv.groups.total"), driver: t("drivers.csv.group") } },
    tables: {
      title: t("drivers.cards.driver"),
      headers: { ...headers, driver: t("drivers.columns.driver") },
    },
  };
}

/** The figures of one answer of the drivers report. */
export function DriversView({ report }: { report: DriversReport }) {
  const t = useTranslations("backoffice.reports.drivers");
  const locale = useLocale() as Locale;
  const labels = useLabels();
  const rows = driversRows(report, locale, labels.rows);
  const total = rows.total;
  const count = (value: number) => <Ltr>{formatCount(value, locale)}</Ltr>;
  const rate = (value: string | null) => (value === null ? "–" : <Ltr>{value}</Ltr>);
  return (
    <>
      <ReportHeader
        report={report}
        name="drivers"
        tables={() => driversTables(report, locale, labels.rows, labels.tables)}
        note={t("note")}
        csv={() => driversReportCsv(report, locale, labels.rows, labels.csv)}
        fileName={driversReportFileName(report)}
      />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Tile id="missions" label={t("tiles.missions")} value={count(total.missions)} />
        <Tile
          id="success"
          label={t("tiles.success")}
          value={rate(total.successRate)}
          detail={
            total.missions > 0
              ? t.rich("tiles.successDetail", {
                  succeeded: () => count(total.succeeded),
                  total: () => count(total.missions),
                })
              : null
          }
        />
        <Tile
          id="onTime"
          label={t("tiles.onTime")}
          value={rate(total.onTimeRate)}
          detail={
            total.timed > 0
              ? t.rich("tiles.onTimeDetail", {
                  onTime: () => count(total.onTime),
                  total: () => count(total.timed),
                })
              : null
          }
        />
        <Tile id="late" label={t("tiles.late")} value={count(total.late)} />
        <Tile
          id="claimed"
          label={t("tiles.claimed")}
          value={count(total.claimed)}
          detail={
            total.deliveries > 0
              ? t.rich("tiles.claimedDetail", {
                  count: total.deliveries,
                  total: () => count(total.deliveries),
                })
              : null
          }
        />
        <Tile
          id="rating"
          label={t("tiles.rating")}
          value={total.average === null ? "–" : <Ltr>{total.average} / 5</Ltr>}
          detail={
            total.ratings > 0
              ? t.rich("tiles.ratingDetail", {
                  count: total.ratings,
                  n: () => count(total.ratings),
                })
              : null
          }
        />
      </div>
      <p className="text-sm text-muted">{t("note")}</p>
      {rows.drivers.length === 0 ? (
        <Card>
          <p className="text-muted">{t("empty")}</p>
        </Card>
      ) : (
        <DriversCard rows={rows.drivers} />
      )}
    </>
  );
}

function DriversCard({ rows }: { rows: DriversRow[] }) {
  const t = useTranslations("backoffice.reports");
  const locale = useLocale() as Locale;
  const role = useRole();
  const [all, setAll] = useState(false);
  // DR19: only the roles that can open a driver's page get the link.
  const linked = role !== null && canOpen(role, "livreurs");
  const title = t("drivers.cards.driver");
  const column = {
    missions: t("drivers.columns.missions"),
    succeeded: t("drivers.columns.succeeded"),
    onTime: t("drivers.columns.onTime"),
    late: t("drivers.columns.late"),
    claimed: t("drivers.columns.claimed"),
    ratings: t("drivers.columns.ratings"),
  };
  const count = (value: number) => (
    <span data-count>
      <Ltr>{formatCount(value, locale)}</Ltr>
    </span>
  );
  const rated = (value: number, rate: string | null) => (
    <span className="whitespace-nowrap">
      {count(value)}
      <span data-rate className="ms-2 text-2xs text-muted">
        {rate === null ? "–" : <Ltr>{rate}</Ltr>}
      </span>
    </span>
  );
  return (
    <ReportCard id="report-driver" title={title}>
      <Table label={title} caption={title} stacked>
        <THead>
          <Tr>
            <Th>{t("drivers.columns.driver")}</Th>
            {Object.values(column).map((label) => (
              <Th key={label} alignEnd>
                {label}
              </Th>
            ))}
          </Tr>
        </THead>
        <TBody>
          {(all ? rows : rows.slice(0, DRIVERS_SHOWN)).map((r) => (
            <Tr key={r.key}>
              <Td className="font-semibold wrap-anywhere group-data-stacked/table:@max-[600px]:justify-start group-data-stacked/table:@max-[600px]:bg-fill-subtle group-data-stacked/table:@max-[600px]:text-start">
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
              <Td alignEnd label={column.missions} className="tabular-nums">
                {count(r.missions)}
              </Td>
              <Td alignEnd label={column.succeeded} className="tabular-nums">
                {rated(r.succeeded, r.successRate)}
              </Td>
              <Td alignEnd label={column.onTime} className="tabular-nums">
                {rated(r.onTime, r.onTimeRate)}
              </Td>
              <Td alignEnd label={column.late} className="tabular-nums">
                {count(r.late)}
              </Td>
              <Td alignEnd label={column.claimed} className="tabular-nums">
                {count(r.claimed)}
              </Td>
              <Td alignEnd label={column.ratings} className="tabular-nums">
                {rated(r.ratings, r.average)}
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
