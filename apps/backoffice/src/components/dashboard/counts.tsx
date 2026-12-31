import { useTranslations } from "next-intl";
import { KpiTile } from "@fastgo/ui";
import { changeOf, percentOf, type Dashboard, type Period } from "@/lib/dashboard";
import { Na, Num, Section, count, n } from "./parts";

export function Counts({ data, period }: { data: Dashboard; period: Period }) {
  const t = useTranslations("backoffice.dashboard.counts");
  const c = data.counts;
  const change = changeOf(c.orders_created.current, c.orders_created.previous);
  const ratio = (r: { part: number; whole: number } | null, detail: boolean) => {
    const percent = r ? percentOf(r.part, r.whole) : null;
    return {
      value: percent === null ? <Na /> : t.rich("percent", { percent, n }),
      detail: detail && r ? t.rich("ratio", { part: r.part, whole: r.whole, n }) : undefined,
    };
  };
  const onTime = ratio(c.on_time_delivery, true);
  // Null only when no delivery is finished (the contract): said so, not "not available yet".
  const success = c.delivery_success
    ? ratio(c.delivery_success, true)
    : {
        value: <span className="text-base font-medium text-muted">{t("noDelivery")}</span>,
        detail: undefined,
      };
  return (
    <section aria-label={t("title")} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <KpiTile
        label={t("created")}
        value={<Num value={c.orders_created.current} />}
        detail={
          change === null
            ? t("compareNone")
            : t.rich(period === "today" ? "compareToday" : "compareSpan", { change, n })
        }
      />
      <KpiTile label={t("onTime")} value={onTime.value} detail={onTime.detail} />
      <KpiTile label={t("success")} value={success.value} detail={success.detail} />
      <KpiTile
        label={t("late")}
        value={<Num value={c.late} />}
        detail={t.rich("lateDetail", { count: c.in_progress, n })}
        tone={c.late > 0 ? "alert" : "default"}
      />
      <KpiTile label={t("failedPickups")} value={<Num value={c.failed_pickups} />} />
      <KpiTile label={t("failedDeliveries")} value={<Num value={c.failed_deliveries} />} />
    </section>
  );
}

/** `beside`: in the narrow column at the side of the chart, where the three figures stack. */
export function Drivers({ data, beside }: { data: Dashboard; beside: boolean }) {
  const t = useTranslations("backoffice.dashboard.drivers");
  const d = data.drivers;
  return (
    <Section id="drivers-title" title={t("title")}>
      <div className={`grid grid-cols-3 gap-3 ${beside ? "xl:grid-cols-1" : ""}`}>
        <KpiTile label={t("available")} value={count(d.available)} />
        <KpiTile label={t("onRun")} value={count(d.on_run)} />
        <KpiTile label={t("offline")} value={count(d.offline)} />
      </div>
    </Section>
  );
}
