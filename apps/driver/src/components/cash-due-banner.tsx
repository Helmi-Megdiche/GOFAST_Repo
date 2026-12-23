import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Icon, Ltr } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";

/**
 * LIV-08, #490: one link to AL12 per finished mission whose cash is not entered, on the missions list and on AL15. The app never takes
 * the driver there from another screen: the driver taps.
 */
export function CashDueBanner() {
  const t = useTranslations("driverApp.offline");
  const locale = useLocale();
  const { delivery } = useMissions();
  return delivery.cashDue.map(({ missionId, trackingCode }) => (
    <Link
      key={missionId}
      to={`/${locale}/missions/${missionId}/especes`}
      className="mx-4 mt-4 flex items-center gap-2 rounded-xl bg-warning-light px-3 py-3 text-sm font-semibold text-warning"
    >
      <Icon name="cash" />
      <span className="flex-1">
        {t.rich("cashDueLine", {
          code: trackingCode,
          ltr: (c) => (
            <span className="whitespace-nowrap">
              <Ltr>{c}</Ltr>
            </span>
          ),
        })}
      </span>
      <span className="underline">{t("cashDueOpen")}</span>
    </Link>
  ));
}
