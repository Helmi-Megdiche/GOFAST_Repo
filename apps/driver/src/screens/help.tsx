import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Accordion, Icon } from "@fastgo/ui";
import { ManagerCall } from "@/components/manager-call";
import { useSession } from "@/components/require-session";

/**
 * In the order a driver is likely to need them. PROVISIONAL: written from the rules of the app, no training content exists. A change
 * of behaviour must be carried here (catalogs `driverApp.help`).
 */
const SECTIONS = ["noMission", "offline", "noCode", "failed", "cash", "pin", "lost"] as const;

/** AL20 "Aide": static text only, so it works without network. */
export function HelpScreen() {
  const t = useTranslations("driverApp.help");
  const locale = useLocale();
  const { managerPhone } = useSession();
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-xl flex-col bg-surface pt-[var(--inset-top)]">
      <header className="flex min-h-16 items-center gap-2 px-2">
        <Link
          to={`/${locale}/profil`}
          aria-label={t("back")}
          className="inline-flex size-12 items-center justify-center rounded-full text-ink"
        >
          <Icon name="al" />
        </Link>
        <h1 className="text-xl font-semibold">{t("title")}</h1>
      </header>
      <main
        id="main"
        className="flex flex-1 flex-col gap-3 px-4 pt-2 pb-[calc(1rem+var(--inset-bottom))]"
      >
        {SECTIONS.map((section) => (
          <Accordion
            key={section}
            summary={t(`${section}.question`)}
            className="px-4 py-0 [&>div]:mt-0 [&>div]:pb-4 [&>summary]:min-h-14 [&>summary]:py-2"
          >
            {t(`${section}.answer`)}
          </Accordion>
        ))}
        {managerPhone === null ? null : <ManagerCall phone={managerPhone} />}
      </main>
    </div>
  );
}
