"use client";

import { useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Button, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canOpen } from "@/lib/nav";
import { formatCount } from "@/lib/orders-report";
import {
  RESULT_REASONS,
  resultsReportCsv,
  resultsReportFileName,
  resultsRows,
  resultsTables,
  type ResultsTableLabels,
  type MissionRow,
  type OrderRow,
  type ReasonRow,
  type ResultsCsvLabels,
  type ResultsLabels,
  type ResultsReport,
} from "@/lib/results-report";
import { Name } from "../format";
import { useRole } from "../merchants/shared";
import { ReportCard, ReportHeader, Tile } from "./shared";

/** Zones or drivers shown before "show all". */
const LINES_SHOWN = 10;

function useLabels(): { rows: ResultsLabels; csv: ResultsCsvLabels; tables: ResultsTableLabels } {
  const t = useTranslations("backoffice.reports");
  return {
    tables: {
      total: t("csv.groups.total"),
      cards: {
        reason: t("results.cards.reason"),
        zone: t("results.cards.zone"),
        driver: t("results.cards.driver"),
        delivery: t("results.cards.delivery"),
      },
      columns: {
        line: t("csv.headers.line"),
        reason: t("results.columns.reason"),
        zone: t("results.columns.zone"),
        driver: t("results.columns.driver"),
        missions: t("results.columns.missions"),
        succeeded: t("results.columns.succeeded"),
        successRate: t("results.csv.successRate"),
        failed: t("results.columns.failed"),
        failedMissions: t("results.columns.failedMissions"),
        share: t("results.columns.share"),
        orders: t("results.columns.orders"),
        delivered: t("results.columns.delivered"),
        deliveredRate: t("results.csv.deliveredRate"),
        orderFailed: t("results.columns.orderFailed"),
        awaited: t("results.columns.awaited"),
      },
    },
    rows: {
      total: t("csv.groups.total"),
      noZone: t("noZone"),
      noName: t("noName"),
      reason: (key) => t(`results.reasons.${key}`),
    },
    csv: {
      headers: {
        from: t("csv.headers.from"),
        to: t("csv.headers.to"),
        group: t("csv.headers.group"),
        line: t("csv.headers.line"),
        missions: t("results.columns.missions"),
        succeeded: t("results.columns.succeeded"),
        successRate: t("results.csv.successRate"),
        failed: t("results.columns.failed"),
        share: t("results.csv.share"),
        orders: t("results.columns.orders"),
        delivered: t("results.columns.delivered"),
        deliveredRate: t("results.csv.deliveredRate"),
        orderFailed: t("results.columns.orderFailed"),
        awaited: t("results.columns.awaited"),
      },
      groups: {
        total: t("csv.groups.total"),
        reason: t("results.csv.reason"),
        zone: t("results.csv.zone"),
        driver: t("drivers.csv.group"),
        delivery: t("csv.groups.delivery"),
      },
    },
  };
}

/** The figures of one answer of the results report. */
export function ResultsView({ report }: { report: ResultsReport }) {
  const t = useTranslations("backoffice.reports.results");
  const locale = useLocale() as Locale;
  const labels = useLabels();
  const rows = resultsRows(report, locale, labels.rows);
  const { missions, orders } = rows.total;
  const decided = orders.delivered + orders.failed;
  const count = (value: number) => <Ltr>{formatCount(value, locale)}</Ltr>;
  const rate = (value: string | null) => (value === null ? "–" : <Ltr>{value}</Ltr>);
  return (
    <>
      <ReportHeader
        report={report}
        name="results"
        tables={() => resultsTables(report, locale, labels.rows, labels.tables)}
        note={t("note")}
        csv={() => resultsReportCsv(report, locale, labels.rows, labels.csv)}
        fileName={resultsReportFileName(report)}
      />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Tile id="missions" label={t("tiles.missions")} value={count(missions.missions)} />
        <Tile
          id="success"
          label={t("tiles.success")}
          value={rate(missions.successRate)}
          detail={
            missions.missions > 0
              ? t.rich("tiles.successDetail", {
                  succeeded: () => count(missions.succeeded),
                  total: () => count(missions.missions),
                })
              : null
          }
        />
        <Tile id="failed" label={t("tiles.failed")} value={count(missions.failed)} />
        <Tile
          id="orders"
          label={t("tiles.orders")}
          value={count(orders.orders)}
          detail={
            orders.orders > 0
              ? t.rich("tiles.ordersDetail", {
                  failed: () => count(orders.failed),
                  awaited: () => count(orders.awaited),
                })
              : null
          }
        />
        <Tile
          id="delivered"
          label={t("tiles.delivered")}
          value={rate(orders.deliveredRate)}
          detail={
            decided > 0
              ? t.rich("tiles.deliveredDetail", {
                  delivered: () => count(orders.delivered),
                  total: () => count(decided),
                })
              : null
          }
        />
      </div>
      <p className="text-sm text-muted">{t("note")}</p>
      {missions.missions === 0 && orders.orders === 0 ? (
        <Card>
          <p className="text-muted">{t("empty")}</p>
        </Card>
      ) : null}
      {rows.reasons.length > 0 ? <ReasonsCard rows={rows.reasons} /> : null}
      {rows.zone.length > 0 ? <MissionsCard kind="zone" rows={rows.zone} /> : null}
      {rows.driver.length > 0 ? <MissionsCard kind="driver" rows={rows.driver} /> : null}
      {rows.delivery.length > 0 ? <OrdersCard rows={rows.delivery} /> : null}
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

/** A count with its rate beside it. */
function Rated({ count, rate }: { count: ReactNode; rate: string | null }) {
  return (
    <span className="whitespace-nowrap">
      {count}
      <span data-rate className="ms-2 text-2xs text-muted">
        {rate === null ? "–" : <Ltr>{rate}</Ltr>}
      </span>
    </span>
  );
}

// The first cell of a line: the heading of its block once the rows stack.
const LINE_CELL =
  "font-semibold wrap-anywhere group-data-stacked/table:@max-[600px]:justify-start group-data-stacked/table:@max-[600px]:bg-fill-subtle group-data-stacked/table:@max-[600px]:text-start";

function ReasonsCard({ rows }: { rows: ReasonRow[] }) {
  const t = useTranslations("backoffice.reports.results");
  const count = useCount();
  const title = t("cards.reason");
  return (
    <ReportCard id="report-results-reason" title={title}>
      <Table label={title} caption={title}>
        <THead>
          <Tr>
            <Th className="w-1/2">{t("columns.reason")}</Th>
            <Th alignEnd>{t("columns.failedMissions")}</Th>
            <Th alignEnd>{t("columns.share")}</Th>
          </Tr>
        </THead>
        <TBody>
          {rows.map((r) => (
            <Tr key={r.key}>
              <Td className="font-semibold wrap-anywhere">
                <span data-line>{r.label}</span>
              </Td>
              <Td alignEnd className="tabular-nums">
                {count(r.failed)}
              </Td>
              <Td alignEnd className="tabular-nums">
                <span data-rate>{r.share === null ? "–" : <Ltr>{r.share}</Ltr>}</span>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </ReportCard>
  );
}

function ShowAll({ onClick }: { onClick: () => void }) {
  const t = useTranslations("backoffice.reports");
  return (
    <div className="border-t border-line p-3">
      <Button size="sm" variant="secondary" onClick={onClick}>
        {t("showAll")}
      </Button>
    </div>
  );
}

// Ten columns: tighter cells, and headers that wrap, so the table never scrolls inside its card.
const HEAD = "px-2! align-bottom whitespace-normal!";
const CELL = "px-2! tabular-nums";

function MissionsCard({ kind, rows }: { kind: "zone" | "driver"; rows: MissionRow[] }) {
  const t = useTranslations("backoffice.reports.results");
  const count = useCount();
  const role = useRole();
  const [all, setAll] = useState(false);
  // DR19: only the roles that can open a driver's page get the link.
  const linked = kind === "driver" && role !== null && canOpen(role, "livreurs");
  const title = t(`cards.${kind}`);
  const column = {
    missions: t("columns.missions"),
    succeeded: t("columns.succeeded"),
    failed: t("columns.failed"),
  };
  const reasons = RESULT_REASONS.map((r) => ({ key: r.key, label: t(`reasons.${r.key}`) }));
  return (
    <ReportCard id={`report-results-${kind}`} title={title}>
      <Table label={title} caption={title} stacked>
        <THead>
          <Tr>
            <Th className={HEAD}>{t(`columns.${kind}`)}</Th>
            {[...Object.values(column), ...reasons.map((r) => r.label)].map((label) => (
              <Th key={label} alignEnd className={HEAD}>
                {label}
              </Th>
            ))}
          </Tr>
        </THead>
        <TBody>
          {(all ? rows : rows.slice(0, LINES_SHOWN)).map((r) => (
            <Tr key={r.key}>
              <Td className={`px-2! ${LINE_CELL}`}>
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
              <Td alignEnd label={column.missions} className={CELL}>
                {count(r.missions)}
              </Td>
              <Td alignEnd label={column.succeeded} className={CELL}>
                <Rated count={count(r.succeeded)} rate={r.successRate} />
              </Td>
              <Td alignEnd label={column.failed} className={CELL}>
                {count(r.failed)}
              </Td>
              {reasons.map((reason, i) => (
                <Td key={reason.key} alignEnd label={reason.label} className={CELL}>
                  {count(r.reasons[i]!)}
                </Td>
              ))}
            </Tr>
          ))}
        </TBody>
      </Table>
      {!all && rows.length > LINES_SHOWN ? <ShowAll onClick={() => setAll(true)} /> : null}
    </ReportCard>
  );
}

function OrdersCard({ rows }: { rows: OrderRow[] }) {
  const t = useTranslations("backoffice.reports.results");
  const count = useCount();
  const [all, setAll] = useState(false);
  const title = t("cards.delivery");
  const column = {
    orders: t("columns.orders"),
    delivered: t("columns.delivered"),
    failed: t("columns.orderFailed"),
    awaited: t("columns.awaited"),
  };
  return (
    <ReportCard id="report-results-delivery" title={title}>
      <Table label={title} caption={title} stacked>
        <THead>
          <Tr>
            <Th className="w-2/5">{t("columns.zone")}</Th>
            {Object.values(column).map((label) => (
              <Th key={label} alignEnd>
                {label}
              </Th>
            ))}
          </Tr>
        </THead>
        <TBody>
          {(all ? rows : rows.slice(0, LINES_SHOWN)).map((r) => (
            <Tr key={r.key}>
              <Td className={LINE_CELL}>
                <span data-line>
                  <Name>{r.label}</Name>
                </span>
              </Td>
              <Td alignEnd label={column.orders} className="tabular-nums">
                {count(r.orders)}
              </Td>
              <Td alignEnd label={column.delivered} className="tabular-nums">
                <Rated count={count(r.delivered)} rate={r.deliveredRate} />
              </Td>
              <Td alignEnd label={column.failed} className="tabular-nums">
                {count(r.failed)}
              </Td>
              <Td alignEnd label={column.awaited} className="tabular-nums">
                {count(r.awaited)}
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
      {!all && rows.length > LINES_SHOWN ? <ShowAll onClick={() => setAll(true)} /> : null}
    </ReportCard>
  );
}
