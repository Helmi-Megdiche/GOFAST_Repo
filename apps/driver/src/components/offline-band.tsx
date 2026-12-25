import { useTranslations } from "use-intl";
import { Icon } from "@fastgo/ui";

/** AL15: the band above a screen while something waits for the network. */
export function OfflineBand({ title, role }: { title: string; role?: "status" }) {
  const t = useTranslations("driverApp.offline");
  return (
    <div role={role} className="flex items-center gap-2 bg-warning-light px-4 py-3 text-warning">
      <Icon name="nowifi" />
      <span className="font-semibold">{title}</span>
      <span className="ms-auto text-xs">{t("canContinue")}</span>
    </div>
  );
}
