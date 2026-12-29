import { useLocale, useTranslations } from "next-intl";
import { KpiTile } from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import { Link } from "@/i18n/navigation";
import type { DashboardMoneyAnswer } from "@/lib/dashboard";
import { pathOf } from "@/lib/nav";
import { DateTime, Money } from "../format";
import { monthName } from "../indicators/month-name";
import { Loading, ReadError } from "../orders/read-states";
import { Section } from "./parts";

/** The figures of the indicators (A30) for the month of the read, and the COD as it stands: they do not follow the period tabs. */
export function MoneyBlock({
  answer,
  onRetry,
}: {
  answer: DashboardMoneyAnswer | null;
  onRetry: () => void;
}) {
  const t = useTranslations("backoffice.dashboard.money");
  const retry = useTranslations("backoffice.dashboard")("retry");
  const locale = useLocale() as Locale;
  const money = answer?.status === "ok" ? answer.money : null;
  return (
    <Section
      id="money-title"
      title={t("title")}
      aside={
        money ? (
          <Link
            href={`${pathOf("direction")}?month=${money.month}`}
            className="text-sm font-medium text-orange-dark underline"
          >
            {t("link")}
          </Link>
        ) : null
      }
    >
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : !money ? (
        <ReadError message={t("error")} retry={retry} onRetry={onRetry} />
      ) : (
        <>
          {/* auto-fit with a floor: a tile is never narrower than "123 456,789 TND" in the tile font, beside the sidebar too */}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-3">
            <KpiTile
              label={t("revenue", { month: monthName(money.month, locale) })}
              value={<Money millimes={money.revenue_millimes} />}
              detail={t("revenueDetail")}
            />
            <KpiTile
              label={t("drivers")}
              value={<Money millimes={money.cod_with_drivers_millimes} />}
              detail={t("driversDetail")}
            />
            <KpiTile
              label={t("cod")}
              value={<Money millimes={money.cod_to_pay_out_millimes} />}
              detail={t("codDetail")}
            />
          </div>
          <p className="text-xs text-muted">
            {t.rich("readAt", { time: () => <DateTime value={money.read_at} style="time" /> })}
          </p>
          <p className="text-xs text-muted">{t("note")}</p>
        </>
      )}
    </Section>
  );
}
