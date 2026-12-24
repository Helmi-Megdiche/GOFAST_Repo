import { useTranslations } from "use-intl";
import { Logo } from "@fastgo/ui";
import { useStatusBarOnNavy } from "~/lib/status-bar";

/** AC01: the same frame as the native splash, while the session is read. */
export function Splash() {
  const t = useTranslations();
  useStatusBarOnNavy();
  return (
    <main
      id="main"
      className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-inverse px-8"
    >
      <Logo variant="on-dark" alt={t("driverApp.logoAlt")} className="h-12 max-w-full" />
      <div role="status" className="h-1 w-24 overflow-hidden rounded-full bg-white/20">
        <div className="h-full w-2/5 rounded-full bg-orange motion-safe:animate-pulse" />
        <span className="sr-only">{t("common.loading")}</span>
      </div>
    </main>
  );
}
