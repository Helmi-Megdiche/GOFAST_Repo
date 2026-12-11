import { useTranslations } from "use-intl";
import { Icon } from "@fastgo/ui";

/** Missions (until D1) and Caisse (until D4): a visible "not available yet" state, no fake data. */
export function NotYetScreen() {
  const t = useTranslations("driverApp.notYet");
  return (
    <section className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-10 text-center">
      <span className="flex size-24 items-center justify-center rounded-full bg-fill">
        <Icon name="clock" size="xl" />
      </span>
      <h1 className="font-display text-xl font-semibold">{t("title")}</h1>
      <p className="text-muted">{t("body")}</p>
    </section>
  );
}
