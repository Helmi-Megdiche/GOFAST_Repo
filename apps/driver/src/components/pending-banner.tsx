import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Icon } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";
import { phonePlatform } from "@/lib/platform";

/** LIV-10: a line on the missions list while actions wait for the network (AL15 is the list). Nothing when the queue is empty. */
export function PendingBanner() {
  const t = useTranslations("driverApp.offline");
  const locale = useLocale();
  const { delivery } = useMissions();
  const count = delivery.items.length;
  // What was refused for good has no queue item left: it still has to be read (AL15), like a notice (R304).
  const actions = delivery.problems.filter((p) => p.problem.kind !== "notice").length;
  if (count === 0 && delivery.refusedCash.length === 0 && delivery.problems.length === 0)
    return null;
  return (
    <Link
      to={`/${locale}/en-attente`}
      className="mx-4 mt-4 flex items-center gap-2 rounded-xl bg-warning-light px-3 py-3 text-sm font-semibold text-warning"
    >
      <Icon name="nowifi" />
      <span className="flex flex-1 flex-col">
        <span>
          {count > 0
            ? t("bannerTitle", { count })
            : actions > 0
              ? t("refusedActionsBanner")
              : delivery.refusedCash.length > 0
                ? t("refusedBanner")
                : t("noticeBanner")}
        </span>
        {/* R407: the iPhone sends only while the app is open. */}
        {count > 0 && phonePlatform() === "ios" ? <span>{t("bannerKeepOpen")}</span> : null}
      </span>
      <span className="underline">{t("bannerOpen")}</span>
    </Link>
  );
}
