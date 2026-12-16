import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Icon } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";

/** LIV-10: a line on the missions list while actions wait for the network (AL15 is the list). Nothing when the queue is empty. */
export function PendingBanner() {
  const t = useTranslations("driverApp.offline");
  const locale = useLocale();
  const { delivery } = useMissions();
  const count = delivery.items.length;
  if (count === 0) return null;
  return (
    <Link
      to={`/${locale}/en-attente`}
      className="mx-4 mt-4 flex items-center gap-2 rounded-xl bg-warning-light px-3 py-3 text-sm font-semibold text-warning"
    >
      <Icon name="nowifi" />
      <span className="flex-1">{t("bannerTitle", { count })}</span>
      <span className="underline">{t("bannerOpen")}</span>
    </Link>
  );
}
