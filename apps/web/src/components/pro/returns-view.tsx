"use client";

import type { ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { Card, KpiTile, Ltr, TBody, THead, Table, Td, Th, Tr } from "@fastgo/ui";
import { MonthSelect } from "@/components/account/orders-list";
import { useLoader } from "@/components/account/use-loader";
import { useRouter } from "@/i18n/navigation";
import { merchantMoneyPort } from "@/lib/data";
import { returnRate, returnShares } from "@/lib/data/merchant-math";
import type { ReturnsAnalysis } from "@/lib/data/merchant-money";
import { recentMonths } from "@/lib/data/orders-page";
import { readReturnsMonth, returnsPeriod } from "@/lib/data/returns-period";
import { LoadError, Loading } from "./load-state";
import { ShareBar } from "./parts";

/**
 * PRO-09: the parcels sent back in a period, by reason, city and product. The URL (`?mois=`) is the
 * source of truth of the period; the loader's key holds its days, so the figures of one period are
 * never shown under another. No amount in it: every member of the team sees it (H5).
 */
export function ReturnsView() {
  const t = useTranslations("merchantReturns");
  const router = useRouter();
  const raw = useSearchParams().get("mois");
  const now = new Date();
  const month = readReturnsMonth(raw, now);
  const period = returnsPeriod(month, now);
  const { state, reload } = useLoader(
    (session) => merchantMoneyPort().returnsAnalysis(session, period),
    `returns|${period.from}|${period.to}`,
  );

  return (
    <div className="flex flex-col gap-4">
      <MonthSelect
        months={recentMonths(now)}
        label={t("period")}
        anyLabel={t("lastDays")}
        value={month}
        onChange={(next) =>
          router.replace(next ? `/pro/retours?mois=${next}` : "/pro/retours", { scroll: false })
        }
      />
      {state.status === "loading" ? <Loading>{t("loading")}</Loading> : null}
      {state.status === "error" ? (
        <LoadError title={t("error")} retry={t("retry")} onRetry={reload} />
      ) : null}
      {state.status === "ready" ? <Analysis data={state.data} /> : null}
    </div>
  );
}

function Analysis({ data }: { data: ReturnsAnalysis }) {
  const t = useTranslations("merchantReturns");
  const locale = useLocale();
  const { returned, delivered } = data.total;
  const rate = returnRate(data.total);
  const cityName = (row: ReturnsAnalysis["cities"]["rows"][number]) =>
    (locale === "ar" ? row.name_ar : locale === "en" ? row.name_en : null) ?? row.name;

  return (
    <>
      <div className="grid gap-4 sm:grid-cols-3">
        <KpiTile label={t("sentBack")} value={<Ltr>{returned}</Ltr>} />
        <KpiTile
          label={t("rate")}
          value={
            rate === null ? (
              <span className="text-base">{t("rateNone")}</span>
            ) : (
              <Ltr>{t("percent", { percent: rate })}</Ltr>
            )
          }
          detail={t("rateDetail")}
        />
        <KpiTile label={t("delivered")} value={<Ltr>{delivered}</Ltr>} />
      </div>
      {returned === 0 ? (
        <Card className="flex flex-col gap-2">
          <h2 className="text-h4">{t("emptyTitle")}</h2>
          <p className="text-muted">{t("emptyText")}</p>
        </Card>
      ) : (
        <>
          <Reasons data={data} />
          <Breakdown
            title={t("byCity")}
            caption={t("cityCaption")}
            column={t("city")}
            rows={data.cities.rows.map((row) => ({
              ...row,
              key: row.zone_id ?? "none",
              name: <bdi>{cityName(row) ?? t("noCity")}</bdi>,
            }))}
            others={data.cities.others.count > 0 ? t("otherCities", data.cities.others) : undefined}
          />
          <Breakdown
            title={t("byProduct")}
            caption={t("productCaption")}
            column={t("product")}
            rows={data.products.rows.map((row, index) => ({
              ...row,
              key: String(index),
              // Typed by people: its own direction, and a long word breaks.
              name:
                row.content === null ? (
                  t("noProduct")
                ) : (
                  <span dir="auto" className="[overflow-wrap:anywhere]">
                    {row.content}
                  </span>
                ),
            }))}
            others={
              data.products.others.count > 0 ? t("otherProducts", data.products.others) : undefined
            }
            hint={t("productHint")}
          />
        </>
      )}
    </>
  );
}

function Reasons({ data }: { data: ReturnsAnalysis }) {
  const t = useTranslations("merchantReturns");
  const label = useTranslations("parcels.failure");
  const shares = returnShares(data.reasons, data.without_reason, data.total.returned);
  return (
    <Card className="flex min-w-0 flex-col gap-3" data-returns="reasons">
      <h2 className="text-h4">{t("byReason")}</h2>
      <ul className="grid gap-x-8 gap-y-2.5 md:grid-cols-2">
        {shares.map(({ reason, count, percent }) => (
          <ShareBar
            key={reason?.reason_code ?? "none"}
            label={reason ? label(reason.reason_code) : t("noAttempt")}
            value={
              <>
                <Ltr>{count}</Ltr>
                <span aria-hidden="true" className="text-muted">
                  {" · "}
                </span>
                <span className="sr-only"> </span>
                <Ltr className="text-muted">{t("percent", { percent })}</Ltr>
              </>
            }
            percent={percent}
          />
        ))}
      </ul>
    </Card>
  );
}

type Row = {
  key: string;
  name: ReactNode;
  delivered: number;
  returned: number;
  main_reason: ReturnsAnalysis["cities"]["rows"][number]["main_reason"];
};

function Breakdown({
  title,
  caption,
  column,
  rows,
  others,
  hint,
}: {
  title: string;
  caption: string;
  column: string;
  rows: Row[];
  others?: string;
  hint?: string;
}) {
  const t = useTranslations("merchantReturns");
  const label = useTranslations("parcels.failure");
  const tight = "@[600px]:px-3";
  return (
    <div className="flex min-w-0 flex-col gap-2" data-returns={hint ? "products" : "cities"}>
      {/* No frame where the rows are stacked: each one is a card of its own there. */}
      <Card
        flush
        className="max-[900px]:rounded-none max-[900px]:border-0 max-[900px]:bg-transparent"
      >
        <h2 className="px-4 pt-4 pb-3 text-h4 max-[900px]:px-0 max-[900px]:pt-0">{title}</h2>
        <Table label={title} caption={caption} stacked>
          <THead>
            <Tr>
              <Th className={tight}>{column}</Th>
              <Th alignEnd className={tight}>
                {t("returnsColumn")}
              </Th>
              <Th alignEnd className={tight}>
                {t("deliveredColumn")}
              </Th>
              <Th alignEnd className={tight}>
                {t("rateColumn")}
              </Th>
              <Th className={tight}>{t("reasonColumn")}</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((row) => (
              <Tr key={row.key} className="bg-surface">
                <Td label={column} className={`${tight} font-semibold`}>
                  <span className="min-w-0">{row.name}</span>
                </Td>
                <Td alignEnd label={t("returnsColumn")} className={tight}>
                  <Ltr>{row.returned}</Ltr>
                </Td>
                <Td alignEnd label={t("deliveredColumn")} className={tight}>
                  <Ltr>{row.delivered}</Ltr>
                </Td>
                <Td alignEnd label={t("rateColumn")} className={tight}>
                  <Ltr className="whitespace-nowrap">
                    {t("percent", { percent: returnRate(row) ?? 0 })}
                  </Ltr>
                </Td>
                <Td label={t("reasonColumn")} className={tight}>
                  {row.main_reason ? (
                    <span>{label(row.main_reason)}</span>
                  ) : (
                    <span className="text-muted">{t("noReason")}</span>
                  )}
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
      {others ? <p className="text-sm text-muted">{others}</p> : null}
      {hint ? <p className="text-xs text-muted">{hint}</p> : null}
    </div>
  );
}
