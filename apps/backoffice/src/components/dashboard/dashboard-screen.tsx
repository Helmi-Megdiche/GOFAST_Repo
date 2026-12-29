"use client";

import { useEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button, Chip, PageHeader } from "@fastgo/ui";
import { isBackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import {
  PERIODS,
  fetchDashboard,
  fetchDashboardMoney,
  parsePeriod,
  type DashboardMoneyAnswer,
  type Period,
} from "@/lib/dashboard";
import { canOpen } from "@/lib/nav";
import { DateTime } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useLive } from "../live";
import { useSession } from "../session";
import { AtRisk } from "./at-risk";
import { Counts, Drivers } from "./counts";
import { HoursChart } from "./hours-chart";
import { MoneyBlock } from "./money-block";
import { n } from "./parts";
import { ToHandle, ToHandleSkeleton } from "./to-handle";

/** The events that make both reads stale. */
const LIVE = ["order.status", "parcel.status", "mission.status"];
/** The counters also hold the critical claims: a claim event reads them again, not the money. */
const COUNTS_LIVE = [...LIVE, "claim.changed"];
/** The API serves the same money for a minute: figures read this long after an event hold it. */
const MONEY_KEPT_MS = 61_000;

/**
 * A01 (BO-01, DR01, DR02): the dashboard, read only, as of one moment (refresh button; it reads again on an order, parcel or mission event, and the counters on a claim event). The period is in the address.
 * The API sends counts; the percentages are worked out here. A value the API cannot compute yet is null and says "not available yet",
 * never 0. The money is a read of its own, for the roles of the Direction screen only (DR02): neither waits for the other, and it does
 * not follow the period. No target is shown (none is in the spec).
 */
export function DashboardScreen() {
  const t = useTranslations("backoffice.dashboard");
  const nav = useTranslations("backoffice.nav.items");
  const period = parsePeriod(useSearchParams().get("period"));
  const { answer, reload } = useRead(
    (client) => fetchDashboard(client, period),
    period,
    COUNTS_LIVE,
  );
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  const seesMoney = isBackofficeRole(role) && canOpen(role, "direction");
  // Read here, under a key without the period: a tab change keeps it. Without the right, nothing is sent and no section is drawn.
  const money = useRead<DashboardMoneyAnswer>(
    (client) =>
      seesMoney ? fetchDashboardMoney(client) : Promise.resolve({ status: "forbidden" }),
    seesMoney ? "money" : "no-money",
    LIVE,
  );
  // Each event reads the money at once, but may get figures kept from before it: the last one reads once more when they are over.
  const { refresh: refreshMoney } = money;
  const again = useRef<ReturnType<typeof setTimeout>>(undefined);
  useLive(LIVE, () => {
    clearTimeout(again.current);
    if (seesMoney) again.current = setTimeout(refreshMoney, MONEY_KEPT_MS);
  });
  useEffect(() => () => clearTimeout(again.current), []);
  const reloadBoth = () => {
    reload();
    money.reload();
  };

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const data = answer?.status === "ok" ? answer.dashboard : null;
  return (
    <>
      <PageHeader
        title={nav("tableauDeBord")}
        // The line is there before the read is, so that nothing below it moves.
        subtitle={
          data
            ? t.rich("updated", {
                time: () => <DateTime value={data.generated_at} style="time" />,
              })
            : "\u00a0"
        }
        actions={
          <>
            <PeriodTabs period={period} />
            <Button variant="secondary" onClick={reloadBoth}>
              {t("refresh")}
            </Button>
          </>
        }
      />
      {answer === null ? (
        <>
          <ToHandleSkeleton />
          <Loading>{t("loading")}</Loading>
        </>
      ) : !data ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <>
          <ToHandle data={data} />
          <Counts data={data} period={period} />
        </>
      )}
      {data ? (
        <div className="flex flex-col gap-4 xl:flex-row">
          {data.by_hour ? (
            <div className="flex min-w-0 flex-col xl:flex-[3]">
              <HoursChart hours={data.by_hour} at={data.generated_at} />
            </div>
          ) : null}
          <div className="flex min-w-0 flex-col xl:flex-1">
            <Drivers data={data} beside={data.by_hour !== null} />
          </div>
        </div>
      ) : null}
      {seesMoney && money.answer?.status !== "forbidden" ? (
        <MoneyBlock answer={money.answer} onRetry={money.reload} />
      ) : null}
      {data ? <AtRisk orders={data.at_risk} /> : null}
    </>
  );
}

function PeriodTabs({ period }: { period: Period }) {
  const t = useTranslations("backoffice.dashboard.periods");
  return (
    <nav aria-label={t("label")} className="flex flex-wrap gap-2">
      {PERIODS.map((p) => (
        <Chip
          key={p}
          as={Link}
          href={p === "today" ? "/tableau-de-bord" : `/tableau-de-bord?period=${p}`}
          aria-current={p === period ? "page" : undefined}
        >
          {t.rich(p, { n })}
        </Chip>
      ))}
    </nav>
  );
}
