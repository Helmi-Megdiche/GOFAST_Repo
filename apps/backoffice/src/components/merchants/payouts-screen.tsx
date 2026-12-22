"use client";

import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Card, KpiTile, PageHeader } from "@fastgo/ui";
import { DateOnly, Money } from "@/components/format";
import { usePathname, useRouter } from "@/i18n/navigation";
import {
  PAYOUT_VIEWS,
  canPayOut,
  canReadPayouts,
  fetchCodBalance,
  fetchPayouts,
  latestTuesday,
  nextTuesday,
  parsePayoutFilters,
  payoutFiltersToSearch,
  payoutQuery,
} from "@/lib/cod";
import { todayTunis } from "@/lib/dates";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { PayoutTable } from "./payout-table";
import { PrepareTransfers } from "./prepare-transfers";
import { ViewChips, useRole } from "./shared";

/** A23 (FIN-08, R707, D10, DR30): the weekly COD payouts, on Tuesdays. The status chip is in the address. */
export function PayoutsScreen() {
  const role = useRole();
  return role && canReadPayouts(role) ? <Payouts /> : <ForbiddenPage />;
}

function Payouts() {
  const t = useTranslations("backoffice.payouts");
  const locale = useLocale() as Locale;
  const role = useRole();
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const today = todayTunis();
  const payoutOn = latestTuesday(today);
  const filters = parsePayoutFilters(new URLSearchParams(params.toString()));
  const query = payoutQuery(filters);
  const balance = useRead(
    (client) => fetchCodBalance(client, { payout_on: payoutOn, limit: 1 }),
    `balance ${payoutOn}`,
  );
  const list = useRead(
    (client) => fetchPayouts(client, query),
    `payouts ${payoutFiltersToSearch(filters)}`,
  );
  if (!role) return null;
  if (balance.answer?.status === "forbidden" || list.answer?.status === "forbidden")
    return <ForbiddenPage />;
  const figures = balance.answer?.status === "ok" ? balance.answer.item : null;
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t.rich("next", { date: () => <DateOnly value={nextTuesday(today)} /> })}
        actions={
          canPayOut(role) ? (
            <PrepareTransfers
              payoutOn={payoutOn}
              count={figures ? figures.company_count : null}
              onDone={() => {
                balance.reload();
                list.reload();
              }}
            />
          ) : undefined
        }
      />
      {balance.answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : !figures ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={balance.reload} />
      ) : (
        <section
          aria-label={t("tiles")}
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
        >
          <KpiTile
            label={t.rich("toPrepare", { date: () => <DateOnly value={payoutOn} /> })}
            value={<Money millimes={figures.to_prepare_millimes} />}
            detail={
              <span>
                {t.rich("merchants", {
                  count: figures.company_count,
                  n: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
                })}
              </span>
            }
          />
          <KpiTile
            label={t("toTransfer")}
            value={<Money millimes={figures.to_transfer_millimes} />}
          />
          <KpiTile
            label={t("withDrivers")}
            value={<Money millimes={figures.with_drivers_millimes} />}
          />
          <KpiTile
            label={t.rich("paidIn", {
              month: () => <span>{formatDate(new Date(), locale, "month")}</span>,
            })}
            value={<Money millimes={figures.transferred_month_millimes} />}
          />
        </section>
      )}
      <Card flush className="flex min-w-0 flex-col">
        <div className="px-5 pt-5 pb-3">
          <ViewChips
            label={t("viewsLabel")}
            views={PAYOUT_VIEWS}
            current={filters.view}
            text={(view) => t(`views.${view}`)}
            onPick={(view) => {
              const q = payoutFiltersToSearch({ view });
              router.push(q ? `${pathname}?${q}` : pathname);
            }}
          />
        </div>
        {list.answer === null ? (
          <div className="p-5">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : list.answer.status !== "ok" ? (
          <div className="p-5">
            <ReadError message={t("error")} retry={t("retry")} onRetry={list.reload} />
          </div>
        ) : (
          <PayoutTable answer={list.answer} query={query} showMerchant />
        )}
      </Card>
    </>
  );
}
