"use client";

import { useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { formatNumber, reportPeriodOf } from "@/lib/indicators";
import {
  breakdownRows,
  type BreakdownFigures,
  type BreakdownRow,
  type IndicatorsBreakdown,
  type Rate,
} from "@/lib/indicators-breakdown";
import { canOpen } from "@/lib/nav";
import { Money, Name } from "../format";
import { useRole } from "../merchants/shared";
import { LINE_CELL, LINES_SHOWN, ReportCard, ShowAll } from "../reports/shared";

/** The two sections of A30 under the four cards: the month by delivery zone and by offer. */
export function BreakdownView({
  breakdown,
  today,
}: {
  breakdown: IndicatorsBreakdown;
  today: string;
}) {
  const t = useTranslations("backoffice.indicators.breakdown");
  const reports = useTranslations("backoffice.reports");
  const offers = useTranslations("offers");
  const locale = useLocale() as Locale;
  const role = useRole();
  const rows = breakdownRows(breakdown, locale, {
    noZone: reports("noZone"),
    service: (s) => offers(`${s}.name`),
  });
  const query = new URLSearchParams(reportPeriodOf(breakdown.month, today));
  return (
    <>
      <BreakdownCard
        id="breakdown-zone"
        title={t("zoneTitle")}
        column={t("zone")}
        lines={rows.zone}
        total={rows.total}
        unassigned={rows.unassigned}
        notes={
          <>
            <p>{t("revenueNote")}</p>
            <p>{t("ratesNote")}</p>
          </>
        }
      />
      <BreakdownCard
        id="breakdown-offer"
        title={t("offerTitle")}
        column={t("offer")}
        lines={rows.service}
        total={rows.total}
        unassigned={rows.unassigned}
      />
      {role && canOpen(role, "rapports") ? (
        <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm font-medium">
          <Link href={`/rapports/delais?${query}`} className="text-orange-dark underline">
            {t("delaysLink")}
          </Link>
          <Link href={`/rapports/reussite?${query}`} className="text-orange-dark underline">
            {t("resultsLink")}
          </Link>
        </div>
      ) : null}
    </>
  );
}

// Every cell of a line starts on the same baseline: the rates have a second line under them.
// The first and last columns start and end under the title of the card.
const EDGES = "px-3! @min-[600px]:first:ps-5! @min-[600px]:last:pe-5!";
const CELL = `${EDGES} align-baseline! tabular-nums`;
const HEAD = `${EDGES} align-bottom whitespace-normal!`;
// A rule over the total; once the rows stack, around its block instead of between its cells.
const TOTAL =
  "font-bold @min-[600px]:[&>td]:border-t-2 @min-[600px]:[&>td]:border-t-ink group-data-stacked/table:@max-[600px]:border-2 group-data-stacked/table:@max-[600px]:border-ink!";
// The two tables share these widths, so their columns line up with each other.
const WIDTH = "w-[15%]";

function BreakdownCard({
  id,
  title,
  column,
  notes,
  lines,
  total,
  unassigned,
}: {
  id: string;
  title: string;
  /** The header of the first column. */
  column: string;
  notes?: ReactNode;
  lines: BreakdownRow[];
  total: BreakdownFigures;
  unassigned: number | null;
}) {
  const t = useTranslations("backoffice.indicators.breakdown");
  const [all, setAll] = useState(false);
  const label = {
    orders: t("orders"),
    delivered: t("delivered"),
    revenue: t("revenue"),
    delivery: t("deliveryRate"),
    onTime: t("onTime"),
  };
  const figures = (f: BreakdownFigures) => (
    <>
      <Td alignEnd label={label.orders} className={CELL}>
        <Count value={f.ordersCreated} />
      </Td>
      <Td alignEnd label={label.delivered} className={CELL}>
        <Count value={f.ordersDelivered} />
      </Td>
      <Td alignEnd label={label.revenue} className={CELL}>
        <Amount millimes={f.revenue} />
      </Td>
      <Td alignEnd label={label.delivery} className={CELL}>
        <RateValue rate={f.delivery} />
      </Td>
      <Td alignEnd label={label.onTime} className={CELL}>
        <RateValue rate={f.onTime} />
      </Td>
    </>
  );
  return (
    <ReportCard id={id} title={title} level="h2">
      {notes ? (
        <div className="flex flex-col gap-1 border-b border-line px-5 py-2.5 text-2xs text-muted max-sm:px-3">
          {notes}
        </div>
      ) : null}
      {lines.length === 0 && unassigned === null ? (
        <p className="px-5 py-4 text-sm text-muted max-sm:px-3">{t("empty")}</p>
      ) : (
        <Table label={title} caption={title} stacked>
          <THead>
            <Tr>
              <Th className={HEAD}>{column}</Th>
              {Object.values(label).map((name) => (
                <Th key={name} alignEnd className={`${HEAD} ${WIDTH}`}>
                  {name}
                </Th>
              ))}
            </Tr>
          </THead>
          <TBody>
            {(all ? lines : lines.slice(0, LINES_SHOWN)).map((r) => (
              <Tr key={r.key}>
                <Td className={`${CELL} ${LINE_CELL}`}>
                  <span data-line>
                    <Name>{r.label}</Name>
                  </span>
                </Td>
                {figures(r)}
              </Tr>
            ))}
            {unassigned !== null ? (
              <Tr data-unassigned="">
                <Td className={`${CELL} ${LINE_CELL}`}>
                  <span data-line>{t("unassigned")}</span>
                </Td>
                <Td alignEnd label={label.orders} className={CELL}>
                  –
                </Td>
                <Td alignEnd label={label.delivered} className={CELL}>
                  –
                </Td>
                <Td alignEnd label={label.revenue} className={CELL}>
                  <Amount millimes={unassigned} />
                </Td>
                <Td alignEnd label={label.delivery} className={CELL}>
                  –
                </Td>
                <Td alignEnd label={label.onTime} className={CELL}>
                  –
                </Td>
              </Tr>
            ) : null}
            <Tr data-total="" className={TOTAL}>
              <Td className={`${CELL} ${LINE_CELL}`}>
                <span data-line>{t("total")}</span>
              </Td>
              {figures(total)}
            </Tr>
          </TBody>
        </Table>
      )}
      {!all && lines.length > LINES_SHOWN ? <ShowAll onClick={() => setAll(true)} /> : null}
    </ReportCard>
  );
}

function Count({ value }: { value: number }) {
  const locale = useLocale() as Locale;
  return <Ltr>{formatNumber(value, locale)}</Ltr>;
}

function Amount({ millimes }: { millimes: number }) {
  return (
    <span data-amount className={`whitespace-nowrap ${millimes < 0 ? "text-danger" : ""}`}>
      <Money millimes={millimes} />
    </span>
  );
}

function RateValue({ rate }: { rate: Rate | null }) {
  const t = useTranslations("backoffice.indicators.breakdown");
  if (!rate) return <span data-rate>–</span>;
  return (
    <span className="inline-flex flex-col items-end">
      <span data-rate>
        <Ltr>{rate.percent}</Ltr>
      </span>
      <span data-of className="text-2xs font-normal whitespace-nowrap text-muted">
        {t.rich("counts", {
          part: () => <Count value={rate.part} />,
          total: () => <Count value={rate.total} />,
        })}
      </span>
    </span>
  );
}
